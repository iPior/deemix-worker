/// <reference lib="es2024.promise" />
import { randomUUID } from "node:crypto";
import {
	existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
	statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { JobFiles } from "../src/files.js";
import type { JobRunner } from "../src/queue.js";

const token = randomUUID();
const headers = { authorization: "Bearer " + token };
const payload = { url: "https://deezer.com/playlist/12", bitrate: "320" };
const success = { successfulTracks: 1, failedTracks: 0 };
const hold: JobRunner = async (_job, signal) => {
	await new Promise(resolve => signal.addEventListener("abort", resolve));
	return "cancelled";
};

function fixture(ttlSeconds?: number) {
	const dataDir = mkdtempSync(join(tmpdir(), "restart-"));
	const root = join(dataDir, "deemix-worker");
	const db = join(root, "jobs.sqlite");
	const apps = new Set<ReturnType<typeof buildApp>>();
	onTestFinished(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		for (const app of apps) await app.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	function start(runner?: JobRunner, ttl = ttlSeconds) {
		const app = buildApp({ token, dataDir, runner, ttlSeconds: ttl, logStream: { write() {} } });
		apps.add(app);
		const request = (path: string, method: "GET" | "POST" | "DELETE" = "GET", extra = {}) =>
			app.inject({ method, url: "/v1/jobs" + path, headers: { ...headers, ...extra } });
		const submit = (remoteAddress = "127.0.0.1") =>
			app.inject({ method: "POST", url: "/v1/jobs", headers, payload, remoteAddress });
		async function create() {
			const response = await submit();
			expect(response.statusCode).toBe(202);
			return "/" + response.json().jobId;
		}
		return { request, submit, create, close: () => app.close() };
	}
	return { dataDir, root, db, start };
}

function produce(path: (value: string) => void = () => {}): JobRunner {
	return async (_job, _signal, _progress, files) => {
		const name = join(files.directory, "track");
		writeFileSync(name, "fixture");
		path(name);
		files.complete(name);
		return success;
	};
}

test("opens private exclusive storage only for enabled jobs and keeps credentials out of SQLite", async () => {
	const { start, root, db } = fixture();
	await start().close();
	expect(existsSync(root)).toBe(false);
	const worker = start(hold);
	await worker.create();
	expect(() => start(hold)).toThrow();
	await worker.close();
	for (const path of [root, db]) expect(statSync(path).mode & 0o077).toBe(0);
	expect(readFileSync(db).includes(Buffer.from(token))).toBe(false);
	await start(hold).close();
});

test.each(["missing", "empty", "corrupt", "future", "linked", "bad row", "bad root"])(
	"refuses %s storage without silently resetting it", async kind => {
		const { start, db, root } = fixture();
		const worker = start(hold);
		await worker.create();
		await worker.close();
		expect(existsSync(db)).toBe(true);
		if (kind === "missing") unlinkSync(db);
		if (kind === "empty") writeFileSync(db, "");
		if (kind === "corrupt") writeFileSync(db, "invalid");
		if (kind === "linked") linkSync(db, db + "-link");
		if (kind === "future" || kind === "bad row") {
			const connection = new DatabaseSync(db);
			connection.exec(kind === "future" ? "PRAGMA user_version=99" : "UPDATE jobs SET state='{}'");
			connection.close();
		}
		if (kind === "bad root") {
			renameSync(root, root + "-old");
			symlinkSync(root + "-old", root);
		}
		const before = existsSync(db) && readFileSync(db);
		expect(() => start(hold)).toThrow();
		expect(existsSync(db) && readFileSync(db)).toEqual(before);
	}
);

test("closes queued streams, preserves cancellation and resumes FIFO once across repeated restarts", async () => {
	const { start } = fixture();
	const a = start(hold);
	const running = await a.create();
	const queued = await a.create();
	const cancelled = await a.create();
	const last = await a.create();
	await a.request(cancelled + "/cancel", "POST");
	const stream = a.request(queued + "/events").then(response => response.body);
	await new Promise(resolve => setImmediate(resolve));
	await a.close();
	expect(await stream).not.toContain("jobCancelled");
	const calls: string[] = [];
	const b = start(async job => {
		calls.push("/" + job.jobId);
		return success;
	});
	expect((await b.request(last + "/events")).body).toContain("jobFinished");
	expect(calls).toEqual([queued, last]);
	expect((await b.request(running)).json()).toMatchObject({ status: "failed", error: { code: "INTERNAL_ERROR" } });
	expect((await b.request(cancelled)).json().status).toBe("cancelled");
	const history = (await b.request(running + "/events")).body;
	expect(history.match(/jobFailed/g)).toHaveLength(1);
	await b.close();
	const c = start(hold);
	expect((await c.request(running + "/events")).body).toBe(history);
	expect((await c.request(running + "/events", "GET", { "last-event-id": "2" })).body)
		.toBe(history.slice(history.indexOf("id: 3")));
});

test("retains ranges, acknowledgement and original ready events after interrupted cleanup", async () => {
	const { start } = fixture();
	let path!: string;
	const a = start(produce(name => { path = name; }));
	const id = await a.create();
	const history = (await a.request(id + "/events")).body;
	const manifest = (await a.request(id + "/files")).json();
	const file = id + "/files/" + manifest.files[0].fileId;
	await a.close();
	const b = start(hold);
	expect((await b.request(id + "/files")).json()).toEqual(manifest);
	expect((await b.request(file, "GET", { range: "bytes=1-3" })).body).toBe("ixt");
	expect((await b.request(id, "DELETE")).statusCode).toBe(409);
	const directory = join(path, "..");
	const moved = directory + "-aside";
	renameSync(directory, moved);
	mkdirSync(directory);
	const ack = await b.request(file + "/ack", "POST");
	expect(ack.statusCode).toBe(200);
	expect((await b.request(id, "DELETE")).statusCode).toBe(409);
	await b.close();
	rmSync(directory, { recursive: true });
	renameSync(moved, directory);
	const c = start(hold);
	expect((await c.request(id + "/events")).body).toBe(history);
	expect((await c.request(id + "/files")).json().files[0].status).toBe("acknowledged");
	expect((await c.request(file + "/ack", "POST")).json()).toEqual(ack.json());
	expect(existsSync(path)).toBe(false);
	expect((await c.request(id, "DELETE")).statusCode).toBe(204);
	await c.close();
	expect((await start(hold).request(id)).statusCode).toBe(404);
});

test.each(["missing", "same bytes", "overwrite", "symlink", "hard link", "directory"])(
	"rejects %s substitution on restart and preserves foreign data", async kind => {
		const { start, dataDir } = fixture();
		let path!: string;
		const a = start(produce(name => { path = name; }));
		const id = await a.create();
		await a.request(id + "/events");
		const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
		await a.close();
		const foreign = join(dataDir, "foreign");
		writeFileSync(foreign, "private");
		if (kind === "missing" || kind === "same bytes" || kind === "symlink") unlinkSync(path);
		if (kind === "same bytes") writeFileSync(path, "fixture");
		if (kind === "overwrite") writeFileSync(path, "changed");
		if (kind === "symlink") symlinkSync(foreign, path);
		if (kind === "hard link") linkSync(path, foreign + "-link");
		if (kind === "directory") {
			const dir = join(path, "..");
			renameSync(dir, dir + "-old");
			mkdirSync(dir);
			writeFileSync(path, "foreign");
		}
		const b = start(hold);
		expect((await b.request(file)).json().code).toBe("FILE_NOT_FOUND");
		await b.request(file + "/ack", "POST");
		if (kind === "directory") {
			expect((await b.request(id, "DELETE")).statusCode).toBe(409);
			expect(readFileSync(path, "utf8")).toBe("foreign");
		}
		expect(readFileSync(foreign, "utf8")).toBe("private");
	}
);

test("counts downtime toward expiry and never sweeps unrelated roots", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { start, dataDir } = fixture(10);
	const old = join(dataDir, "deemix-worker-old");
	mkdirSync(old);
	let path!: string;
	const a = start(produce(value => { path = value; }));
	const id = await a.create();
	await a.request(id + "/events");
	await a.close();
	vi.setSystemTime(Date.now() + 9000);
	const b = start(hold);
	expect((await b.request(id)).statusCode).toBe(200);
	await b.close();
	vi.setSystemTime(Date.now() + 1000);
	const c = start(hold);
	expect((await c.request(id)).statusCode).toBe(404);
	expect(existsSync(path)).toBe(false);
	expect(existsSync(old)).toBe(true);
});

test("rolls back failed submissions and acknowledgements without leaking errors or losing bytes", async () => {
	const { start } = fixture();
	const a = start(produce());
	const fail = () => { throw new Error("private"); };
	const write = vi.spyOn(StatementSync.prototype, "run");
	write.mockImplementationOnce(fail);
	expect((await a.submit()).statusCode).toBe(500);
	const id = await a.create();
	await a.request(id + "/events");
	const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
	write.mockImplementationOnce(fail);
	const response = await a.request(file + "/ack", "POST");
	expect(response.statusCode).toBe(500);
	expect(response.body).not.toContain("private");
	expect((await a.request(file)).body).toBe("fixture");
	await a.close();
	expect((await start(hold).request(file)).body).toBe("fixture");
});

test("restores capacity and termination order even with equal timestamps", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { start } = fixture();
	const a = start(hold);
	const first = await a.create();
	const second = await a.create();
	const third = await a.create();
	for (let i = 0; i < 97; i++) expect((await a.submit("192.0.2." + (i + 1))).statusCode).toBe(202);
	await a.request(third + "/cancel", "POST");
	await a.request(second + "/cancel", "POST");
	await a.close();
	const b = start(hold);
	await b.create();
	expect((await b.request(third)).statusCode).toBe(404);
	expect((await b.request(second)).json().status).toBe("cancelled");
	expect((await b.request(first)).json().status).toBe("failed");
});

