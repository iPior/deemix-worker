import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "../src/cli.js";

const token = randomUUID();
const jobId = randomUUID();
const fileId = randomUUID();
const url = "https://deezer.com/playlist/42";
const server = "http://127.0.0.1:6595";
const createdAt = new Date().toISOString();
const job = { jobId, url, bitrate: "flac", createdAt };
const summary = { successfulTracks: 1, failedTracks: 0 };
const success = { ...job, status: "completed", summary };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const file = { fileId, relativePath: "a.bin", size: 4, sha256: digest("abcd"), status: "ready" };
const ack = { jobId, fileId, status: "acknowledged" };

function bytes(data: string, status = 200, range?: string) {
	const headers = new Headers({ "content-type": "application/octet-stream", "content-length": String(data.length) });
	if (range) headers.set("content-range", range);
	return new Response(data, { status, headers });
}

function event(id: number, type: string, data = {}, extra = {}) {
	const json = JSON.stringify({ id, version: 1, timestamp: createdAt, jobId, type, data, ...extra });
	return `id: ${id}\r\ndata: ${json}\r\n\r\n`;
}

function stream(text: string) {
	const body = new ReadableStream({
		start(controller) {
			for (const byte of Buffer.from(text)) controller.enqueue(Uint8Array.of(byte));
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

let output: string;
let final: string;
let part: string;
let args: string[];
let log: string;
let calls: Request[];
let acknowledged: boolean;
let respond: (request: Request) => Response | undefined;

function handle(input: string, init: RequestInit) {
	const request = new Request(input, init);
	calls.push(request);
	const override = respond(request);
	if (override) return override;
	const path = new URL(request.url).pathname;
	if (path === "/v1/jobs") return Response.json({ ...job, status: "queued" }, { status: 202 });
	if (path.endsWith("/files")) {
		return Response.json({ jobId, files: [acknowledged ? { ...file, status: "acknowledged" } : file] });
	}
	if (path.endsWith("/ack")) {
		acknowledged = true;
		return Response.json(ack);
	}
	if (path.endsWith(fileId)) return bytes("abcd");
	if (request.method === "DELETE") return new Response(null, { status: 204 });
	return Response.json(success);
}

beforeEach(() => {
	output = mkdtempSync(join(tmpdir(), "cli-"));
	final = join(output, file.relativePath);
	part = join(output, `.deemix-worker-${jobId}-${fileId}.part`);
	args = ["--server", server, "--output", output];
	log = "";
	calls = [];
	acknowledged = false;
	respond = () => undefined;
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => handle(input, init));
	for (const destination of [process.stdout, process.stderr]) {
		vi.spyOn(destination, "write").mockImplementation(chunk => { log += chunk; return true; });
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	rmSync(output, { recursive: true, force: true });
});

const run = (argv = ["resume", jobId, ...args], value: string = token) => main(argv, value, new AbortController().signal);
const callsTo = (suffix: string) => calls.filter(call => call.url.endsWith(suffix));
const deletes = () => calls.filter(call => call.method === "DELETE");

test("submits only the playlist and bitrate, reconnects fragmented SSE and handles replay and gaps", async () => {
	const ready = event(3, "fileReady", file);
	respond = request => {
		if (!request.url.endsWith("/events")) return;
		if (!request.headers.has("last-event-id")) {
			return stream(": hello\r\n\r\n" + event(1, "jobQueued") + event(2, "jobStarted") + ready + "id: 4\r");
		}
		return stream(ready + event(5, "trackProgress", { percent: 90 }) + event(6, "jobFinished", summary));
	};
	expect(await run(["download", url, ...args])).toBe(0);
	expect(await calls[0]!.json()).toEqual({ url, bitrate: "flac" });
	expect(calls.every(call => call.headers.get("authorization") === `Bearer ${token}` && call.redirect === "manual")).toBe(true);
	expect(callsTo("/events")[1]?.headers.get("last-event-id")).toBe("3");
	expect(callsTo("/ack")).toHaveLength(1);
	expect(calls.indexOf(callsTo("/ack")[0]!)).toBeLessThan(calls.indexOf(callsTo("/events")[1]!));
	expect(deletes()).toHaveLength(1);
	expect(log).toContain(jobId);
	expect(log).toContain("90%");
	expect(log).not.toContain("\r");
	expect(log).not.toContain("\x1b");
});

test.each(["https://user:pass@server", "http://127.evil.test", "http://localhost.evil", "http://example.org", "https://host?q", "file:///tmp"])(
	"refuses unsafe server %s before submission", async address => {
		expect(await run(["download", url, "--server", address, "--output", output])).toBe(1);
		expect(calls).toHaveLength(0);
	}
);

test("rejects bad tokens, playlist, bitrate, job IDs, argument counts and output before submission", async () => {
	const command = ["download", url, ...args];
	for (const argv of [
		["download", "https://example.org", ...args], [...command, "--bitrate", "bad"],
		["resume", "../etc", ...args], [...command, "extra"], ["download", url],
	]) expect(await run(argv)).toBe(1);
	expect(await run(command, "bad token")).toBe(1);
	expect(await run(command, "")).toBe(1);
	symlinkSync(output, final);
	expect(await run(["download", url, "--server", server, "--output", join(final, "sub")])).toBe(1);
	expect(calls).toHaveLength(0);
});

test.each([302, 500, 202])("never retries or echoes an invalid create response (%i)", async status => {
	respond = () => new Response(token + "\x1b[2J", { status, headers: { location: "https://other" } });
	expect(await run(["download", url, ...args])).toBe(1);
	expect(calls).toHaveLength(1);
	expect(log).not.toContain(token);
	expect(log).not.toContain("\x1b");
});

test.each([{ version: 2 }, { jobId: randomUUID() }, { id: 2 }])("rejects invalid SSE envelopes %j", async extra => {
	respond = request => request.url.endsWith("/events") ? stream(event(1, "fileReady", file, extra)) : undefined;
	expect(await run(["download", url, ...args])).toBe(1);
	expect(callsTo("/ack")).toHaveLength(0);
	expect(deletes()).toHaveLength(0);
});

test.each(["manifest", "ack", "snapshot"])("refuses cross-job %s replies", async endpoint => {
	const other = randomUUID();
	respond = request => {
		if (endpoint === "manifest" && request.url.endsWith("/files")) return Response.json({ jobId: other, files: [file] });
		if (endpoint === "ack" && request.url.endsWith("/ack")) return Response.json({ ...ack, jobId: other });
		if (endpoint === "snapshot" && request.url.endsWith(jobId)) return Response.json({ ...success, jobId: other });
	};
	expect(await run()).toBe(1);
	expect(deletes()).toHaveLength(0);
});

test.each([200, 206])("resumes an interrupted file with a %i response", async status => {
	writeFileSync(part, "ab");
	respond = request => {
		if (request.url.endsWith(fileId) && status === 206) return bytes("cd", 206, "bytes 2-3/4");
	};
	expect(await run()).toBe(0);
	expect(callsTo(fileId)[0]?.headers.get("range")).toBe("bytes=2-");
	expect(readFileSync(final, "utf8")).toBe("abcd");
	expect(existsSync(part)).toBe(false);
	expect(acknowledged).toBe(true);
});

test.each(["bytes 0-1/4", "bytes 2-3/5", "bytes 2-2/4", "invalid"])("checks resume range %s before writing", async range => {
	writeFileSync(part, "ab");
	respond = request => request.url.endsWith(fileId) ? bytes("cd", 206, range) : undefined;
	expect(await run()).toBe(1);
	expect(readFileSync(part, "utf8")).toBe("ab");
	expect(acknowledged).toBe(false);
});

test.each(["ab", "abcdef", "acbd"])("never publishes or acknowledges invalid content %s", async data => {
	respond = request => request.url.endsWith(fileId) ? bytes(data) : undefined;
	expect(await run()).toBe(1);
	expect(existsSync(final)).toBe(false);
	expect(acknowledged).toBe(false);
	expect(deletes()).toHaveLength(0);
});

test("verifies an empty file and treats percent escapes as literal", async () => {
	const empty = { ...file, size: 0, sha256: digest(""), relativePath: "%2e%2e/empty.bin" };
	respond = request => {
		if (request.url.endsWith("/files")) return Response.json({ jobId, files: [empty] });
		if (request.url.endsWith(fileId)) return bytes("");
	};
	expect(await run()).toBe(0);
	expect(readFileSync(join(output, empty.relativePath))).toHaveLength(0);
	expect(acknowledged).toBe(true);
});

test.each(["../escape", "x/../escape", "/absolute", "dir\\file", "a\n.bin", "C:/escape"])("rejects unsafe path %j", async relativePath => {
	respond = request => request.url.endsWith("/files") ? Response.json({ jobId, files: [{ ...file, relativePath }] }) : undefined;
	expect(await run()).toBe(1);
	expect(callsTo(fileId)).toHaveLength(0);
	expect(acknowledged).toBe(false);
});

test.each(["parent", "final", "partial", "hardlink", "directory", "collision", "late collision"])(
	"preserves data and refuses an unsafe output or disk conflict (%s)", async scenario => {
		const existing = join(output, "existing");
		writeFileSync(existing, "ab");
		switch (scenario) {
			case "parent":
				symlinkSync(output, join(output, "parent"));
				respond = request => request.url.endsWith("/files") ? Response.json({
					jobId, files: [{ ...file, relativePath: "parent/a.bin" }],
				}) : undefined;
				break;
			case "final": symlinkSync(existing, final); break;
			case "partial": symlinkSync(existing, part); break;
			case "hardlink": linkSync(existing, part); break;
			case "directory": mkdirSync(part); break;
			case "collision": writeFileSync(final, "keep"); break;
			case "late collision":
				respond = request => {
					if (request.url.endsWith(fileId)) writeFileSync(final, "keep");
					return undefined;
				};
		}
		expect(await run()).toBe(1);
		expect(readFileSync(existing, "utf8")).toBe("ab");
		if (scenario.endsWith("collision")) expect(readFileSync(final, "utf8")).toBe("keep");
		expect(acknowledged).toBe(false);
		expect(deletes()).toHaveLength(0);
	}
);

test("recovers a published file, retries lost acknowledgement and waits for reader release", async () => {
	writeFileSync(final, "abcd");
	respond = request => {
		if (request.url.endsWith("/ack") && callsTo("/ack").length === 1) throw new TypeError("socket closed");
		if (request.method === "DELETE" && deletes().length === 1) return new Response(null, { status: 409 });
	};
	expect(await run()).toBe(0);
	expect(callsTo(fileId)).toHaveLength(0);
	expect(callsTo("/ack")).toHaveLength(2);
	expect(deletes()).toHaveLength(2);
});

test("resume verifies acknowledged files and reports missing local data", async () => {
	acknowledged = true;
	expect(await run()).toBe(1);
	expect(deletes()).toHaveLength(0);
	expect(log).toMatch(/missing/i);
	writeFileSync(final, "abcd");
	expect(await run()).toBe(0);
	expect(callsTo(fileId)).toHaveLength(0);
	expect(deletes()).toHaveLength(1);
});

test.each([
	[{ ...success, summary: { ...summary, failedTracks: 1 } }, 2, "partial"],
	[{ ...job, status: "cancelled" }, 3, "cancelled"],
	[{ ...job, status: "failed", error: { code: "INTERNAL_ERROR", message: "Internal worker error." } }, 1, "failed"],
] as const)("keeps ready files on %j without cleanup", async (snapshot, code, message) => {
	respond = request => request.url.endsWith(jobId) ? Response.json(snapshot) : undefined;
	expect(await run()).toBe(code);
	expect(log.toLowerCase()).toContain(message);
	expect(readFileSync(final, "utf8")).toBe("abcd");
	expect(deletes()).toHaveLength(0);
});

test("only explicit cancel requests worker cancellation and accepts a scoped reply", async () => {
	respond = () => Response.json({ ...job, status: "cancelled" });
	expect(await run(["cancel", jobId, "--server", "http://worker", "--allow-insecure-http"])).toBe(0);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.method).toBe("POST");
	expect(calls[0]?.url).toBe(`http://worker/v1/jobs/${jobId}/cancel`);
});

test("resumes from the downloaded prefix after a network failure mid-body", async () => {
	respond = request => {
		if (!request.url.endsWith(fileId)) return;
		if (callsTo(fileId).length > 1) return bytes("cd", 206, "bytes 2-3/4");
		const body = new ReadableStream({
			start(controller) { controller.enqueue(Buffer.from("ab")); },
			pull(controller) { controller.error(new TypeError("socket closed")); },
		});
		return new Response(body, { headers: bytes("abcd").headers });
	};
	expect(await run()).toBe(0);
	expect(callsTo(fileId)[1]?.headers.get("range")).toBe("bytes=2-");
	expect(readFileSync(final, "utf8")).toBe("abcd");
});

test("refuses to append when a partial gets hard-linked during the request", async () => {
	const other = join(output, "other");
	writeFileSync(part, "ab");
	respond = request => {
		if (!request.url.endsWith(fileId)) return;
		linkSync(part, other);
		return bytes("cd", 206, "bytes 2-3/4");
	};
	expect(await run()).toBe(1);
	expect(readFileSync(other, "utf8")).toBe("ab");
	expect(acknowledged).toBe(false);
});

test("rechecks the local file before retrying a lost acknowledgement", async () => {
	respond = request => {
		if (request.url.endsWith("/ack") && callsTo("/ack").length === 1) {
			rmSync(final);
			throw new TypeError("socket closed");
		}
		return undefined;
	};
	expect(await run()).toBe(1);
	expect(callsTo("/ack")).toHaveLength(1);
	expect(deletes()).toHaveLength(0);
});

test("checks available verified files again before retrying cleanup", async () => {
	respond = request => {
		if (request.method === "DELETE" && deletes().length === 1) {
			rmSync(final);
			return new Response(null, { status: 409 });
		}
	};
	expect(await run()).toBe(1);
	expect(deletes()).toHaveLength(1);
	expect(log).toMatch(/missing/i);
});

test("fails safely if an interrupted download's parent becomes a symlink", async () => {
	const sub = join(output, "nested");
	const other = join(output, "other");
	mkdirSync(sub);
	mkdirSync(other);
	respond = request => {
		if (request.url.endsWith("/files")) return Response.json({ jobId, files: [{ ...file, relativePath: "nested/file" }] });
		if (request.url.endsWith(fileId)) {
			rmSync(sub, { recursive: true });
			symlinkSync(other, sub);
			return bytes("abcd");
		}
	};
	expect(await run()).toBe(1);
	expect(existsSync(join(other, "file"))).toBe(false);
	expect(acknowledged).toBe(false);
});

test("retries rate limits, then reports persistent cleanup failure separately", async () => {
	respond = request => {
		if (request.url.endsWith(fileId) && callsTo(fileId).length === 1) return new Response(null, { status: 429 });
		if (request.method === "DELETE") return new Response(null, { status: 409 });
	};
	expect(await run()).toBe(1);
	expect(callsTo(fileId)).toHaveLength(2);
	expect(deletes()).toHaveLength(4);
	expect(log.toLowerCase()).toContain("cleanup failed");
	expect(readFileSync(final, "utf8")).toBe("abcd");
});

test("does not trust a successful SSE event over a partial job snapshot", async () => {
	respond = request => {
		if (request.url.endsWith("/events")) return stream(event(1, "jobFinished", summary));
		if (request.url.endsWith(jobId)) return Response.json({ ...success, summary: { ...summary, failedTracks: 1 } });
	};
	expect(await run(["download", url, ...args])).toBe(1);
	expect(deletes()).toHaveLength(0);
});

test("does not trust a gap file event whose metadata differs from the manifest", async () => {
	respond = request => request.url.endsWith("/events")
		? stream(event(2, "fileReady", { ...file, size: 8 }) + event(3, "jobFinished", summary))
		: undefined;
	expect(await run(["download", url, ...args])).toBe(1);
	expect(callsTo("/ack")).toHaveLength(0);
	expect(deletes()).toHaveLength(0);
});

test("refuses cleanup when the terminal manifest contradicts a prior acknowledgement", async () => {
	respond = request => {
		if (request.url.endsWith("/events")) return stream(event(1, "fileReady", file) + event(2, "jobFinished", summary));
		if (request.url.endsWith("/files")) return Response.json({ jobId, files: [file] });
	};
	expect(await run(["download", url, ...args])).toBe(1);
	expect(callsTo("/ack")).toHaveLength(1);
	expect(deletes()).toHaveLength(0);
});

test("leaves the worker copy intact if syncing the partial file fails", async () => {
	const { open } = await import("node:fs/promises");
	const handle = await open(join(output, "probe"), "wx");
	const prototype = Object.getPrototypeOf(handle);
	await handle.close();
	const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOSPC" }));
	expect(await run()).toBe(1);
	expect(sync).toHaveBeenCalledOnce();
	expect(existsSync(final)).toBe(false);
	expect(acknowledged).toBe(false);
	expect(deletes()).toHaveLength(0);
});

test("detaches locally on interrupt without cancelling or acknowledging files", async () => {
	const controller = new AbortController();
	respond = request => {
		if (request.url.endsWith(fileId)) controller.abort();
		return undefined;
	};
	expect(await main(["resume", jobId, ...args], token, controller.signal)).toBe(130);
	expect(callsTo("/cancel")).toHaveLength(0);
	expect(callsTo("/ack")).toHaveLength(0);
	expect(deletes()).toHaveLength(0);
	expect(log).toContain(jobId);
});

test.each(["download", "resume", "cancel"])("rejects a bearer used as a job ID on %s", async command => {
	const argv = command === "download" ? [command, url, ...args]
		: command === "resume" ? [command, jobId, ...args] : [command, jobId, "--server", server];
	const result = await run(argv, jobId);
	expect(log.includes(jobId)).toBe(false);
	expect(calls.some(request => request.url.includes(jobId))).toBe(false);
	expect(calls).toHaveLength(command === "download" ? 1 : 0);
	expect(result).toBe(1);
});

test.each(["event", "manifest"])("rejects a bearer used as a file ID in the %s", async source => {
	respond = request => request.url.endsWith("/events")
		? stream(event(1, "fileReady", file) + event(2, "jobFinished", summary)) : undefined;
	const argv = source === "event" ? ["download", url, ...args] : ["resume", jobId, ...args];
	const result = await run(argv, fileId);
	expect(log.includes(fileId)).toBe(false);
	expect(log.includes(jobId)).toBe(true);
	expect(calls.some(request => request.url.includes(fileId))).toBe(false);
	expect(existsSync(part) || existsSync(final)).toBe(false);
	expect(result).toBe(1);
});

test("checks the entire manifest for reflected credentials before writing any files", async () => {
	const relativePath = `album/${token}.bin`;
	respond = request => request.url.endsWith("/files")
		? Response.json({ jobId, files: [file, { ...file, fileId: randomUUID(), relativePath }] }) : undefined;
	expect(await run()).toBe(1);
	expect(log.includes(token)).toBe(false);
	expect(existsSync(join(output, "album")) || existsSync(final)).toBe(false);
	expect(acknowledged).toBe(false);
});

test.each([73.5, 1.2e-7])("keeps numeric credentials out of progress output at %s percent", async percent => {
	respond = request => request.url.endsWith("/events")
		? stream(event(1, "trackProgress", { percent }) + event(2, "jobFinished", summary)) : undefined;
	expect(await run(["download", url, ...args], String(percent))).toBe(0);
	expect(log.includes(String(percent))).toBe(false);
	expect(log.includes(jobId) && log.includes(fileId)).toBe(true);
});

test("keeps matching HTTP status values out of error output", async () => {
	respond = () => new Response(null, { status: 401 });
	expect(await run(["download", url, ...args], "401")).toBe(1);
	expect(log.includes("401")).toBe(false);
});

test.each(["download", "resume", "cancel"])("rejects an embedded bearer in the job ID on %s", async command => {
	const secret = jobId.slice(9);
	const argv = command === "download" ? [command, url, ...args]
		: command === "resume" ? [command, jobId, ...args] : [command, jobId, "--server", server];
	const result = await run(argv, secret);
	expect(log.includes(secret)).toBe(false);
	expect(calls.some(request => request.url.includes(secret))).toBe(false);
	expect(calls).toHaveLength(command === "download" ? 1 : 0);
	expect(result).toBe(1);
});

test.each(["event", "manifest"])("rejects an embedded bearer in the file ID from the %s", async source => {
	const secret = source === "event" ? fileId.slice(9) : fileId.slice(-12);
	respond = request => request.url.endsWith("/events")
		? stream(event(1, "fileReady", file) + event(2, "jobFinished", summary)) : undefined;
	const result = await run(source === "event" ? ["download", url, ...args] : ["resume", jobId, ...args], secret);
	expect(log.includes(secret)).toBe(false);
	expect(log.includes(jobId)).toBe(true);
	expect(calls.some(request => request.url.includes(secret))).toBe(false);
	expect(existsSync(part) || existsSync(final)).toBe(false);
	expect(result).toBe(1);
});

test.each(["middle", "slash"])("rejects an embedded bearer in a complete relative path (%s)", async position => {
	const secret = position === "slash" ? token + "/" + randomUUID() : token;
	const relativePath = `album/Track-${secret}-suffix.bin`;
	respond = request => request.url.endsWith("/files")
		? Response.json({ jobId, files: [{ ...file, relativePath }] }) : undefined;
	const result = await run(undefined, secret);
	expect(existsSync(join(output, "album"))).toBe(false);
	expect(acknowledged).toBe(false);
	expect(result).toBe(1);
});

test("blocks an embedded bearer spanning multiple request path segments", async () => {
	const secret = jobId.slice(-12) + "/files/" + fileId.slice(0, 8);
	const result = await run(undefined, secret);
	expect(calls.some(request => request.url.includes(secret))).toBe(false);
	expect(acknowledged).toBe(false);
	expect(result).toBe(1);
});

test("blocks an embedded bearer spanning identifiers in the partial filename", async () => {
	const secret = jobId.slice(-12) + "-" + fileId.slice(0, 8);
	const result = await run(undefined, secret);
	expect(callsTo(fileId)).toHaveLength(0);
	expect(existsSync(part) || existsSync(final)).toBe(false);
	expect(result).toBe(1);
});

test("redacts an embedded bearer in fractional progress without hiding recovery IDs", async () => {
	const percent = 0.123456789;
	const secret = String(percent).slice(2);
	respond = request => request.url.endsWith("/events")
		? stream(event(1, "trackProgress", { percent }) + event(2, "jobFinished", summary)) : undefined;
	expect(await run(["download", url, ...args], secret)).toBe(0);
	expect(log.includes(secret)).toBe(false);
	expect(log.includes(jobId) && log.includes(fileId)).toBe(true);
});

test("redacts an embedded bearer in HTTP diagnostics", async () => {
	respond = () => new Response(null, { status: 401 });
	const secret = String(401).slice(0, 2);
	expect(await run(["download", url, ...args], secret)).toBe(1);
	expect(log.includes(secret)).toBe(false);
});
