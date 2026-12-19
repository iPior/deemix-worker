/// <reference lib="es2024.promise" />
import { randomUUID } from "node:crypto";
import {
	CancelledJobSchema, errorMessages, JobEventSchema, JobSchema, QueuedJobSchema,
	type ErrorCode, type JobSummary,
} from "@deemix-worker/protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { readConfig } from "../src/config.js";
import type { JobRunner } from "../src/queue.js";

const token = randomUUID();
const headers = { authorization: `Bearer ${token}` };
const url = "/v1/jobs";
const payload = { url: "https://deezer.com/playlist/123", bitrate: "flac" };
const success = { successfulTracks: 1, failedTracks: 0 };

function worker(runner?: JobRunner) {
	const logs: string[] = [];
	const app = buildApp({ token, runner, logStream: { write: line => logs.push(line) } });
	onTestFinished(() => app.close());

	async function submit() {
		const response = await app.inject({ method: "POST", url, headers, payload });
		expect(response.statusCode).toBe(202);
		const job = QueuedJobSchema.parse(response.json());
		expect(job).toMatchObject(payload);
		return `${url}/${job.jobId}`;
	}

	async function status(path: string) {
		const response = await app.inject({ url: path, headers });
		expect(response.statusCode).toBe(200);
		return JobSchema.parse(response.json());
	}

	function cancel(path: string) {
		return app.inject({ method: "POST", url: path + "/cancel", headers });
	}

	async function events(path: string, after?: string) {
		const response = await app.inject({
			url: path + "/events",
			headers: after ? { ...headers, "last-event-id": after } : headers,
		});
		expect(response.statusCode).toBe(200);
		expect(response.headers["content-type"]).toContain("text/event-stream");
		return response.body.split("\n\n").filter(Boolean).map(frame => {
			const [id, data] = frame.split("\n");
			const event = JobEventSchema.parse(JSON.parse(data!.slice(6)));
			expect(id).toBe("id: " + event.id);
			expect(path).toBe(`${url}/${event.jobId}`);
			return event;
		});
	}

	return { app, logs, submit, status, cancel, events };
}

function error(response: { statusCode: number; json(): unknown }, status: number, code: ErrorCode) {
	expect(response.statusCode).toBe(status);
	expect(response.json()).toEqual({ code, message: errorMessages[code] });
}

test("job routes require explicit opt-in and the default service stays health-only", async () => {
	const { app } = worker();
	expect((await app.inject({ method: "POST", url, payload, headers })).statusCode).toBe(404);
	for (const value of [undefined, "false", "1", "TRUE", "true"]) {
		expect(readConfig({ WORKER_TOKEN: token, WORKER_MOCK_JOBS: value }).mockJobs).toBe(value === "true");
	}
});

test("protects all job routes and rejects invalid IDs, unknown jobs and unsafe submissions privately", async () => {
	const runner = vi.fn(async () => success);
	const { app, logs } = worker(runner);
	const secret = randomUUID();
	for (const suffix of ["", "/cancel", "/events"]) {
		const method = suffix === "/cancel" ? "POST" : "GET";
		const path = `${url}/${randomUUID()}${suffix}`;
		error(await app.inject({ method, url: path }), 401, "UNAUTHORIZED");
		error(await app.inject({ method, url: path, headers }), 404, "JOB_NOT_FOUND");
		for (const id of ["bad", "a".repeat(200)]) {
			error(await app.inject({ method, url: url + "/" + id + suffix, headers }), 400, "INVALID_REQUEST");
		}
	}
	const post = { method: "POST", url, payload, headers } as const;
	error(await app.inject({ ...post, headers: {} }), 401, "UNAUTHORIZED");
	error(await app.inject({ ...post, url: url + "?arl=" + secret }), 400, "INVALID_REQUEST");
	error(await app.inject({ ...post, headers: { ...headers, "content-type": "application/octet-stream" },
		payload: "invalid" }), 400, "INVALID_REQUEST");
	error(await app.inject({ ...post, payload: { value: "a".repeat(16384) } }), 413, "INVALID_REQUEST");
	for (const extra of [
		{ output: "/private" }, { arl: secret }, { settings: {} }, { url: payload.url + "?key=" + secret },
		{ bitrate: 320 }, { downloadLocation: "music" },
	]) {
		error(await app.inject({ ...post, payload: { ...payload, ...extra } }), 400, "INVALID_REQUEST");
	}
	expect(runner).not.toHaveBeenCalled();
	expect(logs.join("")).not.toContain(secret);
	expect(logs.join("")).not.toContain(token);
	expect((await app.inject({ url, headers })).statusCode).toBe(404);
});