test("ends SSE at the last commit when terminal writes fail and recovers once", async () => {
	const { start } = fixture();
	const a = start(async () => {
		vi.spyOn(StatementSync.prototype, "run").mockImplementationOnce(() => { throw new Error("private"); });
		return success;
	});
	const id = await a.create();
	const history = (await a.request(id + "/events")).body;
	expect(history).toContain("jobStarted");
	expect(history).not.toContain("jobFinished");
	expect((await a.request(id)).json().status).toBe("running");
	await a.close();
	const b = start(hold);
	expect((await b.request(id + "/events")).body.match(/jobFailed/g)).toHaveLength(1);
});

test("keeps a running cancellation terminal with its published file and retries interrupted ack cleanup", async () => {
	const { start } = fixture();
	let path!: string;
	const a = start(async (...args) => {
		await produce(value => { path = value; })(...args);
		return hold(...args);
	});
	const id = await a.create();
	const manifest = async () => (await a.request(id + "/files")).json().files;
	await vi.waitFor(async () => expect(await manifest()).toHaveLength(1));
	const file = id + "/files/" + (await manifest())[0].fileId;
	expect((await a.request(id + "/cancel", "POST")).json().status).toBe("cancelled");
	await a.close();
	const b = start(hold);
	expect((await b.request(file)).body).toBe("fixture");
	const run = StatementSync.prototype.run;
	const writes = vi.spyOn(StatementSync.prototype, "run").mockImplementationOnce(run)
		.mockImplementationOnce(() => { throw new Error("interrupted after unlink"); });
	expect((await b.request(file + "/ack", "POST")).statusCode).toBe(200);
	await vi.waitFor(() => expect(existsSync(path)).toBe(false));
	expect(writes).toHaveBeenCalledTimes(2);
	await b.close();
	const c = start(hold);
	expect((await c.request(id)).json().status).toBe("cancelled");
	expect((await c.request(file + "/ack", "POST")).statusCode).toBe(200);
	expect((await c.request(id, "DELETE")).statusCode).toBe(204);
});

