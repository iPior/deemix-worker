import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { TrackFormats } from "deezer-sdk";
import { tagTrack } from "./utils/downloadUtils.js";
import { Collection, Downloader, parseLink, utils, decryption } from "./index.js";
import SpotifyPlugin from "./plugins/spotify.js";
import { DownloadCanceled } from "./errors.js";

const fixture = vi.hoisted(() => ({
	port: 0, requests: [] as { url: string; auth?: string | string[] }[],
}));

// Observe what got would actually send after applying request and redirect
// hooks. The SDK suite separately exercises TLS against a disposable CA.
vi.mock("got", async (importOriginal) => {
	const original = await importOriginal<typeof import("got")>();
	return {
		...original,
		default: original.default.extend({
			retry: { limit: 0 },
			request(url, options) {
				fixture.requests.push({ url: url.href, auth: options.headers?.["authorization"] });
				return request({
					hostname: "127.0.0.1", port: fixture.port,
					path: url.pathname + url.search,
					method: options.method, headers: options.headers,
				});
			},
		}),
	};
});

const secret = "synthetic-private-marker";
let redirect: string;
let pages: unknown[];
const server = createServer((req, res) => {
	req.resume();
	if (redirect && fixture.requests.length === 1) res.writeHead(308, { location: redirect });
	res.end(JSON.stringify(pages.shift() ?? {}));
});
let dir: string;
beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address && typeof address === "object") fixture.port = address.port;
});
afterAll(() => server.close());
beforeEach(() => {
	fixture.requests.length = 0;
	redirect = "";
	pages = [];
	dir = mkdtempSync(join(tmpdir(), "provider-"));
	vi.spyOn(console, "trace").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

async function privateFailure(attempt: Promise<unknown>) {
	const error = await attempt.catch(error => error);
	expect(error).toBeInstanceOf(Error);
	expect(inspect(error, { depth: null, showHidden: true })).not.toContain(secret);
	expect(inspect([vi.mocked(console.trace).mock.calls, vi.mocked(console.error).mock.calls])).not.toContain(secret);
}

test.each(["http://deezer.page.link/x", "https://deezer.page.link.other.test/x", "https://user@deezer.page.link/x"])(
	"rejects an insecure or misleading short link before sending to %s", async link => {
		await privateFailure(parseLink(link + "?key=" + secret));
		expect(fixture.requests).toHaveLength(0);
	}
);

test("allows the public shortener to reach the canonical provider without carrying its query", async () => {
	redirect = "https://www.deezer.com/playlist/123";
	expect(await parseLink("https://deezer.page.link/x?key=" + secret)).toEqual([redirect, "playlist", "123"]);
	expect(fixture.requests[1]).toEqual({ url: redirect });
});

test.each(["http://media.test/file", "https://other.test/file"])(
	"blocks a signed image redirect to %s and returns only a safe diagnostic", async target => {
		redirect = target + "?signature=" + secret;
		await privateFailure(utils.downloadImage("https://media.test/image?signature=" + secret, join(dir, "image")));
		expect(fixture.requests).toHaveLength(1);
	}
);

test("rejects cleartext streams before sending or writing", async () => {
	const track = { downloadURL: "http://media.test/file?signature=" + secret, mainArtist: {} };
	await privateFailure(decryption.streamTrack(join(dir, "stream"), track, { updateProgress() {} }, null));
	expect(fixture.requests).toHaveLength(0);
	expect(existsSync(join(dir, "stream"))).toBe(false);
});

test("does not replay a Deezer bearer request on a downgrade", async () => {
	redirect = "http://api.deezer.com/redirect";
	await utils.getDeezerArlFromAccessToken(secret);
	expect(fixture.requests).toHaveLength(1);
	expect(fixture.requests[0]?.auth).toBe("Bearer " + secret);
});

test.each(["http://api.spotify.com", "https://api.spotify.com.evil.test", "https://api.spotify.com:444"])(
	"rejects Spotify pagination outside the API origin at %s", async origin => {
		const plugin = new SpotifyPlugin(dir);
		plugin.getSpotifyWebAccessToken = vi.fn().mockResolvedValue(secret);
		pages = [{ tracks: { next: origin + "/v1/tracks", items: [] } }];
		expect(await plugin.getPlaylistFromWebApi("123")).toBeNull();
		expect(fixture.requests).toHaveLength(1);
		expect(fixture.requests[0]?.auth).toBe("Bearer " + secret);
	}
);

test("guards Spotify SDK token and resource requests and hides reflected provider errors", async () => {
	const fetch = vi.fn(async (url: string, options: RequestInit) => options.method === "POST" && url.includes("accounts.spotify.com")
		? Response.json({ access_token: secret, expires_in: 3600 })
		: new Response(secret, { status: 403 }));
	vi.stubGlobal("fetch", fetch);
	const plugin = new SpotifyPlugin(dir);
	plugin.credentials = { clientId: "fixture", clientSecret: secret };
	plugin.checkCredentials();
	await privateFailure(plugin.getTrack("123"));
	expect(fetch.mock.calls.map(([url, options]) => [url, options.redirect])).toEqual([
		["https://accounts.spotify.com/api/token", "error"],
		["https://api.spotify.com/v1/tracks/123", "error"],
	]);
});

test("keeps track and postprocessing diagnostics private while preserving storage errors and cancellation", async () => {
	const send = vi.fn();
	const item = new Collection({ type: "playlist", id: 1, size: 2, collection: { tracks: [] } });
	const downloader = new Downloader(null, item, null, { send });
	const trackAPI = { id: 1, title: "test", artist: { name: "artist" } } as any;
	const download = vi.spyOn(downloader, "download");
	download.mockRejectedValueOnce(new Error("https://media.test/?" + secret));
	await downloader.downloadWrapper({ trackAPI });
	download.mockRejectedValueOnce(new DownloadCanceled());
	await downloader.downloadWrapper({ trackAPI });
	downloader.afterDownloadErrorReport("SaveLocalAlbumArt", Object.assign(new Error(secret), { code: "EDQUOT" }));
	expect(item.failed).toBe(1);
	expect(inspect([item.errors, send.mock.calls], { depth: null })).not.toContain(secret);
	expect(send).toHaveBeenCalledWith("updateQueue", expect.objectContaining({ error: expect.stringMatching(/^EDQUOT:/) }));
});

test("prevents cross-origin redirects of signed stream URLs", async () => {
	redirect = "https://other.test/file?" + secret;
	const track = { downloadURL: "https://media.test/file?signature=" + secret, mainArtist: {} };
	await privateFailure(decryption.streamTrack(join(dir, "stream"), track, { updateProgress() {} }, null));
	expect(fixture.requests).toHaveLength(1);
});

test("blocks third-party destinations on a Spotify short link", async () => {
	redirect = "https://other.test/?" + secret;
	await privateFailure(new SpotifyPlugin(dir).parseLink("https://link.tospotify.com/short"));
	expect(fixture.requests).toHaveLength(1);
});

test("follows HTTPS Spotify pagination with a bearer token on the intended API", async () => {
	const plugin = new SpotifyPlugin(dir);
	plugin.getSpotifyWebAccessToken = vi.fn().mockResolvedValue(secret);
	pages = [
		{ tracks: { next: "https://api.spotify.com/v1/tracks", items: [] } },
		{ items: [{ track: { id: "track" } }] },
	];
	const playlist = await plugin.getPlaylistFromWebApi("123");
	expect(playlist?.tracks).toEqual([{ id: "track" }]);
	expect(fixture.requests[1]?.auth).toBe("Bearer " + secret);
});

// Place private bytes on both sides of a deterministic shared allocation,
// independent of the Node version, pool size or test execution order.
function sharedView(bytes: Buffer) {
	const offset = 4 + secret.length;
	const allocation = Buffer.alloc(offset + bytes.length + secret.length);
	// Preserve a recognizable header even if the writer reads the wrong view.
	allocation.set(bytes.subarray(0, 4));
	allocation.write(secret, 4);
	allocation.set(bytes, offset);
	allocation.write(secret, offset + bytes.length);
	return allocation.subarray(offset, offset + bytes.length);
}

test.each([
	[TrackFormats.MP3_128, 0x90],
	[TrackFormats.MP3_320, 0xe0],
])("tags only the audio view for MP3 format %i", (bitrate, header) => {
	const audio = Buffer.alloc(4096, 0x41);
	audio.set([0xff, 0xfb, header, 0]);
	const path = join(dir, "track.mp3");
	vi.spyOn(fs, "readFileSync").mockReturnValueOnce(sharedView(audio));
	tagTrack(".mp3", path, { bitrate, album: {}, contributors: {} }, { multiArtistSeparator: "default" });
	const output = readFileSync(path);
	expect.soft(output.includes(secret)).toBe(false);
	expect(output.length).toBeLessThanOrEqual(audio.length + 10 + 4096); // ID3 header and padding
	expect(output.subarray(-audio.length).equals(audio)).toBe(true);
});

test("embeds only the cover view in ID3 artwork", () => {
	const path = join(dir, "track.mp3");
	const cover = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
	vi.spyOn(fs, "readFileSync")
		.mockReturnValueOnce(Buffer.alloc(65536, 0x41))
		.mockReturnValueOnce(sharedView(cover));
	tagTrack(".mp3", path, { album: { embeddedCoverPath: "cover.jpg" }, contributors: {} }, { cover: true });
	const output = readFileSync(path);
	expect(output.includes(cover)).toBe(true);
	expect(output.includes(secret)).toBe(false);
});