test("runs identical requests in FIFO order and replays only valid aggregate progress after the cursor", async () => {
	const first = Promise.withResolvers<JobSummary>();
	const calls: string[] = [];
	let late!: (percent: number) => void;
	const { submit, events, status, app, cancel } = worker(async (job, _signal, progress) => {
		calls.push(url + "/" + job.jobId);
		if (calls.length > 1) return success;
		late = progress;
		for (const value of [NaN, -1, 150, 33, 33]) progress(value);
		return first.promise;
	});
	const [a, b] = await Promise.all([submit(), submit()]);
	expect(a).not.toBe(b);
	expect(calls).toEqual([a]);
	expect((await status(a)).status).toBe("running");
	expect((await status(b)).status).toBe("queued");
	const summary = { successfulTracks: 2, failedTracks: 1 };
	first.resolve(summary);
	expect(await status(a)).toMatchObject({ status: "completed", summary });
	late(99);
	expect(await status(b)).toMatchObject({ status: "completed", summary: success });
	expect(calls).toEqual([a, b]);
	const history = await events(a);
	expect(history.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "trackProgress", "jobFinished"]);
	expect(history.map(e => e.id)).toEqual([1, 2, 3, 4]);
	expect(history[2]?.data).toEqual({ percent: 33 });
	expect(history[3]?.data).toEqual(summary);
	expect(await events(a, "2")).toEqual(history.slice(2));
	expect(await events(a, "4")).toEqual([]);
	for (const cursor of ["", "0", "-1", "1.0", "1e0", "5", "1, 2", "9007199254740992"]) {
		error(await app.inject({
			url: a + "/events", headers: { ...headers, "last-event-id": cursor },
		}), 400, "INVALID_REQUEST");
	}
	error(await cancel(a), 409, "INVALID_JOB_STATE");
});

test("sanitizes thrown errors and total failures and keeps serving the next job", async () => {
	const secret = randomUUID();
	let n = 0;
	const { submit, events, status, cancel, logs } = worker(async () => {
		if (++n === 1) throw new Error("/private/" + secret);
		if (n === 2) return { successfulTracks: 0, failedTracks: 2 };
		return success;
	});
	for (let i = 0; i < 2; i++) {
		const path = await submit();
		const failure = { code: "INTERNAL_ERROR", message: errorMessages.INTERNAL_ERROR };
		expect(await status(path)).toMatchObject({ status: "failed", error: failure });
		expect((await events(path)).at(-1)).toMatchObject({ type: "jobFailed", data: failure });
		error(await cancel(path), 409, "INVALID_JOB_STATE");
	}
	expect((await status(await submit())).status).toBe("completed");
	expect(logs.join("")).not.toContain(secret);
});

test("cancellation skips queued work and waits for an active runner before confirmation and advancement", async () => {
	const first = Promise.withResolvers<JobSummary>();
	const aborted = Promise.withResolvers<void>();
	const calls: string[] = [];
	const { submit, events, status, cancel, app } = worker(async (job, signal) => {
		calls.push(url + "/" + job.jobId);
		signal.addEventListener("abort", () => aborted.resolve());
		return first.promise;
	});
	const a = await submit();
	const b = await submit();
	const c = await submit();
	for (const body of [{}, "null", "false"]) {
		error(await app.inject({ url: b + "/cancel", method: "POST", payload: body,
			headers: { ...headers, "content-type": "application/json" } }), 400, "INVALID_REQUEST");
	}
	const cancelled = CancelledJobSchema.parse((await cancel(b)).json());
	expect((await cancel(b)).json()).toEqual(cancelled);
	expect((await events(b)).map(e => e.type)).toEqual(["jobQueued", "jobCancelled"]);
	const pending = Promise.all([cancel(a), cancel(a)]);
	await aborted.promise;
	expect(calls).toEqual([a]);
	expect((await status(a)).status).toBe("running");
	expect((await status(c)).status).toBe("queued");
	first.resolve(success);
	for (const response of await pending) {
		expect(response.statusCode).toBe(200);
		expect(CancelledJobSchema.parse(response.json())).toEqual(await status(a));
	}
	expect(calls).toEqual([a, c]);
	expect((await events(a)).map(e => e.type)).toEqual(["jobQueued", "jobStarted", "jobCancelled"]);
});

test("rejects a full queue and evicts terminal snapshots and replay in order of termination", async () => {
	const { app, submit, cancel, status } = worker(async (_job, signal) => {
		await new Promise(resolve => signal.addEventListener("abort", resolve));
		return "cancelled";
	});
	const running = await submit();
	const second = await submit();
	const third = await submit();
	const post = { url, method: "POST", headers, payload } as const;
	for (let i = 0; i < 97; i++) {
		const response = await app.inject({ ...post, remoteAddress: "192.0.2." + (i + 1) });
		expect(response.statusCode).toBe(202);
	}
	error(await app.inject(post), 429, "RATE_LIMITED");
	await cancel(third);
	await cancel(second);
	await submit();
	expect((await status(running)).status).toBe("running");
	expect((await status(second)).status).toBe("cancelled");
	for (const suffix of ["", "/events"]) {
		error(await app.inject({ url: third + suffix, headers }), 404, "JOB_NOT_FOUND");
	}
});

test("shutdown closes active and queued streams on cancellation without starting queued jobs", async () => {
	const runner = vi.fn<JobRunner>(async (_job, signal) => {
		await new Promise(resolve => signal.addEventListener("abort", resolve));
		throw new Error("aborted");
	});
	const { app, submit, events } = worker(runner);
	const a = await submit();
	const b = await submit();
	const streams = [events(a), events(b)];
	await new Promise(resolve => setImmediate(resolve));
	await app.close();
	const [active, queued] = await Promise.all(streams);
	expect(active?.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "jobCancelled"]);
	expect(queued?.map(e => e.type)).toEqual(["jobQueued", "jobCancelled"]);
	expect(runner).toHaveBeenCalledTimes(1);
});
