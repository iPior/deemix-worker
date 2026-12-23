import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:tls";
import { gzipSync } from "node:zlib";
import { Deezer } from "deezer-sdk";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { MiB, publicAddress, TrialTransport } from "../src/trial-transport.js";

const received: string[] = [];
let respond: (response: ServerResponse) => void;
const server = createServer((req, res) => {
	received.push([req.url, req.headers["accept-encoding"], req.headers.cookie, req.headers.authorization].join("|"));
	respond(res);
});
let ca: Buffer;
let port: number;
beforeAll(async () => {
	const dir = mkdtempSync(join(tmpdir(), "trial-"));
	try {
		execFileSync("openssl", [
			"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=fixture.invalid",
			"-addext", "subjectAltName=DNS:api.deezer.com,DNS:www.deezer.com,DNS:fixture.invalid",
			"-keyout", "key", "-out", "cert",
		], { cwd: dir, stdio: "ignore" });
		ca = readFileSync(join(dir, "cert"));
		server.setSecureContext({ key: readFileSync(join(dir, "key")), cert: ca });
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (address && typeof address !== "string") port = address.port;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
beforeEach(() => {
	received.length = 0;
	respond = res => res.end("{}");
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
});
const denied = () => { throw new Error("Denied"); };
const api = new URL("https://api.deezer.com/start");
class Fixture extends TrialTransport {
	override readonly cdns = new Set(["fixture.invalid"]);
	override readonly inactivity = 500;
	trusted = true;
	peer = "127.0.0.1";
	results = [["8.8.8.8"]];
	ledger: string[] = [];
	constructor() { super(denied, denied); }
	override async answers(hostname: string) {
		this.ledger.push(hostname);
		return (this.results.length > 1 ? this.results.shift()! : this.results[0]!)
			.map(address => ({ address, family: address.includes(":") ? 6 : 4 }));
	}
	override async resolve(hostname: string) {
		this.ledger.push(await super.resolve(hostname));
		return this.peer;
	}
	override dial(host: string, servername: string) {
		this.ledger.push(host);
		return connect({ host: "127.0.0.1", servername, port, ca: this.trusted ? ca : undefined, rejectUnauthorized: true });
	}
}
test("accepts only global addresses, checks every answer and pins again on redirect", async () => {
	expect(publicAddress("2606:4700:4700::1111")).toBe(true);
	for (const address of ["0.0.0.0", "10.0.0.1", "127.0.0.1", "100.64.1.2", "169.254.169.254", "192.0.2.3",
		"172.16.0.1", "192.168.0.1", "198.19.1.1", "224.1.1.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1",
		"::ffff:7f00:1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2001:db8::1", "2001::1", "2002::1", "3fff::1", "ff00::1"]) {
		const client = new Fixture();
		client.results = [["8.8.8.8", address]];
		await expect(client.json("api", api)).rejects.toThrow("Denied");
		expect(client.ledger).toEqual(["api.deezer.com"]);
	}
	const client = new Fixture();
	client.results.push(["127.0.0.1"]);
	respond = res => res.writeHead(302, { location: "/next" }).end();
	await expect(client.json("api", api)).rejects.toThrow("Denied");
	expect(received).toEqual(["/start|identity||"]);
	expect(client.ledger).toEqual(["api.deezer.com", "8.8.8.8", "127.0.0.1", "api.deezer.com"]);
});
test("verifies trust, hostname and peer before sending HTTP and omits dynamic credentials", async () => {
	const client = new Fixture();
	client.trusted = false;
	await expect(client.json("api", api)).rejects.toThrow();
	client.trusted = true;
	await expect(client.json("media", new URL("https://media.deezer.com"))).rejects.toThrow();
	client.peer = "127.0.0.2";
	await expect(client.json("api", api)).rejects.toThrow();
	expect(received).toHaveLength(0);
	client.peer = "127.0.0.1";
	await client.json("gateway", new URL("https://www.deezer.com/login"), {}, "arl=fixture");
	for await (const chunk of client.stream("https://fixture.invalid/file")) expect(chunk.length).toBeGreaterThan(0);
	expect(received).toEqual(["/login|identity|arl=fixture|", "/file|identity||"]);
});
test("denies wrong purpose, credentials, IP literals, artwork and unapproved CDNs before DNS", async () => {
	const client = new Fixture();
	for (const value of ["http://fixture.invalid", "https://x@fixture.invalid", "https://fixture.invalid:444",
		"https://127.0.0.1", "https://fixture.invalid.evil", "https://e-cdns-images.dzcdn.net"]) {
		expect(() => client.destination(value)).toThrow();
	}
	expect(() => new TrialTransport(denied, denied).destination("https://fixture.invalid")).toThrow();
	await expect(client.json("gateway", api)).rejects.toThrow();
	expect(client.ledger).toEqual([]);
});
test("bounds redirects, including error bytes, and refuses cross-origin and credential replay", async () => {
	const client = new Fixture();
	respond = res => received.length <= 2 ? res.writeHead(302, { location: "/next" }).end("redirect") : res.end("{}");
	await expect(client.json("api", api)).resolves.toEqual({});
	expect(received).toHaveLength(3);
	respond = res => res.writeHead(302, { location: "/next" }).end();
	await expect(client.json("api", api)).rejects.toThrow();
	expect(received).toHaveLength(6);
	await expect(client.json("gateway", new URL("https://www.deezer.com/login"), {}, "arl=fixture")).rejects.toThrow();
	respond = res => res.writeHead(302, { location: "https://www.deezer.com/" }).end();
	await expect(client.json("api", api)).rejects.toThrow();
	expect(received).toHaveLength(8);
});
test("rejects compressed, oversized, malformed, stalled and deeply nested responses before use", async () => {
	const client = new Fixture();
	respond = res => res.end("{}".padEnd(2 * MiB));
	await expect(client.json("api", api)).resolves.toEqual({});
	for (const fn of [
		(res: ServerResponse) => res.writeHead(200, { "content-encoding": "gzip" }).end("{}"),
		(res: ServerResponse) => res.writeHead(200, { "content-length": "30" }).end("{}"),
		(res: ServerResponse) => res.writeHead(500).end(Buffer.alloc(2 * MiB + 1)),
		(res: ServerResponse) => res.end("[".repeat(17) + "]".repeat(17)),
		(res: ServerResponse) => res.end(JSON.stringify(Array(513).fill(1))),
		(res: ServerResponse) => { res.write("{}"); res.end(Buffer.alloc(2 * MiB)); },
		(res: ServerResponse) => res.write("{"),
	]) {
		respond = fn;
		await expect(client.json("api", api)).rejects.toThrow("Denied");
	}
});
test("shares attempts and response bytes across concurrent operations and charges failed responses", async () => {
	const client = new Fixture();
	client["remaining"] = 6;
	respond = res => res.writeHead(503).end("err");
	await expect(client.json("api", api)).rejects.toThrow("Provider unavailable");
	respond = res => res.end("{}");
	const results = await Promise.allSettled([client.json("api", api), client.json("api", api)]);
	expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
	const bounded = new Fixture();
	for (let n = 0; n < 64; n++) await bounded.json("api", api);
	await expect(bounded.json("api", api)).rejects.toThrow("Denied");
	expect(received).toHaveLength(67);
});
test("limits per-operation and job retries, never repeating login or accepting gateway fallback", async () => {
	const transport = new Fixture();
	const dz = new Deezer(undefined, transport);
	dz.gw.api_token = "mock";
	const call = vi.spyOn(transport, "json").mockImplementation(async (_kind, url) =>
		url.searchParams.get("method") === "deezer.getUserData" ?
			{ error: [], results: { checkForm: "valid", USER: { USER_ID: 1 } } } : { error: { GATEWAY_ERROR: "invalid api token" } });
	await expect(dz.gw.api_call("track")).rejects.toThrow("Denied");
	expect(call).toHaveBeenCalledTimes(3);
	call.mockResolvedValue({ error: { GATEWAY_ERROR: "invalid api token" } });
	await expect(dz.loginViaArl("synthetic")).rejects.toThrow("Denied");
	expect(call).toHaveBeenCalledTimes(4);
	call.mockResolvedValue({ error: ["bad"], payload: { FALLBACK: { SNG_ID: 1 } } });
	await expect(dz.gw.api_call("track")).rejects.toThrow("Denied");
	expect(call).toHaveBeenCalledTimes(5);
	transport.retry(false);
	transport.retry(false);
	expect(() => transport.retry(false)).toThrow();
});

test("caps media before forwarding a byte beyond the limit, even without a declared length", async () => {
	const client = new Fixture();
	// Reuse a single buffer to exercise real limits without large allocations.
	const block = Buffer.alloc(MiB);
	const response = async function* () {
		for (let i = 0; i < 128; i++) yield block;
		yield Buffer.from([1]);
	};
	const input = Object.assign(response(), { headers: {}, statusCode: 200, complete: true });
	Object.assign(client, { open: async () => input });
	let bytes = 0;
	async function read() {
		for await (const chunk of client.stream("https://fixture.invalid/stream")) bytes += chunk.length;
	}
	await expect(read()).rejects.toThrow("Denied");
	expect(bytes).toBe(128 * MiB);
});

test.each(["metadata", "media", "redirect", "error", "split", "whitespace"])(
	"rejects a short Content-Length on %s before accepting the response", async mode => {
		const client = new Fixture();
		respond = res => {
			if (received.length > 1) return res.end("{}");
			const status = mode === "redirect" ? 302 : mode === "error" ? 503 : 200;
			res.writeHead(status, { location: "/next", "content-length": "2" });
			if (mode === "split") {
				res.write("{}");
				setTimeout(() => res.end("more"), 20);
			} else res.end(mode === "whitespace" ? "{}\r\n" : "{}more");
		};
		async function consume() {
			if (mode !== "media") return client.json("api", api);
			let size = 0;
			for await (const chunk of client.stream("https://fixture.invalid/media")) size += chunk.length;
			return size;
		}
		await expect(consume()).rejects.toThrow("Denied");
		expect(received).toHaveLength(1);
	}
);

test.each([
	[0, "valid"], ["0", "valid"], [null, "valid"], [undefined, "valid"], [2, "valid"], [-1, "valid"],
	[1.5, "valid"], ["1", "valid"], [1, ""], [1, "   "], [1, null], [1, 1], [1, "a\nb"], [1, "valid"],
])("checks refresh identity and token before replay %#", async (id, token) => {
	const transport = new Fixture();
	const session = new Deezer(denied, transport);
	const calls: string[] = [];
	transport.json = async (_, url) => {
		const method = url.searchParams.get("method")!;
		calls.push(method);
		if (method === "deezer.getUserData") return {
			error: [], results: { checkForm: calls.length === 1 ? "first" : token, USER: {
				USER_ID: calls.length === 1 ? 1 : id, OPTIONS: { license_token: "license" },
				MULTI_ACCOUNT: { ENABLED: false }, SETTING: { global: {} },
			} },
		};
		if (calls.length === 2) return { error: { VALID_TOKEN_REQUIRED: "Invalid CSRF token" } };
		expect(url.searchParams.get("api_token")).toBe("valid");
		return { error: [], results: {} };
	};
	expect(await session.loginViaArl("synthetic")).toBe(true);
	const result = session.gw.api_call("track");
	if (id === 1 && token === "valid") await expect(result).resolves.toEqual({});
	else {
		await expect(result).rejects.toThrow();
		expect(calls).toEqual(["deezer.getUserData", "track", "deezer.getUserData"]);
	}
});

test.each([
	"gzip", "GZip, Chunked", "deflate, chunked", "unknown", "chunked, chunked",
	"chunked; x=y", "identity", "chunked, gzip", "", "chunked,", ["gzip", "chunked"], ["chunked", "chunked"],
].map(encoding => ({ encoding })))("rejects ambiguous or unsupported transfer coding %# before forwarding any media", async ({ encoding }) => {
	respond = res => res.setHeader("Transfer-Encoding", encoding).end("{}");
	let bytes = 0;
	async function read() {
		for await (const part of new Fixture().stream("https://fixture.invalid/song")) bytes += part.length;
	}
	await expect(read()).rejects.toThrow("Denied");
	expect(bytes).toBe(0);
	expect(received).toHaveLength(1);
});

test.each([200, 302, 503])("rejects transfer coding on status %i before reading the payload or redirecting", async status => {
	respond = res => {
		if (received.length > 1) return res.end("{}");
		res.writeHead(status, { "transfer-encoding": "gzip, chunked", location: "/next" })
			.end(status === 200 ? "{}" : gzipSync("{}"));
	};
	const client = new Fixture();
	await expect(client.json("api", api)).rejects.toThrow("Denied");
	expect(client["remaining"]).toBe(512 * MiB);
	expect(received).toHaveLength(1);
});

test.each(["chunked", "ChUnKeD", undefined])("accepts a single plain transfer coding or EOF %#", async encoding => {
	respond = res => {
		res.useChunkedEncodingByDefault = false;
		if (encoding) res.setHeader("Transfer-Encoding", encoding);
		res.write("{");
		res.end("}");
	};
	await expect(new Fixture().json("api", api)).resolves.toEqual({});
});

test("rejects gzip transfer coding without passing compressed bytes to the writer", async () => {
	respond = res => res.writeHead(200, { "transfer-encoding": "gzip, chunked" }).end(gzipSync("{}"));
	const stream = new Fixture().stream("https://fixture.invalid/song");
	await expect(stream.next()).rejects.toThrow("Denied");
});

test.each([
	"Transfer-Encoding: \tchunked",
	"Transfer-Encoding: gzip ,\tchunked",
	"Transfer-Encoding:\r\nTransfer-Encoding: chunked",
	"Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked",
	"Transfer-Encoding: chunked\r\nContent-Length: 2",
	"x: y\r\n".repeat(2001) + "Transfer-Encoding: gzip, chunked",
	"x: y\r\n".repeat(2001) + "Content-Encoding: gzip\r\nTransfer-Encoding: chunked",
].map((headers, i) => ({ headers, allowed: i === 0 })))("checks raw coding headers before parsing JSON %#", async ({ headers, allowed }) => {
	respond = res => res.socket!.end("HTTP/1.1 200 OK\r\n" + headers + "\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n");
	const result = new Fixture().json("api", api);
	if (allowed) await expect(result).resolves.toEqual({});
	else await expect(result).rejects.toThrow("Denied");
});
