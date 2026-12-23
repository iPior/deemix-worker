import { createHash, randomUUID } from "node:crypto";
import {
	constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { RelativePathSchema, type FileEntry } from "@deemix-worker/protocol";
import type { JobRecord } from "./store.js";

export interface JobOutput {
	readonly directory: string;
	track(path: string): void;
	complete(path: string, lifetime?: AbortSignal, inspect?: (chunk?: Buffer) => void): void;
	drain?(): Promise<void>;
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
			const parent = tmpdir();
			mkdirSync(parent, { recursive: true, mode: 0o700 });
			const path = mkdtempSync(join(realpathSync(parent), "deemix-worker-"));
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

export interface OwnedPath {
	name: string;
	directory: boolean;
	stat: FileIdentity;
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
		private readonly commit: (patch: Pick<Partial<JobRecord>, "directory" | "owned">) => void,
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
		if (!this.record.directory) this.commit({ directory: this.storage.create(this.record.job.jobId) });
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

	// Record actual output and parent identities while this runner is writing.
	// Never infer ownership from names or from directory contents on recovery.
	track(path: string) {
		const root = this.checkDirectory();
		const name = RelativePathSchema.parse(relative(root, path).split(sep).join("/"));
		if (join(root, name) !== path) throw new Error("Invalid output");
		const owned = [...(this.record.owned ?? [])];
		let part = "";
		for (const component of name.split("/")) {
			part = part ? part + "/" + component : component;
			const stat = lstatSync(join(root, part));
			const directory = part !== name;
			if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe output");
			const previous = owned.find(item => item.name === part);
			if (!previous) owned.push({ name: part, directory, stat: identity(stat) });
			else if (previous.directory !== directory || !sameFile(previous.stat, stat)) throw new Error("Changed output");
		}
		if (owned.length !== this.record.owned?.length) this.commit({ owned });
	}

	// Runners can report a partial path with a disk error before complete().
	// Accept only an exact validated output path, never scan for other files.
	trackIncomplete(error: NodeJS.ErrnoException) {
		if (!this.record.directory) return;
		const path = error.path ?? error.message;
		if (!path.startsWith(this.storage.path(this.record.job.jobId) + sep)) return;
		this.track(path);
	}

	removePayload() {
		if (!this.record.directory) return true;
		try {
			this.storage.checkRoot();
			// A crash can leave the database one step behind a successful unlink.
			if (!lstatSync(this.storage.path(this.record.job.jobId), { throwIfNoEntry: false })) return true;
			const root = this.checkDirectory();
			const directories = new Set([""]);
			// Entries are recorded parent first. Only descend through matching
			// ancestors. rmdir refuses to remove any unknown descendants.
			for (const { name, directory, stat } of this.record.owned ?? []) {
				const parent = name.substring(0, name.lastIndexOf("/"));
				if (!directories.has(parent)) continue;
				const path = join(root, name);
				const actual = lstatSync(path, { throwIfNoEntry: false });
				if (!actual || !sameFile(stat, actual)) continue;
				if (directory && actual.isDirectory()) directories.add(name);
				if (!directory && actual.isFile() && actual.nlink === 1) {
					const published = this.record.files.find(file => file.entry.relativePath === name);
					if (!published || sameVersion(published.stat, actual)) unlinkSync(path);
				}
			}
			let retained = false;
			for (const name of [...directories].reverse()) {
				try {
					rmdirSync(join(root, name));
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
					retained = true;
				}
			}
			return retained ? "retained" : true;
		} catch {
			return false;
		}
	}

	// Validate the path and the opened descriptor on both registration and every read.
	private checkPath(name: string) {
		const root = this.checkDirectory();
		const parts = name.split("/");
		let parent = "";
		for (const part of parts.slice(0, -1)) {
			parent = parent ? parent + "/" + part : part;
			const expected = this.record.owned?.find(item => item.name === parent);
			const actual = lstatSync(join(root, parent));
			if (!expected?.directory || !actual.isDirectory() || !sameFile(expected.stat, actual)) {
				throw new Error("Invalid directory");
			}
		}
		const leaf = join(root, name);
		const stat = lstatSync(leaf);
		const expected = this.record.owned?.find(item => item.name === name);
		if (!expected || !sameFile(expected.stat, stat) || !stat.isFile() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size)) {
			throw new Error("Invalid file");
		}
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

	async register(path: string, signal: AbortSignal, inspect?: (chunk?: Buffer) => void) {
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
			for await (const chunk of stream) {
				inspect?.(chunk);
				hash.update(chunk);
			}
			inspect?.();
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
