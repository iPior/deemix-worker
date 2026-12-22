import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Deezer, errors } from "../index.js";

// Keep got's URL parsing, redirects, cookies, payloads and TLS options. Route
// every socket to this test's loopback fixture, including unexpected targets.
const fixture = vi.hoisted(() => ({
	port: 0, ca: undefined as Buffer | undefined, destinations: [] as string[],
}));
vi.mock("got", async (importOriginal) => {
	const got = (await importOriginal<typeof import("got")>()).default;
	return {
		default: got.extend({
			retry: { limit: 0 },
			request(url, options) {
				fixture.destinations.push(url.href);
				return request({
					...options,
					hostname: "127.0.0.1", port: fixture.port,
					path: url.pathname + url.search,
					ca: fixture.ca, agent: false,
				});
			},
		}),
	};
});

const secret = "synthetic-private-marker";
const received: { path: string; cookie?: string; body: string }[] = [];
let redirect: string | undefined;
let response: unknown;
let status: number;
let certificate: Buffer;
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
	const dir = mkdtempSync(join(tmpdir(), "provider-"));
	try {
		execFileSync("openssl", [
			"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
			"-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
			"-keyout", "key", "-out", "cert",
		], { cwd: dir, stdio: "ignore" });
		certificate = readFileSync(join(dir, "cert"));
		server = createServer({ key: readFileSync(join(dir, "key")), cert: certificate }, async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			received.push({ path: req.url!, cookie: req.headers.cookie, body });
			res.statusCode = status;
			if (redirect && received.length === 1) res.writeHead(307, { location: redirect });
			res.end(JSON.stringify(Array.isArray(response) ? response.shift() : response));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (address && typeof address === "object") fixture.port = address.port;
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});
afterAll(() => server?.close());
beforeEach(() => {
	fixture.ca = certificate;
	fixture.destinations.length = received.length = 0;
	redirect = undefined;
	status = 200;
	response = { error: [], results: { ok: true } };
	for (const method of ["error", "trace", "warn"] as const)
		vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function safeFailure(promise: Promise<unknown>, expected: typeof Error | typeof errors.DeezerError) {
	const failure = await promise.catch(error => error);
	expect(failure).toBeInstanceOf(expected);
	expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(secret);
	for (const spy of [console.error, console.trace, console.warn])
		expect(inspect(vi.mocked(spy).mock.calls)).not.toContain(secret);
}

test("rejects an untrusted certificate before sending an API query", async () => {
	fixture.ca = undefined;
	await safeFailure(new Deezer().api.call("search", { q: secret }), errors.APIError);
	expect(received).toHaveLength(0);
});

test("uses HTTPS for the gateway and keeps its session on a trusted same-origin redirect", async () => {
	redirect = "/allowed";
	const dz = new Deezer();
	await dz.cookieJar.setCookie("arl=" + secret, "https://www.deezer.com");
	dz.gw.api_token = secret;
	expect(await dz.gw.api_call("song.getData", { token: secret })).toEqual({ ok: true });
	expect(fixture.destinations.map(url => new URL(url).origin)).toEqual([
		"https://www.deezer.com", "https://www.deezer.com",
	]);
	expect(received[1]).toMatchObject({ path: "/allowed", cookie: "arl=" + secret, body: JSON.stringify({ token: secret }) });
});

test.each(["http://www.deezer.com", "https://sub.deezer.com", "https://www.deezer.com:444"])(
	"blocks a 307 to %s before replaying a gateway body or domain cookie", async (origin) => {
		redirect = origin + "/next?signature=" + secret;
		const dz = new Deezer();
		await dz.cookieJar.setCookie("arl=" + secret + "; Domain=deezer.com", "https://www.deezer.com");
		dz.gw.api_token = secret;
		await safeFailure(dz.gw.api_call("song.getData", { token: secret }), errors.GWAPIError);
		expect(received).toHaveLength(1);
		expect(fixture.destinations).toHaveLength(1);
	}
);

test("does not expose reflected API errors or mutate caller arguments with the access token", async () => {
	response = { error: { code: 300, message: secret } };
	const dz = new Deezer();
	dz.api.access_token = secret;
	const args = { q: "search" };
	await safeFailure(dz.api.call("search/" + secret, args), errors.InvalidTokenException);
	expect(received[0]?.path).toContain("access_token=" + secret);
	expect(args).toEqual({ q: "search" });
});

test("discards signed URLs and tokens in media errors", async () => {
	response = { data: [{ errors: [{ code: 42, message: secret }], url: "https://media.test/?" + secret }] };
	const dz = new Deezer();
	dz.currentUser = { license_token: secret };
	await safeFailure(dz.get_track_url(secret, "MP3_128"), errors.DeezerError);
});

test("keeps login forms and diagnostics private on a foreign redirect", async () => {
	const dz = new Deezer();
	vi.spyOn(dz.gw, "get_user_data").mockResolvedValue({ USER: { USER_ID: 1 } });
	redirect = "https://other.test/login";
	await safeFailure(dz.login(secret, secret, secret), errors.DeezerError);
	expect(received).toHaveLength(1);
	expect(received[0]?.body).toContain("password=" + secret);
});

test("drops signed endpoints, raw arguments and client error details on a failed API redirect", async () => {
	redirect = "https://other.test/?" + secret;
	response = { ok: true };
	await safeFailure(new Deezer().api.call("track/" + secret, { q: secret }), errors.APIError);
	expect(fixture.destinations).toHaveLength(1);
});

test("does not print request arguments on failed gateway calls", async () => {
	status = 403;
	response = { message: secret };
	const dz = new Deezer();
	dz.gw.api_token = secret;
	await safeFailure(dz.gw.api_call("track", { arg: secret }), errors.GWAPIError);
	expect(received).toHaveLength(1);
});

test("keeps the ARL host-only and secure even with a shared SDK cookie jar", async () => {
	const dz = new Deezer();
	response = { error: [], results: { USER: { USER_ID: 0 } } };
	await dz.loginViaArl(secret);
	expect(received[0]?.cookie).toBe("arl=" + secret);
	expect(await dz.cookieJar.getCookieString("http://www.deezer.com")).toBe("");
	expect(await dz.cookieJar.getCookieString("https://api.deezer.com")).toBe("");
});

test("rejects a cleartext signed media URL returned by the provider", async () => {
	response = { data: [{ media: [{ sources: [{ url: "http://media.test/?" + secret }] }] }] };
	const dz = new Deezer();
	dz.currentUser = { license_token: secret };
	await safeFailure(dz.get_track_url(secret, "MP3_128"), errors.DeezerError);
});

test("an anonymous gateway token refresh invalidates a previously authenticated session", async () => {
	const dz = new Deezer();
	dz.loggedIn = true;
	dz.currentUser = { id: 1, license_token: secret };
	response = { error: [], results: { USER: { USER_ID: 0 } } };
	await dz.gw.get_user_data();
	expect(dz.loggedIn).toBe(false);
});

describe.each([
	["missing token", null],
	["API token rejection", { GATEWAY_ERROR: "invalid api token" }],
	["CSRF rejection", { VALID_TOKEN_REQUIRED: "Invalid CSRF token" }],
] as const)("%s", (_, error) => {
	test.each(["anonymous", "authenticated"])("checks the %s refresh before sending the track request", async mode => {
		const logout = vi.fn();
		const dz = new Deezer(logout);
		dz.loggedIn = true;
		if (error) dz.gw.api_token = secret;
		const expired = mode === "anonymous";
		response = [
			...(error ? [{ error }] : []),
			{ error: [], results: { USER: { USER_ID: expired ? 0 : 1 }, checkForm: "fresh" } },
			{ error: [], results: { ok: true } },
		];
		const result = await dz.gw.getTrack(1).catch(error => error);
		expect(dz.loggedIn).toBe(!expired);
		expect(logout).toHaveBeenCalledTimes(expired ? 1 : 0);
		const methods = fixture.destinations.map(url => new URL(url).searchParams.get("method"));
		expect(methods).toEqual([
			...(error ? ["song.getData"] : []), "deezer.getUserData", ...(expired ? [] : ["song.getData"]),
		]);
		if (expired) expect(result).toBeInstanceOf(errors.GWAPIError);
		else expect(result).toEqual({ ok: true });
	});
});

test("does not send later gateway work after explicit session loss", async () => {
	const dz = new Deezer();
	dz.loggedIn = true;
	response = { error: [], results: { USER: { USER_ID: 0 }, checkForm: "anonymous" } };
	await dz.gw.get_user_data();
	expect(dz.loggedIn).toBe(false);
	await dz.gw.getTrack(2).catch(() => {});
	expect(fixture.destinations).toHaveLength(1);
});

test("stops an anonymous token refresh during family account selection before sending the lookup", async () => {
	const dz = new Deezer();
	response = [
		{ error: [], results: { USER: { USER_ID: 1, MULTI_ACCOUNT: { ENABLED: true } } } },
		{ error: [], results: { USER: { USER_ID: 0 }, checkForm: "anonymous" } },
		{ error: [], results: [] },
	];
	const result = await dz.loginViaArl(secret).catch(error => error);
	expect(fixture.destinations.map(url => new URL(url).searchParams.get("method"))).toEqual([
		"deezer.getUserData", "deezer.getUserData",
	]);
	expect(result).toBeInstanceOf(errors.GWAPIError);
	expect(dz.loggedIn).toBe(false);
});
