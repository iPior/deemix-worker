import { audio } from "./audio.js";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobEventSchema, JobSchema, type Bitrate } from "@deemix-worker/protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { readConfig } from "../src/config.js";

const program = { entry: new URL("./offline-provider.ts", import.meta.url), execArgv: ["--import", "tsx"] };

function fixture(child = program) {
	const root = mkdtempSync(join(tmpdir(), "provider-"));
	const data = join(root, "data");
	const file = join(root, "credential");
	const token = randomUUID();
	const marker = randomUUID();
	const env = { WORKER_TOKEN: token, WORKER_DATA_DIR: data, WORKER_DEEZER_ARL_FILE: file };
	const surface: string[] = [];
	const apps = new Set<ReturnType<typeof buildApp>>();
	onTestFinished(async () => {
		vi.useRealTimers();
		for (const app of apps) await app.close();
		rmSync(root, { recursive: true, force: true });
	});
	function rotate(prefix: string) {
		writeFileSync(file + ".new", prefix + "-" + marker + "\n", { mode: 0o600 });
		renameSync(file + ".new", file);
	}
	rotate("first");
	function start(mock = false) {
		const config = readConfig(mock ? { ...env, WORKER_MOCK_JOBS: "true" } : { ...env, WORKER_DEEMIX_JOBS: "true" }, child);
		const app = buildApp({ ...config, logStream: { write: line => surface.push(line) } });
		apps.add(app);
		const headers = { authorization: "Bearer " + token };
		async function request(url: string, method: "GET" | "POST" = "GET", payload?: object) {
			const reply = await app.inject({ url, method, payload, headers });
			surface.push(JSON.stringify(reply.headers), reply.body);
			return reply;
		}
		async function submit(id = 1, bitrate: Bitrate = "320") {
			const response = await request("/v1/jobs", "POST", { url: "https://deezer.com/playlist/" + id, bitrate });
			expect(response.statusCode).toBe(202);
			return "/v1/jobs/" + response.json().jobId;
		}
		async function settle(path: string) {
			const body = (await request(path + "/events")).body;
			const events = body.split("\n\n").filter(Boolean)
				.map(frame => JobEventSchema.parse(JSON.parse(frame.split("\ndata: ")[1]!)));
			const job = JobSchema.parse((await request(path)).json());
			return { events, job };
		}
		return { app, request, submit, settle };
	}
	function checkPrivacy() {
		for (const item of readdirSync(data, { recursive: true, withFileTypes: true })) {
			const path = join(item.parentPath, item.name);
			surface.push(item.name);
			if (item.isFile()) surface.push(readFileSync(path, "latin1"));
		}
		for (const secret of [token, marker, root, "signed.invalid", "private-error", "private-fixture-", "license_token", "cookieJar"]) {
			expect(surface.some(value => value.includes(secret))).toBe(false);
		}
	}
	return { data, file, rotate, start, checkPrivacy, env };
}

test("authenticates only on dequeue, rotates, transfers positional files and keeps private inputs out of every surface", async () => {
	const { start, file, checkPrivacy, rotate } = fixture();
	const { app, request, submit, settle } = start();
	expect((await app.inject({ url: "/health" })).statusCode).toBe(401);
	expect((await request("/health")).json()).toEqual({ status: "ok" });
	expect((await request("/v1/jobs", "POST", {
		url: "https://deezer.com/playlist/1", bitrate: "128", arl: randomUUID(),
	})).statusCode).toBe(400);
	const first = await submit(1, "128");
	const second = await submit(2, "320");
	rotate("second");
	const third = await submit(2, "flac");
	for (const [path, format] of [[first, 1], [second, 3], [third, 9]] as const) {
		const { events, job } = await settle(path);
		expect(events.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "trackProgress", "fileReady", "jobFinished"]);
		expect(job).toMatchObject({ status: "completed", summary: { successfulTracks: 1, failedTracks: 1 } });
		const manifest = (await request(path + "/files")).json();
		expect(manifest.files).toHaveLength(1);
		expect(manifest.files[0].relativePath).toBe(format === 9 ? "track-01.flac" : "track-01.mp3");
		const url = path + "/files/" + manifest.files[0].fileId;
		expect((await request(url)).rawPayload).toEqual(audio(format));
		checkPrivacy();
		expect((await request(url + "/ack", "POST")).json().status).toBe("acknowledged");
	}
	unlinkSync(file);
	expect((await settle(await submit())).job).toMatchObject({ status: "failed", error: { code: "INTERNAL_ERROR" } });
	rotate("first");
	renameSync(file, file + ".old");
	symlinkSync(file + ".old", file);
	expect((await settle(await submit())).job.status).toBe("failed");
	checkPrivacy();
}, 30_000);

