import { createHash } from "node:crypto";
import {
	accessSync, constants, linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname, join, parse, posix, resolve, sep } from "node:path";
import type { FileEntry } from "@deemix-worker/protocol";
import { check, chunks, contentType, retry, Transient, type WorkerApi } from "./http.js";

function directory(path: string, create = false) {
	let current = parse(path).root;
	for (const part of path.slice(current.length).split(sep)) {
		current = join(current, part);
		if (create && !lstatSync(current, { throwIfNoEntry: false })) mkdirSync(current, { mode: 0o700 });
		check(lstatSync(current).isDirectory(), "Unsafe output directory or symbolic link.");
	}
}

export function prepareOutput(output: string) {
	check(output.trim(), "Provide a local output directory.");
	const root = resolve(output);
	directory(root, true);
	accessSync(root, constants.W_OK | constants.X_OK);
	return root;
}

function inspect(path: string) {
	directory(dirname(path));
	const stat = lstatSync(path, { throwIfNoEntry: false });
	check(!stat || stat.isFile(), "Unsafe local file.");
	return stat;
}

function sameFile(a: Stats | undefined, b: Stats) {
	return a?.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

async function verify(path: string, file: FileEntry, signal: AbortSignal) {
	const stat = inspect(path);
	check(stat, "Local file missing.");
	check(stat.size === file.size, "Local file size mismatch.");
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		check(sameFile(stat, await handle.stat()));
		const hash = createHash("sha256");
		const input = handle.createReadStream({ autoClose: false, signal });
		for await (const chunk of input) hash.update(chunk);
		check(input.bytesRead === file.size && hash.digest("hex") === file.sha256, "SHA-256 verification failed.");
		const after = inspect(path);
		check(after && sameFile(after, stat) && after.ctimeMs === stat.ctimeMs, "File changed during verification.");
	} finally {
		await handle.close();
	}
	return stat;
}

async function receive(api: WorkerApi, path: string, handle: FileHandle, size: number, checkPartial: () => void) {
	const offset = (await handle.stat()).size;
	check(offset <= size, "Partial file is too large.");
	if (offset && offset === size) return;
	const headers: Record<string, string> = { "accept-encoding": "identity" };
	if (offset) headers.range = `bytes=${offset}-`;
	const response = await api.request(path, "GET", headers);
	const range = response.headers.get("content-range");
	const start = response.status === 206 ? offset : 0;
	try {
		check(response.status === 206
			? offset && range === `bytes ${offset}-${size - 1}/${size}`
			: response.status === 200 && range === null, "Invalid transfer range.");
		check(contentType(response) === "application/octet-stream" &&
			!response.headers.has("content-encoding") &&
			response.headers.get("content-length") === String(size - start), "Invalid transfer headers.");

		let position = start;
		for await (const chunk of chunks(response)) {
			api.signal.throwIfAborted();
			check(position + chunk.length <= size, "Excess transfer data.");
			// A server can ignore Range. Compare the prefix without truncating user data.
			const skip = Math.min(chunk.length, Math.max(0, offset - position));
			if (skip) {
				const prefix = Buffer.alloc(skip);
				const { bytesRead } = await handle.read(prefix, 0, skip, position);
				check(bytesRead === skip && prefix.equals(chunk.subarray(0, skip)), "Partial file content mismatch.");
			}
			if (skip < chunk.length) {
				checkPartial();
				await handle.writeFile(chunk.subarray(skip));
			}
			position += chunk.length;
		}
		if (position !== size) throw new Transient("Incomplete transfer.");
	} finally {
		if (!response.bodyUsed) await response.body?.cancel();
	}
}

// Check identity and version again immediately before each destructive request,
// including retries during which another process could have moved the file.
function checkVerified(path: string, verified: Stats) {
	const current = inspect(path);
	check(current && sameFile(current, verified) && current.ctimeMs === verified.ctimeMs &&
		current.size === verified.size, "Verified local file missing or changed.");
}

export async function save(api: WorkerApi, root: string, jobId: string, file: FileEntry) {
	// FileEntrySchema enforces portable literal path components. Reserve the
	// partial namespace so another entry cannot target our working files.
	check(!file.relativePath.split("/").some(part => /^\.deemix-worker-/i.test(part)), "Reserved file name.");
	const partial = posix.join(posix.dirname(file.relativePath), `.deemix-worker-${jobId}-${file.fileId}.part`);
	api.checkReference(file.relativePath, partial, partial + ".lock");
	const final = join(root, file.relativePath);
	const parent = dirname(final);
	directory(parent, true);
	if (inspect(final)) {
		const verified = await verify(final, file, api.signal);
		return () => checkVerified(final, verified);
	}
	check(file.status === "ready", "Acknowledged file missing from local output.");
	const part = join(root, partial);
	// Keep a second resume from appending through an open descriptor after publication.
	const lock = part + ".lock";
	writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
	const owner = inspect(lock)!;
	try {
		const previous = inspect(part);
		check(!previous || previous.nlink === 1, "Unsafe partial file.");
		const flags = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		const handle = await open(part, flags | (previous ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
		try {
			const stat = await handle.stat();
			check(stat.isFile() && stat.nlink === 1 && sameFile(inspect(part), stat) &&
				(!previous || sameFile(previous, stat)), "Unsafe partial file.");
			function checkPartial() {
				const current = inspect(part);
				check(current?.nlink === 1 && sameFile(current, stat), "Partial file changed.");
			}
			const path = `/${jobId}/files/${file.fileId}`;
			await retry(api.signal, () => receive(api, path, handle, file.size, checkPartial));
			await handle.sync();
			checkPartial();
		} finally {
			await handle.close();
		}
		const verified = await verify(part, file, api.signal);
		api.signal.throwIfAborted();
		check(verified.nlink === 1, "Unsafe partial file.");
		checkVerified(part, verified);
		// Same-directory hard links publish atomically and fail if the destination exists.
		linkSync(part, final);
		unlinkSync(part);
		const published = inspect(final);
		check(published && sameFile(published, verified), "Published file changed.");
		return () => checkVerified(final, published);
	} finally {
		if (sameFile(inspect(lock), owner)) unlinkSync(lock);
	}
}
