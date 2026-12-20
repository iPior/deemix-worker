import { createHash, randomUUID } from "node:crypto";
import {
	constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { RelativePathSchema, type FileEntry } from "@deemix-worker/protocol";
import type { JobRecord } from "./store.js";

export interface JobOutput {
	readonly directory: string;
	complete(path: string): void;
}

export function storageFull(error: unknown) {
	return error instanceof Error && "code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT");
}

export type FileIdentity = Pick<Stats, "dev" | "ino" | "birthtimeMs">;
type FileVersion = FileIdentity & Pick<Stats, "size" | "ctimeMs" | "mtimeMs">;

function identity({ dev, ino, birthtimeMs }: Stats) {
	return { dev, ino, birthtimeMs };
}

function sameFile(a: FileIdentity, b: FileIdentity) {
	return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

function sameVersion(a: FileVersion, b: FileVersion) {
	return sameFile(a, b) && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

export class JobStorage {
	private root?: { path: string; stat: Stats };

	constructor(private readonly durableRoot?: string) {
		if (durableRoot) this.root = { path: durableRoot, stat: lstatSync(durableRoot) };
	}

	create(jobId: string) {
		if (!this.root) {
			const path = mkdtempSync(join(realpathSync(tmpdir()), "deemix-worker-"));
			this.root = { path, stat: lstatSync(path) };
		}
		this.checkRoot();
		const path = this.path(jobId);
		mkdirSync(path, { mode: 0o700 });
		return identity(lstatSync(path));
	}

	path(jobId: string) {
		return join(this.root!.path, jobId);
	}

	checkRoot() {
		const { path, stat } = this.root!;
		const current = lstatSync(path);
		if (!current.isDirectory() || !sameFile(stat, current) || realpathSync(path) !== path) {
			throw new Error("Invalid storage");
		}
	}

	close() {
		if (this.durableRoot || !this.root) return;
		try {
			this.checkRoot();
			rmdirSync(this.root.path);
		} catch {
			// Leave nonempty or replaced roots for manual recovery.
		}
	}
}

export interface StoredFile {
	entry: FileEntry;
	stat: FileVersion;
}

export class JobFiles {
	private readonly verified = new Set<string>();
	readers = 0;

	constructor(
		private readonly storage: JobStorage,
		private readonly record: JobRecord,
		private readonly saveDirectory: (directory: FileIdentity) => void,
	) {}

	manifest() {
		return { jobId: this.record.job.jobId, files: this.record.files.map(file => ({ ...file.entry })) };
	}

	get(fileId: string) {
		return this.record.files.find(file => file.entry.fileId === fileId);
	}

	get allAcknowledged() {
		return this.record.files.every(file => file.entry.status === "acknowledged");
	}

	createDirectory() {
		if (!this.record.directory) this.saveDirectory(this.storage.create(this.record.job.jobId));
		return this.checkDirectory();
	}

	private checkDirectory() {
		this.storage.checkRoot();
		const path = this.storage.path(this.record.job.jobId);
		const current = lstatSync(path);
		if (!this.record.directory || !current.isDirectory() || !sameFile(this.record.directory, current)) {
			throw new Error("Invalid job directory");
		}
		return path;
	}

	removePayload() {
		if (!this.record.directory) return true;
		try {
			this.storage.checkRoot();
			// A crash can leave the database one step behind a successful unlink.
			if (!lstatSync(this.storage.path(this.record.job.jobId), { throwIfNoEntry: false })) return true;
			rmSync(this.checkDirectory(), { recursive: true });
			return true;
		} catch {
			return false;
		}
	}

	// Validate the path and the opened descriptor on both registration and every read.
	private checkPath(name: string) {
		let path = this.checkDirectory();
		const parts = name.split("/");
		for (const part of parts.slice(0, -1)) {
			path = join(path, part);
			if (!lstatSync(path).isDirectory()) throw new Error("Invalid directory");
		}
		const leaf = join(path, parts.at(-1)!);
		const stat = lstatSync(leaf);
		if (!stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size)) throw new Error("Invalid file");
		return { path: leaf, stat };
	}

	private async openFile(name: string, expected?: FileVersion) {
		const { path, stat } = this.checkPath(name);
		const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const actual = await handle.stat();
			if (!sameVersion(expected ?? stat, actual) || !sameVersion(this.checkPath(name).stat, actual)) {
				throw new Error("Changed file");
			}
			return { handle, stat: actual };
		} catch (error) {
			await handle.close();
			throw error;
		}
	}

	async register(path: string, signal: AbortSignal) {
		const root = this.checkDirectory();
		const relativePath = RelativePathSchema.parse(relative(root, path).split(sep).join("/"));
		if (join(root, relativePath) !== path || /\.(?:part|tmp|temp|partial)$/i.test(path)) {
			throw new Error("Invalid output");
		}
		if (this.record.files.some(file => file.entry.relativePath === relativePath)) return;
		const { handle, stat } = await this.openFile(relativePath);
		const hash = createHash("sha256");
		try {
			if (signal.aborted) return;
			const stream = handle.createReadStream({ autoClose: false, signal });
			for await (const chunk of stream) hash.update(chunk);
			if (stream.bytesRead !== stat.size || !sameVersion(stat, this.checkPath(relativePath).stat)) {
				throw new Error("Incomplete file");
			}
		} finally {
			await handle.close();
		}
		if (signal.aborted) return;
		const entry = {
			fileId: randomUUID(), relativePath, size: stat.size, sha256: hash.digest("hex"), status: "ready",
		} as const;
		this.verified.add(entry.fileId);
		return { entry, stat: { ...identity(stat), size: stat.size, ctimeMs: stat.ctimeMs, mtimeMs: stat.mtimeMs } };
	}

	async open(file: StoredFile) {
		const { entry, stat } = file;
		const { handle } = await this.openFile(entry.relativePath, stat);
		if (this.verified.has(entry.fileId)) return handle;
		// On first access after recovery, check all bytes even for a range.
		// Explicit offsets leave the descriptor ready for the transfer.
		try {
			const hash = createHash("sha256");
			for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
			if (hash.digest("hex") !== entry.sha256 || !sameVersion(stat, this.checkPath(entry.relativePath).stat)) {
				throw new Error("Changed file");
			}
			this.verified.add(entry.fileId);
			return handle;
		} catch (error) {
			await handle.close();
			throw error;
		}
	}
}
