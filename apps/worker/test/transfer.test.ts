/// <reference lib="es2024.promise" />
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
	statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	errorMessages, FileAckSchema, FileManifestSchema, JobEventSchema, type ErrorCode,
} from "@deemix-worker/protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { readConfig } from "../src/config.js";
import type { JobOutput } from "../src/files.js";
import { InMemoryJobRepository } from "../src/jobs.js";
import { JobQueue, type JobRunner } from "../src/queue.js";

const token = randomUUID();
const headers = { authorization: `Bearer ${token}` };
const payload = { url: "https://deezer.com/playlist/12", bitrate: "320" } as const;
const success = { successfulTracks: 1, failedTracks: 0 };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function scratch() {
	const directory = mkdtempSync(join(tmpdir(), "transfer-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function produce(output: JobOutput, bytes: Buffer, name = "file.bin") {
	const path = join(output.directory, name);
	writeFileSync(path, bytes);
	output.complete(path);
	return path;
}

function worker(runner: JobRunner, options: { maxTransfers?: number; ttlSeconds?: number } = {}) {
	const dataDir = scratch();
	const logs: string[] = [];
	const app = buildApp({ token, runner, dataDir, logStream: { write: line => logs.push(line) }, ...options });
	onTestFinished(() => app.close());
	async function submit() {
		const response = await app.inject({ url: "/v1/jobs", method: "POST", headers, payload });
		expect(response.statusCode).toBe(202);
		return "/v1/jobs/" + response.json().jobId;
	}
	function request(url: string, method: "GET" | "POST" | "DELETE" = "GET", range?: string) {
		return app.inject({ url, method, headers: range ? { ...headers, range } : headers });
	}
	async function manifest(job: string) {
		const response = await request(job + "/files");
		expect(response.statusCode).toBe(200);
		return FileManifestSchema.parse(response.json()).files;
	}
	async function events(job: string) {
		const response = await request(job + "/events");
		return response.body.split("\n\n").filter(Boolean).map(frame =>
			JobEventSchema.parse(JSON.parse(frame.split("\n")[1]!.slice(6)))
		);
	}
	return { app, submit, request, manifest, events, logs, dataDir };
}

function error(response: { statusCode: number; json(): unknown }, status: number, code: ErrorCode) {
	expect(response.statusCode).toBe(status);
	expect(response.json()).toEqual({ code, message: errorMessages[code] });
}

test("transfer configuration accepts only positive limits and a nonempty storage location", () => {
	const env = { WORKER_TOKEN: token };
	expect(readConfig(env)).toMatchObject({ ttlSeconds: 86400, maxTransfers: 3 });
	expect(readConfig({ ...env, WORKER_MAX_TRANSFERS: "2", WORKER_FILE_TTL_SECONDS: "60", WORKER_DATA_DIR: "data" }))
		.toMatchObject({ ttlSeconds: 60, maxTransfers: 2, dataDir: "data" });
	for (const key of ["WORKER_MAX_TRANSFERS", "WORKER_FILE_TTL_SECONDS"]) {
		for (const value of ["", "-1", "0", "0.5", " 3", "1e2", "9007199254740992"]) {
			expect(() => readConfig({ ...env, [key]: value })).toThrow(key);
		}
	}
	expect(() => readConfig({ ...env, WORKER_DATA_DIR: " " })).toThrow("WORKER_DATA_DIR");
});

test("publishes each completed file once, supports early ack and drains registration before finishing", async () => {
	const continueJob = Promise.withResolvers<void>();
	let output!: JobOutput;
	let firstPath!: string;
	const bytes = Buffer.from("offline");
	const { submit, manifest, events, request, logs, dataDir } = worker(async (_job, _signal, _progress, files) => {
		output = files;
		mkdirSync(join(output.directory, "album"));
		firstPath = produce(files, bytes, "album/one.bin");
		files.complete(firstPath);
		await continueJob.promise;
		produce(files, Buffer.alloc(0), "two.bin");
		return { successfulTracks: 2, failedTracks: 0 };
	});
	onTestFinished(() => continueJob.resolve());
	const job = await submit();
	const queued = await submit();
	try {
		error(await request(job, "DELETE"), 409, "INVALID_JOB_STATE");
		error(await request(queued, "DELETE"), 409, "INVALID_JOB_STATE");
		expect(await manifest(queued)).toEqual([]);
		await request(queued + "/cancel", "POST");
		await vi.waitFor(async () => expect(await manifest(job)).toHaveLength(1));
		const [file] = await manifest(job);
		expect(file).toMatchObject({ relativePath: "album/one.bin", size: bytes.length, sha256: digest(bytes), status: "ready" });
		expect(statSync(output.directory).mode & 0o077).toBe(0);
		expect((await request(job)).json().status).toBe("running");
		const path = job + "/files/" + file!.fileId;
		expect((await request(path)).rawPayload).toEqual(bytes);
		const ack = FileAckSchema.parse((await request(path + "/ack", "POST")).json());
		expect(ack).toEqual({ jobId: job.split("/").at(-1), fileId: file!.fileId, status: "acknowledged" });
		expect(existsSync(firstPath)).toBe(true);
		expect((await manifest(job))[0]?.status).toBe("acknowledged");
	} finally {
		continueJob.resolve();
	}
	const history = await events(job);
	expect(history.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "fileReady", "fileReady", "jobFinished"]);
	expect(history[2]?.data).toMatchObject({ status: "ready" });
	const [one, two] = await manifest(job);
	expect(one?.fileId).not.toBe(two?.fileId);
	expect(two).toMatchObject({ size: 0, sha256: digest(Buffer.alloc(0)) });
	output.complete(firstPath);
	expect(await events(job)).toEqual(history);
	error(await request(job, "DELETE"), 409, "INVALID_JOB_STATE");
	const file = job + "/files/" + two!.fileId;
	const empty = await request(file);
	expect(empty.statusCode).toBe(200);
	expect(empty.headers["content-length"]).toBe("0");
	expect(empty.rawPayload).toHaveLength(0);
	const invalid = await request(file, "GET", "bytes=0-");
	error(invalid, 416, "INVALID_REQUEST");
	expect(invalid.headers["content-range"]).toBe("bytes */0");
	const ack = await request(file + "/ack", "POST");
	expect((await request(file + "/ack", "POST")).json()).toEqual(ack.json());
	await vi.waitFor(() => expect(existsSync(firstPath)).toBe(false));
	error(await request(file), 404, "FILE_NOT_FOUND");
	expect((await request(job, "DELETE")).statusCode).toBe(204);
	for (const suffix of ["", "/events", "/files"]) error(await request(job + suffix), 404, "JOB_NOT_FOUND");
	expect(logs.join("")).not.toContain(dataDir);
	expect(logs.join("")).not.toContain(token);
});

test("serves exact transfer bytes and rejects malformed, multiple and unsatisfiable ranges", async () => {
	const bytes = Buffer.from([1, 0, 128, 255, 77]);
	const { submit, manifest, events, request } = worker(async (_job, _signal, _progress, files) => {
		produce(files, bytes);
		return success;
	});
	const job = await submit();
	await events(job);
	const path = job + "/files/" + (await manifest(job))[0]!.fileId;
	for (const [range, start, end] of [
		[undefined, 0, 4], ["bytes=1-2", 1, 2], ["bytes=3-", 3, 4], ["bytes=-2", 3, 4],
		["bytes=-99", 0, 4], ["bytes=4-999", 4, 4], ["bytes=0-0", 0, 0], ["BYTES=2-2", 2, 2],
	] as const) {
		const response = await request(path, "GET", range);
		expect(response.statusCode).toBe(range ? 206 : 200);
		expect(response.headers["content-type"]).toBe("application/octet-stream");
		expect(response.headers["accept-ranges"]).toBe("bytes");
		expect(response.headers["content-length"]).toBe(String(end - start + 1));
		expect(response.headers["content-range"]).toBe(range ? `bytes ${start}-${end}/5` : undefined);
		expect(response.rawPayload).toEqual(bytes.subarray(start, end + 1));
	}
	for (const bad of ["items=0-2", "bytes=0-1,3-4", "bytes=-", "bytes=1", "bytes=1.2-", "bytes=5-", "bytes=-0",
		"bytes=3-2", "bytes=0--2", "bytes= 1-", "bytes=99999999999999999999-"]) {
		const response = await request(path, "GET", bad);
		error(response, 416, "INVALID_REQUEST");
		expect(response.headers["content-range"]).toBe("bytes */5");
	}
});

test("authenticates transfer routes and rejects invalid identifiers, cross-job reads, paths and bodies", async () => {
	const { app, submit, events, manifest, request } = worker(async (_job, _signal, _progress, files) => {
		produce(files, Buffer.from("bytes"));
		return success;
	});
	const a = await submit();
	const b = await submit();
	await events(b);
	const file = "/files/" + (await manifest(a))[0]!.fileId;
	const unknown = "/v1/jobs/" + randomUUID();
	for (const [method, suffix] of [
		["GET", "/files"], ["GET", file], ["POST", file + "/ack"], ["DELETE", ""],
	] as const) {
		error(await app.inject({ method, url: a + suffix }), 401, "UNAUTHORIZED");
		error(await request("/v1/jobs/bad" + suffix, method), 400, "INVALID_REQUEST");
		error(await request(unknown + suffix, method), 404, "JOB_NOT_FOUND");
		error(await request(a + suffix + "?path=other", method), 400, "INVALID_REQUEST");
		if (suffix.startsWith(file)) {
			error(await request(b + suffix, method), 404, "FILE_NOT_FOUND");
			error(await request(a + suffix.replace(file, "/files/bad"), method), 400, "INVALID_REQUEST");
		}
		if (method !== "GET") {
			error(await app.inject({ method, url: a + suffix, headers, payload: {} }), 400, "INVALID_REQUEST");
		}
	}
	expect((await manifest(a))[0]?.status).toBe("ready");
});

test.each(["missing", "directory", "symlink", "ancestor", "hardlink", "partial", "nonportable", "traversal"])(
	"refuses unsafe or incomplete output (%s) without touching unrelated bytes", async kind => {
		const root = scratch();
		const unrelated = join(root, randomUUID());
		writeFileSync(unrelated, "private");
		const { submit, request, manifest, events, logs } = worker(async (_job, _signal, _progress, files) => {
			const dir = files.directory;
			let path = join(dir, "track");
			if (kind === "directory") mkdirSync(path);
			if (kind === "symlink") symlinkSync(unrelated, path);
			if (kind === "ancestor") {
				symlinkSync(root, path);
				path = join(path, unrelated.slice(root.length));
			}
			if (kind === "hardlink") linkSync(unrelated, path);
			if (kind === "partial") writeFileSync(path += ".part", "incomplete");
			if (kind === "nonportable") writeFileSync(path += ":ads", "incomplete");
			if (kind === "traversal") {
				writeFileSync(path, "incomplete");
				path = dir + "/sub/../track";
			}
			files.complete(path);
			return success;
		});
		const job = await submit();
		const history = await events(job);
		expect(history.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "jobFailed"]);
		expect((await request(job)).json().error.code).toBe("INTERNAL_ERROR");
		expect(await manifest(job)).toEqual([]);
		expect(readFileSync(unrelated, "utf8")).toBe("private");
		expect(JSON.stringify(history) + logs.join("")).not.toContain(root);
	}
);

