import { createHash, randomUUID } from "node:crypto";
import {
	constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { RelativePathSchema, type FileEntry } from "@deemix-worker/protocol";

export interface JobOutput {
	readonly directory: string;
	complete(path: string): void;
}

export function storageFull(error: unknown) {
	return error instanceof Error && "code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT");
}

function sameFile(a: Stats, b: Stats) {
	return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

function sameVersion(a: Stats, b: Stats) {
	return sameFile(a, b) && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

// Never adopt a pre-existing job tree, even after a restart with the same data directory.
export class JobStorage {
	private root?: { path: string; stat: Stats };

	constructor(private readonly parent = tmpdir()) {}

	create(jobId: string) {
		if (!this.root) {
			mkdirSync(this.parent, { recursive: true, mode: 0o700 });
			const path = mkdtempSync(join(realpathSync(this.parent), "deemix-worker-"));
			this.root = { path, stat: lstatSync(path) };
		}
		this.checkRoot();
		const path = join(this.root.path, jobId);
		mkdirSync(path, { mode: 0o700 });
		return { path, stat: lstatSync(path) };
	}

	checkRoot() {
		const { path, stat } = this.root!;
		const current = lstatSync(path);
		if (!current.isDirectory() || !sameFile(stat, current) || realpathSync(path) !== path) {
			throw new Error("Invalid storage");
		}
	}

	close() {
		if (!this.root) return;
		try {
			this.checkRoot();
			rmdirSync(this.root.path);
		} catch {
			// Leave nonempty or replaced roots for manual recovery.
		}
	}
}

interface StoredFile {
	entry: FileEntry;
	stat: Stats;
}

export class JobFiles {
	private directory?: { path: string; stat: Stats };
	private readonly entries = new Map<string, StoredFile>();
	readers = 0;

	constructor(private readonly storage: JobStorage, private readonly jobId: string) {}

	manifest() {
		return { jobId: this.jobId, files: Array.from(this.entries.values(), file => ({ ...file.entry })) };
	}

	get(fileId: string) {
		return this.entries.get(fileId);
	}

	get allAcknowledged() {
		return [...this.entries.values()].every(file => file.entry.status === "acknowledged");
	}

	createDirectory() {
		this.directory ??= this.storage.create(this.jobId);
		return this.checkDirectory();
	}

	private checkDirectory() {
		const { path, stat } = this.directory!;
		this.storage.checkRoot();
		const current = lstatSync(path);
		if (!current.isDirectory() || !sameFile(stat, current)) throw new Error("Invalid job directory");
		return path;
	}

	removePayload() {
		if (!this.directory) return true;
		try {
			// Only remove the exact directory we created. rm does not follow nested symlinks.
			rmSync(this.checkDirectory(), { recursive: true });
			this.directory = undefined;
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

	private async openFile(name: string, expected?: Stats) {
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
		if ([...this.entries.values()].some(file => file.entry.relativePath === relativePath)) return;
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
		this.entries.set(entry.fileId, { entry: { ...entry }, stat });
		return entry;
	}

	async open(file: StoredFile) {
		return (await this.openFile(file.entry.relativePath, file.stat)).handle;
	}
}