test.each(["anonymous", "inconsistent", "throws", "expired", "engine", "storage"])(
	"fails privately on %s without replay or fallback", async kind => {
		const { start, rotate, checkPrivacy } = fixture();
		rotate(kind);
		const { submit, settle } = start();
		const { job, events } = await settle(await submit());
		const code = kind === "storage" ? "INSUFFICIENT_STORAGE" : "INTERNAL_ERROR";
		expect(job).toMatchObject({ status: "failed", error: { code } });
		expect(events.filter(e => e.type === "jobFailed")).toHaveLength(1);
		expect(events.some(e => e.type === "fileReady")).toBe(false);
		checkPrivacy();
	}, 15_000
);

test("kills active work on cancel and shutdown and recovers queued jobs only in their own namespace", async () => {
	const { start, rotate, file, data, checkPrivacy } = fixture();
	rotate("stall");
	const provider = start();
	const active = await provider.submit();
	const pending = await provider.submit();
	const cancelled = await provider.submit();
	expect((await provider.request(cancelled + "/cancel", "POST")).json().status).toBe("cancelled");
	const marker = join(data, "deemix-worker-provider", active.split("/").at(-1)!, "login");
	await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
	const pid = Number(readFileSync(marker));
	await provider.app.close();
	expect(() => process.kill(pid, 0)).toThrow();

	unlinkSync(file);
	const mock = start(true);
	expect((await mock.request(pending)).statusCode).toBe(404);
	await mock.submit();
	const mockPending = await mock.submit();
	await mock.app.close();

	rotate("first");
	const resumed = start();
	expect((await resumed.request(mockPending)).statusCode).toBe(404);
	expect((await resumed.settle(active)).job.status).toBe("failed");
	expect((await resumed.settle(cancelled)).job.status).toBe("cancelled");
	expect((await resumed.settle(pending)).job.status).toBe("completed");
	await resumed.app.close();

	const restored = start(true);
	expect((await restored.request(pending)).statusCode).toBe(404);
	expect((await restored.request(mockPending)).json().status).toBe("running");
	checkPrivacy();
}, 20_000);

test.each(["login", "job"])("enforces the exact %s deadline and kills stalled work before advancing", async phase => {
	const { rotate, env, data } = fixture();
	rotate(phase === "login" ? "stall" : "hang");
	mkdirSync(data);
	const { runner } = readConfig({ ...env, WORKER_DEEMIX_JOBS: "true" }, program);
	expect(runner).toBeTypeOf("function");
	const progress = vi.fn();
	const complete = vi.fn();
	const job = {
		jobId: randomUUID(), status: "queued", createdAt: new Date().toISOString(),
		url: "https://deezer.com/playlist/1", bitrate: "128",
	} as const;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const done = vi.fn();
	const result = runner!(job, new AbortController().signal, progress, { directory: data, complete, track: vi.fn() })
		.then(done, () => done("failed"));
	const marker = join(data, phase);
	await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
	const pid = Number(readFileSync(marker));
	const limit = phase === "login" ? 30_000 : 900_000;
	vi.advanceTimersByTime(limit - 1 - performance.now());
	expect(done).not.toHaveBeenCalled();
	expect(process.kill(pid, 0)).toBe(true);
	vi.advanceTimersByTime(1);
	await result;
	expect(done).toHaveBeenCalledWith("failed");
	expect(() => process.kill(pid, 0)).toThrow();
	expect(complete).not.toHaveBeenCalled();
}, 15_000);