test.each(["swap", "overwrite", "parent", "job"])(
	"rechecks file identity on transfer and guards cleanup after %s replacement", async kind => {
		let path!: string;
		let dir!: string;
		const { submit, request, manifest, events, dataDir, logs } = worker(async (_job, _signal, _progress, files) => {
			dir = files.directory;
			mkdirSync(join(dir, "sub"));
			path = produce(files, Buffer.from("mine"), "sub/file");
			return success;
		});
		const job = await submit();
		await events(job);
		const url = job + "/files/" + (await manifest(job))[0]!.fileId;
		const other = join(dataDir, "unrelated");
		mkdirSync(other);
		const outside = join(other, "file");
		writeFileSync(outside, "safe");
		if (kind === "swap") {
			unlinkSync(path);
			symlinkSync(outside, path);
		} else if (kind === "overwrite") {
			writeFileSync(path, "changed");
		} else if (kind === "parent") {
			rmSync(join(dir, "sub"), { recursive: true });
			symlinkSync(other, join(dir, "sub"));
		} else {
			renameSync(dir, dir + "-old");
			symlinkSync(other, dir);
		}
		error(await request(url), 404, "FILE_NOT_FOUND");
		expect((await request(url + "/ack", "POST")).statusCode).toBe(200);
		expect((await request(job, "DELETE")).statusCode).toBe(kind === "job" ? 409 : 204);
		expect(readFileSync(outside, "utf8")).toBe("safe");
		expect(logs.join("")).not.toContain(dataDir);
	}
);