test("never publishes an uncommitted file or consumes its event ID", async () => {
	const { start } = fixture();
	const a = start(async (...args) => {
		await produce()(...args);
		vi.spyOn(StatementSync.prototype, "run").mockImplementationOnce(() => { throw new Error("write failed"); });
		return success;
	});
	const id = await a.create();
	const history = (await a.request(id + "/events")).body;
	expect(history).not.toContain("fileReady");
	expect(history).toContain("jobFailed");
	expect(history).toContain("id: 3\n");
	expect((await a.request(id + "/files")).json().files).toEqual([]);
	await a.close();
	const b = start(hold);
	expect((await b.request(id + "/events")).body).toBe(history);
	expect((await b.request(id + "/files")).json().files).toEqual([]);
});

test.each(["ack", "expiry"])("removes only the original nested outputs during %s cleanup", async trigger => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { start, root, dataDir } = fixture(60);
	const a = start(async (_job, _signal, _progress, output) => {
		for (const name of ["one", "two", "three", "four", "five", "six", "intact"]) {
			const path = join(output.directory, name, "track");
			mkdirSync(join(output.directory, name));
			writeFileSync(path, "owned");
			output.complete(path);
		}
		const partial = join(output.directory, "incomplete.part");
		writeFileSync(partial, "partial");
		output.complete(partial);
		return success;
	});
	const id = await a.create();
	await a.request(id + "/events");
	const files = (await a.request(id + "/files")).json().files;
	expect(files).toHaveLength(7);
	await a.close();

	const dir = join(root, id);
	for (const name of ["one/track", "two/track", "three", "four/track", "five/track", "six/track"]) {
		renameSync(join(dir, name), join(dataDir, name.split("/")[0]!));
	}
	for (const name of ["one/track", "three", "sibling"]) {
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "marker"), "foreign");
	}
	writeFileSync(join(dir, "two/track"), "foreign");
	writeFileSync(join(dir, "loose"), "foreign");
	symlinkSync(join(dataDir, "four"), join(dir, "four/track"));
	linkSync(join(dataDir, "five"), join(dir, "five/track"));
	// Move the original file into a different directory at the same relative path.
	renameSync(join(dataDir, "three/track"), join(dir, "three/track"));
	if (trigger === "expiry") vi.setSystemTime(Date.now() + 61_000);
	const b = start(hold);
	if (trigger === "ack") {
		for (const file of files) {
			expect((await b.request(id + "/files/" + file.fileId + "/ack", "POST")).statusCode).toBe(200);
		}
		await b.request(id, "DELETE");
	}
	await b.close();
	const c = start(hold);
	for (const name of ["one/track/marker", "three/marker", "sibling/marker", "two/track", "loose"]) {
		expect(readFileSync(join(dir, name), "utf8")).toBe("foreign");
	}
	for (const name of ["four/track", "five/track", "three/track"]) expect(existsSync(join(dir, name))).toBe(true);
	expect(existsSync(join(dir, "intact"))).toBe(false);
	expect(existsSync(join(dir, "incomplete.part"))).toBe(false);
	await c.close();
	for (const name of ["one/track", "two/track", "three", "four/track", "five/track", "sibling", "loose"]) {
		rmSync(join(dir, name), { recursive: true });
	}
	await start(hold).close();
	expect(existsSync(dir)).toBe(false);
});

