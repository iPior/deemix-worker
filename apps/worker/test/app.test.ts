import { randomUUID } from "node:crypto";
import { errorMessages, type ErrorCode } from "@deemix-worker/protocol";
import { expect, onTestFinished, test, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { InMemoryJobRepository } from "../src/jobs.js";

const token = randomUUID();
const headers = { authorization: `Bearer ${token}` };

function worker(jobs?: InMemoryJobRepository) {
	const logs: string[] = [];
	const app = buildApp({ token, jobs, logStream: { write: line => logs.push(line) } });
	onTestFinished(() => app.close());
	return { app, logs };
}

function checkError(response: { statusCode: number; json(): unknown }, status: number, code: ErrorCode) {
	expect(response.statusCode).toBe(status);
	expect(response.json()).toEqual({ code, message: errorMessages[code] });
}

test("health requires a valid bearer credential and accepts case-insensitive schemes", async () => {
	const { app } = worker();
	const url = "/health";
	for (const authorization of [headers.authorization, `bearer ${token}`]) {
		const response = await app.inject({ url, headers: { Authorization: authorization } });
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ status: "ok" });
	}
	for (const authorization of [
		"",
		"Bearer",
		token,
		`Basic ${token}`,
		`Bearer ${randomUUID()}`,
		`Bearer ${token} extra`,
		[headers.authorization, headers.authorization],
	]) {
		const response = await app.inject({ url, headers: { Authorization: authorization } });
		checkError(response, 401, "UNAUTHORIZED");
	}
	checkError(await app.inject({ url }), 401, "UNAUTHORIZED");
});

test("authenticates additional routes before body parsing and protects unknown paths", async () => {
	const { app } = worker();
	app.post("/test", () => ({ ok: true }));
	const response = await app.inject({
		method: "POST",
		url: "/test",
		headers: { "content-type": "application/json" },
		payload: "{",
	});
	checkError(response, 401, "UNAUTHORIZED");
	checkError(await app.inject("/v1/jobs"), 401, "UNAUTHORIZED");
	expect((await app.inject({ url: "/v1/jobs", headers })).statusCode).toBe(404);
});

test("applies the 16 KiB byte limit to parsed bodies and rejects oversized health requests", async () => {
	const { app } = worker();
	app.post("/test", () => ({ ok: true }));
	const options = {
		method: "POST",
		url: "/test",
		headers: { ...headers, "content-type": "text/plain" },
	} as const;
	const payload = "é".repeat(8192);
	expect((await app.inject({ ...options, payload })).statusCode).toBe(200);
	checkError(await app.inject({ ...options, payload: payload + "x" }), 413, "INVALID_REQUEST");
	const oversized = await app.inject({
		url: "/health",
		headers: { ...headers, "content-length": "16385" },
	});
	checkError(oversized, 413, "INVALID_REQUEST");
});

test("counts unauthorized and unknown requests per IP, ignores forwarding and resets after a minute", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => { vi.useRealTimers(); });
	const { app } = worker();
	const url = "/health";
	const remoteAddress = "fd00::2";
	for (let i = 0; i < 60; i++) {
		const response = await app.inject({
			url: i % 2 ? url : "/missing",
			remoteAddress,
			headers: { "x-forwarded-for": `192.0.2.${i}` },
		});
		checkError(response, 401, "UNAUTHORIZED");
	}
	checkError(await app.inject({ url, remoteAddress }), 429, "RATE_LIMITED");
	checkError(await app.inject({ url, remoteAddress, headers }), 429, "RATE_LIMITED");
	expect((await app.inject({ url, remoteAddress: "fd00::3", headers })).statusCode).toBe(200);
	vi.advanceTimersByTime(60_000);
	expect((await app.inject({ url, remoteAddress, headers })).statusCode).toBe(200);
});

test("keeps secrets, paths and exceptions out of logs and error responses", async () => {
	const { app, logs } = worker();
	const secret = randomUUID();
	app.post("/failure", () => {
		throw new Error(`/private/worker/${secret}`);
	});
	const privateHeaders = { ...headers, "request-id": secret, cookie: secret };
	const failure = await app.inject({
		method: "POST",
		url: `/failure?key=${secret}`,
		headers: privateHeaders,
		payload: { secret },
	});
	checkError(failure, 500, "INTERNAL_ERROR");
	const missing = await app.inject({ url: `/unknown/${secret}`, headers: privateHeaders });
	const malformed = await app.inject({ url: `/%xx/${secret}`, headers: privateHeaders });
	const unauthorized = await app.inject({ url: "/health", headers: { authorization: `Bearer ${secret}` } });
	const output = [...logs, failure.body, missing.body, malformed.body, unauthorized.body].join("");
	expect(logs.length).toBeGreaterThan(0);
	for (const value of [token, secret, "/private/worker", "stack", process.cwd()]) {
		expect(output.includes(value)).toBe(false);
	}
});

test("uses the injected job repository or an independent store per app", () => {
	const jobs = new InMemoryJobRepository();
	expect(worker(jobs).app.getDecorator("jobs")).toBe(jobs);
	const first = worker().app.getDecorator("jobs");
	expect(first).toBeInstanceOf(InMemoryJobRepository);
	expect(worker().app.getDecorator("jobs")).not.toBe(first);
});

test("protects routes registered in child plugins", async () => {
	const { app } = worker();
	app.register(async child => {
		child.get("/child", () => ({ ok: true }));
	});
	checkError(await app.inject("/child"), 401, "UNAUTHORIZED");
});

test("includes malformed URLs in the quota without echoing the request", async () => {
	const { app } = worker();
	checkError(await app.inject("/%xx"), 401, "UNAUTHORIZED");
	for (let i = 1; i < 60; i++) {
		checkError(await app.inject({ url: "/%xx", headers }), 400, "INVALID_REQUEST");
	}
	checkError(await app.inject("/health"), 429, "RATE_LIMITED");
});