test.each(["ENOSPC", "EDQUOT"])("maps %s privately and cleans up unpublished output", async code => {
	let path!: string;
	const { submit, request, manifest, events, logs } = worker(async (_job, _signal, _progress, files) => {
		path = join(files.directory, "incomplete");
		writeFileSync(path, "incomplete");
		throw Object.assign(new Error(path), { code });
	});
	const job = await submit();
	const history = await events(job);
	const failure = { code: "INSUFFICIENT_STORAGE", message: errorMessages.INSUFFICIENT_STORAGE };
	expect(history.at(-1)).toMatchObject({ type: "jobFailed", data: failure });
	expect((await request(job)).json().error).toEqual(failure);
	expect(await manifest(job)).toEqual([]);
	expect(existsSync(path)).toBe(false);
	expect(logs.join("") + JSON.stringify(history)).not.toContain(path);
});

test("cancellation drains pending registration, retains published files and ignores late callbacks", async () => {
	const release = Promise.withResolvers<void>();
	const jobs = new InMemoryJobRepository();
	let output!: JobOutput;
	const queue = new JobQueue(jobs, async (_job, _signal, _progress, files) => {
		output = files;
		produce(files, Buffer.from("first"));
		await release.promise;
		produce(files, Buffer.alloc(1024), "pending");
		return success;
	}, scratch());
	const { jobId } = queue.submit(payload)!;
	await vi.waitFor(() => expect(queue.events(jobId)?.history.at(-1)?.type).toBe("fileReady"));
	const files = queue.output(jobId)!;
	const pending = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const register = files.register.bind(files);
	vi.spyOn(files, "register").mockImplementation(async (path, signal) => {
		entered.resolve();
		await pending.promise;
		return register(path, signal);
	});
	release.resolve();
	await entered.promise;
	const cancellation = queue.cancel(jobId);
	expect(jobs.get(jobId)?.status).toBe("running");
	expect(queue.cleanup(jobId, true)).toBe(false);
	pending.resolve();
	await cancellation;
	output.complete("late");
	expect(queue.events(jobId)?.history.map(e => e.type)).toEqual([
		"jobQueued", "jobStarted", "fileReady", "jobCancelled",
	]);
	expect(files.manifest().files).toHaveLength(1);
	expect(queue.cleanup(jobId, true)).toBe(false);
	await queue.stop();
});