test("hides every route during blocked expiry and retries even after a longer TTL restart", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const { start, root } = fixture(60);
	const a = start(produce());
	const id = await a.create();
	await a.request(id + "/events");
	const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
	await a.close();
	const dir = join(root, id);
	renameSync(dir, dir + "-moved");
	mkdirSync(dir);
	const now = Date.now();
	vi.setSystemTime(now + 61_000);
	for (const time of [now + 61_000, now]) {
		vi.setSystemTime(time);
		const b = start(hold);
		for (const [path, method] of [
			[id, "GET"], [id + "/events", "GET"], [id + "/files", "GET"], [file, "GET"],
			[file + "/ack", "POST"], [id + "/cancel", "POST"], [id, "DELETE"],
		] as const) {
			const response = await b.request(path, method);
			expect(response.statusCode).toBe(404);
			expect(response.json().code).toBe("JOB_NOT_FOUND");
		}
		expect((await b.request(file, "GET", { range: "bytes=0-2" })).statusCode).toBe(404);
		await b.close();
	}
	rmSync(dir, { recursive: true });
	renameSync(dir + "-moved", dir);
	const c = start(hold);
	expect((await c.request(id)).statusCode).toBe(404);
	expect(existsSync(dir)).toBe(false);
});

test.each(["INSERT", "DELETE"])("preserves eviction order when capacity admission fails on %s", async operation => {
	const { start } = fixture();
	const a = start(hold);
	await a.create();
	const newer = await a.create();
	const oldest = await a.create();
	for (let i = 1; i <= 97; i++) expect((await a.submit("192.0.2." + i)).statusCode).toBe(202);
	expect((await a.submit()).statusCode).toBe(429);
	await a.request(oldest + "/cancel", "POST");
	await a.request(newer + "/cancel", "POST");
	const history = (await a.request(oldest + "/events")).body;
	const run = StatementSync.prototype.run;
	let injected = false;
	const spy = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...args) {
		if (!injected && this.sourceSQL.startsWith(operation)) {
			injected = true;
			throw new Error("simulated storage failure");
		}
		return run.apply(this, args);
	});
	expect((await a.submit()).statusCode).toBe(500);
	spy.mockRestore();
	expect(injected).toBe(true);
	expect((await a.request(oldest + "/events")).body).toBe(history);
	expect((await a.request(newer)).statusCode).toBe(200);
	await a.close();
	const b = start(hold);
	expect((await b.request(oldest + "/events")).body).toBe(history);
	expect((await b.request(newer)).statusCode).toBe(200);
	await b.create();
	expect((await b.request(oldest)).statusCode).toBe(404);
	expect((await b.request(newer)).json().status).toBe("cancelled");
});