test("active cancellation reaps a stalled engine before the next FIFO job can run", async () => {
	const { data, rotate, start, checkPrivacy } = fixture();
	rotate("hang");
	const worker = start();
	const active = await worker.submit();
	const next = await worker.submit();
	const marker = join(data, "deemix-worker-provider", active.split("/").at(-1)!, "job");
	await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
	const pid = Number(readFileSync(marker));
	rotate("first");
	expect((await worker.request(active + "/cancel", "POST")).json().status).toBe("cancelled");
	expect(() => process.kill(pid, 0)).toThrow();
	expect((await worker.settle(next)).job.status).toBe("completed");
	expect((await worker.settle(active)).events.at(-1)?.type).toBe("jobCancelled");
	checkPrivacy();
}, 20_000);

test.each([
	["lyrics", "anonymous"], ["album", "anonymous"], ["engine", "anonymous"], ["state", "anonymous"],
	["lyrics", "changed"], ["album", "badtoken"],
	["lyrics", "authenticated"], ["album", "authenticated"],
])("stops all tracks on explicit session loss during %s (%s)", async (target, mode) => {
	const directory = mkdtempSync(join(tmpdir(), "logout-"));
	// Observe the child independently. Parent-side termination could mask
	// requests started after an optional lookup catches a logout error.
	const child = fork(new URL("./session-loss.ts", import.meta.url), [target, mode], {
		execArgv: program.execArgv, env: { DEEMIX_MUSIC_DIR: directory }, timeout: 10_000,
	});
	const messages: string[] = [];
	child.on("message", ({ type }: { type: string }) => {
		messages.push(type);
		if (type === "authenticated") child.send("run");
	});
	try {
		const closed = once(child, "close");
		child.send({ job: { url: "https://deezer.com/playlist/1", bitrate: "320" }, directory, arl: "synthetic" });
		const [code, signal] = await closed;
		const calls = readFileSync(join(directory, "calls"), "utf8").trim().split("\n");
		expect(signal).toBeNull();
		if (target === "lyrics" || target === "album") {
			expect(calls.filter(method => method === "deezer.pageTrack")).toHaveLength(2);
			expect(calls).toContain(target === "lyrics" ? "song.getLyrics" : "album.getData");
		}
		if (mode !== "authenticated") {
			expect(calls).toContain("logout");
			expect(calls.slice(calls.indexOf("logout") + 1)).toEqual([]);
			expect(messages).toEqual(["authenticated"]);
			expect(code).toBe(1);
		} else {
			expect(calls).toContain("renewed");
			expect(calls.filter(method => method === "API")).toHaveLength(2);
			expect(calls).toContain("media");
			expect(messages.at(-1)).toBe("done");
			expect(code).toBe(0);
		}
	} finally {
		child.kill("SIGKILL");
		rmSync(directory, { recursive: true, force: true });
	}
}, 15_000);

test.each([
	"clean", "lossless", "tag", "comments", "signed", "secret",
	"license", "track", "gateway", "newlicense", "newgateway",
	"account", "denied", "optional", "short", "next", "count", "row", "mismatch",
])(
	"runs the engine and inspects %s source bytes before publication", async mode => {
		const { start, rotate, checkPrivacy, data, env } = fixture({
			...program, entry: new URL("./engine-provider.ts", import.meta.url),
		});
		rotate(mode);
		const worker = start();
		const lossless = ["lossless", "comments"].includes(mode);
		const path = await worker.submit(1, lossless ? "flac" : "320");
		const { events, job } = await worker.settle(path);
		const dir = join(data, "deemix-worker-provider", job.jobId);
		if (mode === "clean" || mode === "lossless") {
			expect(job.status).toBe("completed");
			expect(readdirSync(dir)).toEqual([lossless ? "track-01.flac" : "track-01.mp3"]);
			const bytes = audio(lossless ? 9 : 3);
			const [file] = (await worker.request(path + "/files")).json().files;
			expect(file.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
			await worker.app.close();
			const restored = start();
			expect((await restored.settle(path)).events).toEqual(events);
			const url = path + "/files/" + file.fileId;
			const range = await restored.app.inject({ url, headers: { authorization: "Bearer " + env.WORKER_TOKEN, range: "bytes=4-" } });
			expect(range.statusCode).toBe(206);
			expect(range.rawPayload).toEqual(bytes.subarray(4));
			expect((await restored.request(url + "/ack", "POST")).statusCode).toBe(200);
		} else {
			expect(job.status).toBe("failed");
			expect(events.some(event => event.type === "fileReady")).toBe(false);
		}
		await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
		checkPrivacy();
	}, 15_000
);