test("capacity skips protected terminal files, rejects when full and evicts the first eligible job", async () => {
	const jobs = new InMemoryJobRepository();
	const hold = Promise.withResolvers<void>();
	let calls = 0;
	const queue = new JobQueue(jobs, async (_job, _signal, _progress, files) => {
		if (++calls === 1) produce(files, Buffer.from("first"));
		else await hold.promise;
		return success;
	}, scratch());
	const first = queue.submit(payload)!;
	await vi.waitFor(() => expect(jobs.get(first.jobId)?.status).toBe("completed"));
	const active = queue.submit(payload)!;
	const third = queue.submit(payload)!;
	for (let i = 0; i < 97; i++) expect(queue.submit(payload)).toBeDefined();
	expect(queue.submit(payload)).toBeUndefined();
	await queue.cancel(third.jobId);
	expect(queue.submit(payload)).toBeDefined();
	expect(jobs.get(first.jobId)?.status).toBe("completed");
	expect(jobs.get(active.jobId)?.status).toBe("running");
	expect(jobs.get(third.jobId)).toBeUndefined();
	hold.resolve();
	await queue.stop();
});

test("expires abandoned terminal jobs on a timer without sweeping active jobs or old data", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	onTestFinished(() => { vi.useRealTimers(); });
	const hold = Promise.withResolvers<void>();
	const jobs = new InMemoryJobRepository();
	const root = scratch();
	const old = join(root, "deemix-worker-old");
	mkdirSync(old);
	let calls = 0;
	let firstPath!: string;
	const queue = new JobQueue(jobs, async (_job, _signal, _progress, files) => {
		if (++calls === 1) firstPath = produce(files, Buffer.from("first"));
		else await hold.promise;
		return success;
	}, root, 1);
	const a = queue.submit(payload)!;
	const b = queue.submit(payload)!;
	await new Promise<void>(resolve => queue.events(a.jobId)!.subscribe(0, () => {}, resolve));
	await new Promise(resolve => setImmediate(resolve));
	expect(jobs.get(a.jobId)?.status).toBe("completed");
	vi.advanceTimersByTime(999);
	expect(existsSync(firstPath)).toBe(true);
	vi.advanceTimersByTime(1);
	expect(existsSync(firstPath)).toBe(false);
	expect(jobs.get(a.jobId)).toBeUndefined();
	expect(queue.events(a.jobId)).toBeUndefined();
	expect(jobs.get(b.jobId)?.status).toBe("running");
	expect(existsSync(old)).toBe(true);
	hold.resolve();
	await queue.stop();
});