test("expiry rejects new readers while a reserved transfer finishes", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const { start } = fixture(10);
	let path!: string;
	const a = start(produce(value => { path = value; }));
	const id = await a.create();
	await a.request(id + "/events");
	const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const open = JobFiles.prototype.open;
	vi.spyOn(JobFiles.prototype, "open").mockImplementationOnce(async function (this: JobFiles, entry) {
		entered.resolve();
		await release.promise;
		return open.call(this, entry);
	});
	const reader = a.request(file).then(response => response.body);
	await entered.promise;
	try {
		vi.advanceTimersByTime(10_000);
		expect(existsSync(path)).toBe(true);
		expect((await a.request(file)).statusCode).toBe(404);
		expect((await a.request(file, "GET", { range: "bytes=1-2" })).statusCode).toBe(404);
	} finally {
		release.resolve();
		expect(await reader).toBe("fixture");
	}
	await vi.waitFor(() => expect(existsSync(path)).toBe(false));
});

test("a disk error removes only the reported partial output and leaves unreported siblings alone", async () => {
	const { start, root } = fixture();
	const a = start(async (_job, _signal, _progress, output) => {
		const path = join(output.directory, "unfinished.part");
		writeFileSync(path, "partial");
		writeFileSync(join(output.directory, "sibling"), "unrelated");
		throw Object.assign(new Error("out of space"), { code: "ENOSPC", path });
	});
	const id = await a.create();
	expect((await a.request(id + "/events")).body).toContain("INSUFFICIENT_STORAGE");
	await a.close();
	await start(hold).close();
	expect(existsSync(join(root, id, "unfinished.part"))).toBe(false);
	expect(readFileSync(join(root, id, "sibling"), "utf8")).toBe("unrelated");
});

test.each(["existing", "missing", "nested", "removed"])("creates private ephemeral output with %s TMPDIR", async kind => {
	const { dataDir } = fixture();
	const parent = join(dataDir, "temp", kind === "nested" ? "nested" : "");
	if (kind === "existing" || kind === "removed") mkdirSync(parent);
	vi.stubEnv("TMPDIR", parent);
	let path!: string;
	const app = buildApp({ token, runner: produce(value => { path = value; }), logStream: { write() {} } });
	try {
		if (kind === "removed") rmSync(parent, { recursive: true });
		const job = await app.inject({ url: "/v1/jobs", method: "POST", headers, payload });
		const url = "/v1/jobs/" + job.json().jobId;
		expect((await app.inject({ url: url + "/events", headers })).body).toContain("jobFinished");
		expect((await app.inject({ url: url + "/files", headers })).json().files).toHaveLength(1);
		const root = join(path, "../..");
		expect(root.startsWith(join(parent, "deemix-worker-"))).toBe(true);
		expect(statSync(root).mode & 0o077).toBe(0);
		expect(existsSync(join(parent, "deemix-worker"))).toBe(false);
	} finally {
		vi.unstubAllEnvs();
		await app.close();
	}
});

function failExpiryWrite(failure: "marker" | "delete") {
	const run = StatementSync.prototype.run;
	return vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...args) {
		const marker = this.sourceSQL.startsWith("INSERT") && JSON.parse(String(args[1])).deleting;
		if (failure === "marker" ? marker : this.sourceSQL.startsWith("DELETE")) throw new Error("blocked");
		return run.apply(this, args);
	});
}

test.each([
	["startup", "marker"], ["sweep", "marker"], ["startup", "delete"], ["sweep", "delete"],
] as const)("denies expired terminal jobs during %s with a blocked %s write and retries after repair", async (phase, failure) => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const { root, start } = fixture(phase === "startup" ? 3600 : 10);
	const jobs = [];
	let index = 0;
	const a = start(async (...args) => {
		await produce()(...args);
		if (++index === 2) throw new Error("synthetic");
		return index === 3 ? "cancelled" : success;
	});
	for (const status of ["completed", "failed", "cancelled"]) {
		const id = await a.create();
		await a.request(id + "/events");
		expect((await a.request(id)).json().status).toBe(status);
		const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
		jobs.push({ id, file });
	}
	if (phase === "startup") await a.close();
	const write = failExpiryWrite(failure);
	vi.advanceTimersByTime(10_000);
	const first = phase === "startup" ? start(hold, 10) : a;
	for (const attempt of [0, 1]) {
		const current = attempt === 0 ? first : start(hold, 3600);
		for (const { id, file } of jobs) {
			for (const [path, method] of [
				[id, "GET"], [id + "/events", "GET"], [id + "/files", "GET"], [file, "GET"],
				[file + "/ack", "POST"], [id + "/cancel", "POST"], [id, "DELETE"],
			] as const) {
				expect((await current.request(path, method)).statusCode).toBe(404);
			}
			expect((await current.request(file, "GET", { range: "bytes=1-2" })).statusCode).toBe(404);
			expect(existsSync(join(root, id, "track"))).toBe(failure === "marker");
		}
		vi.advanceTimersByTime(120_000);
		for (const { id } of jobs) expect((await current.request(id)).statusCode).toBe(404);
		await current.close();
	}
	expect(write.mock.calls.length).toBeGreaterThan(6);
	write.mockRestore();
	const repaired = start(hold, 3600);
	for (const { id } of jobs) {
		expect((await repaired.request(id)).statusCode).toBe(404);
		expect(existsSync(join(root, id))).toBe(false);
	}
});