function stream(url: string) {
	return new Promise<IncomingMessage>((resolve, reject) => get(url, { headers }, resolve).on("error", reject));
}

test("interrupts a loopback transfer, resumes exact bytes and defers ack cleanup until readers disconnect", async () => {
	// Larger than the socket buffers. A paused reader holds the only transfer slot.
	const bytes = Buffer.alloc(12 * 1024 * 1024, "test bytes");
	let path!: string;
	const { app, submit, manifest, events, request } = worker(async (_job, _signal, _progress, files) => {
		path = produce(files, bytes);
		return success;
	}, { maxTransfers: 1 });
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	const job = await submit();
	await events(job);
	const [entry] = await manifest(job);
	const file = job + "/files/" + entry!.fileId;
	const url = base + file;
	const interrupted = await stream(url);
	const first = await new Promise<Buffer>(resolve => interrupted.once("data", chunk => {
		interrupted.destroy();
		resolve(chunk);
	}));
	expect(first.length).toBeLessThan(bytes.length);
	await vi.waitFor(async () => expect((await request(file, "GET", "bytes=0-0")).statusCode).toBe(206));
	const resumed = await fetch(url, { headers: { ...headers, range: "bytes=" + first.length + "-" } });
	expect(resumed.status).toBe(206);
	const actual = Buffer.concat([first, Buffer.from(await resumed.arrayBuffer())]);
	expect(actual.equals(bytes)).toBe(true);
	expect(digest(actual)).toBe(entry!.sha256);
	const held = await stream(url);
	try {
		expect(held.statusCode).toBe(200);
		error(await request(file), 429, "RATE_LIMITED");
		expect((await request(file + "/ack", "POST")).statusCode).toBe(200);
		error(await request(job, "DELETE"), 409, "INVALID_JOB_STATE");
		expect(existsSync(path)).toBe(true);
	} finally {
		held.destroy();
	}
	await vi.waitFor(() => expect(existsSync(path)).toBe(false));
	expect((await request(job, "DELETE")).statusCode).toBe(204);
});

test("expiry waits for a paused transfer and shutdown aborts stalled clients", async () => {
	let path!: string;
	const { app, submit, manifest, events, request } = worker(async (_job, _signal, _progress, files) => {
		path = produce(files, Buffer.alloc(12 * 1024 * 1024));
		return success;
	}, { ttlSeconds: 60 });
	const base = await app.listen({ host: "127.0.0.1", port: 0 });
	const job = await submit();
	await events(job);
	const url = base + job + "/files/" + (await manifest(job))[0]!.fileId;
	const held = await stream(url);
	try {
		expect(held.statusCode).toBe(200);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 61_000);
		error(await request(job, "DELETE"), 409, "INVALID_JOB_STATE");
		expect(existsSync(path)).toBe(true);
		await app.close();
		await vi.waitFor(() => expect(existsSync(path)).toBe(false));
	} finally {
		vi.useRealTimers();
		held.destroy();
	}
});