test("checks expiry before the next sweep and preserves a reserved reader through a failed marker write", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	const { start } = fixture(10);
	let path!: string;
	const a = start(produce(value => { path = value; }));
	const id = await a.create();
	await a.request(id + "/events");
	const file = id + "/files/" + (await a.request(id + "/files")).json().files[0].fileId;
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const open = JobFiles.prototype.open;
	vi.spyOn(JobFiles.prototype, "open").mockImplementationOnce(async function (this: JobFiles, entry) {
		entered.resolve();
		await release.promise;
		return open.call(this, entry);
	});
	const reader = a.request(file).then(response => response.body);
	await entered.promise;
	const write = failExpiryWrite("marker");
	try {
		vi.setSystemTime(Date.now() + 10_000);
		expect((await a.request(file)).statusCode).toBe(404);
		vi.advanceTimersByTime(10_000);
		expect((await a.request(id)).statusCode).toBe(404);
		expect((await a.request(file, "GET", { range: "bytes=0-" })).statusCode).toBe(404);
		expect(existsSync(path)).toBe(true);
	} finally {
		release.resolve();
		expect(await reader).toBe("fixture");
	}
	await vi.waitFor(() => expect(write.mock.calls.length).toBeGreaterThan(1));
	expect(existsSync(path)).toBe(true);
	write.mockRestore();
	vi.advanceTimersByTime(10_000);
	expect(existsSync(path)).toBe(false);
});

test.each(["first", "middle", "last", "restored"])(
	"keeps the %s queued job cancellable after its start write fails", async position => {
		const { start } = fixture();
		const runner = vi.fn(hold);
		let worker = start(runner);
		const first = position === "first" ? undefined : await worker.create();
		let target = first && await worker.create();
		const sibling = position === "middle" || position === "restored" ? await worker.create() : undefined;
		const survivor = sibling && await worker.create();
		if (position === "restored") await worker.close();

		const run = StatementSync.prototype.run;
		let failed = false;
		const writes = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...args) {
			if (!failed && this.sourceSQL.startsWith("INSERT") && JSON.parse(String(args[1])).job.status === "running") {
				failed = true;
				throw new Error("failed start");
			}
			return run.apply(this, args);
		});
		if (position === "restored") worker = start(runner);
		else if (first) expect((await worker.request(first + "/cancel", "POST")).statusCode).toBe(200);
		else target = await worker.create();

		expect((await worker.request(target!)).json().status).toBe("queued");
		expect(failed).toBe(true);
		expect((await worker.submit()).statusCode).toBe(429);
		const queued = (await worker.request(target + "/events")).body;
		expect(queued).toContain("jobQueued");
		expect(queued).not.toContain("jobStarted");
		if (sibling) {
			writes.mockImplementationOnce(() => { throw new Error("failed cancellation"); });
			expect((await worker.request(target + "/cancel", "POST")).statusCode).toBe(500);
			expect((await worker.request(target + "/events")).body).toBe(queued);
			expect((await worker.request(sibling + "/cancel", "POST")).statusCode).toBe(200);
		}
		writes.mockRestore();
		for (let attempt = 0; attempt < 2; attempt++) {
			const cancelled = await worker.request(target + "/cancel", "POST");
			expect(cancelled.statusCode).toBe(200);
			expect(cancelled.json().status).toBe("cancelled");
		}
		const history = (await worker.request(target + "/events")).body;
		expect(history.startsWith(queued)).toBe(true);
		expect(history.match(/jobCancelled/g)).toHaveLength(1);
		expect(history).not.toContain("jobStarted");
		expect(runner).toHaveBeenCalledTimes(first ? 1 : 0);
		await worker.close();

		const restarted: string[] = [];
		for (let attempt = 0; attempt < 2; attempt++) {
			const next = start(async job => {
				restarted.push("/" + job.jobId);
				return success;
			});
			expect((await next.request(target + "/events")).body).toBe(history);
			expect((await next.request(target + "/cancel", "POST")).statusCode).toBe(200);
			if (sibling) expect((await next.request(sibling)).json().status).toBe("cancelled");
			if (survivor) expect((await next.request(survivor + "/events")).body).toContain("jobFinished");
			await next.close();
		}
		expect(restarted).toEqual(survivor ? [survivor] : []);
	}
);
