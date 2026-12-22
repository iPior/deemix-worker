import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { TrackFormats } from "deezer-sdk";
import got from "got";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Collection, Convertable, DEFAULT_SETTINGS, Downloader, SpotifyPlugin, decryption, generateArtistItem, utils } from "./index.js";
import { DownloadCanceled, DownloadFailed } from "./errors.js";

const marker = "signed-metadata-canary";
const signed = "https://media.invalid/file?sig=" + marker;
const embedded = "Mix (" + signed + ")";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "deemix-reports-"));
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

function fixture(title = "Playlist") {
	const item = new Collection({
		type: "playlist", id: 1, bitrate: 1, title, size: 2,
		collection: { tracks: [] },
	});
	const send = vi.fn();
	const downloader = new Downloader(null, item, {
		...DEFAULT_SETTINGS, downloadLocation: dir, executeCommand: "",
		createM3U8File: false, logErrors: true, logSearched: true,
	}, { send });
	function checkEvents() {
		expect(send).toHaveBeenCalled();
		expect(JSON.stringify(send.mock.calls)).not.toContain(marker);
		for (const [key, data] of send.mock.calls) {
			expect(utils.formatListener(key, data)).not.toContain(marker);
		}
	}
	return { item, downloader, send, checkEvents };
}

test.each(["title", "artist", "id"])("omits signed %s from track failures without changing metadata", async field => {
	const { item, downloader, checkEvents } = fixture();
	const trackAPI = {
		title: field === "title" ? embedded : "Title",
		artist: { name: field === "artist" ? signed : "Artist" },
		id: field === "id" ? signed : 123,
	} as any;
	const original = structuredClone(trackAPI);
	vi.spyOn(downloader, "download").mockRejectedValue(new DownloadFailed("notAvailable"));
	const result = await downloader.downloadWrapper({ trackAPI });
	await downloader.afterDownloadCollection([result]);
	expect(trackAPI).toEqual(original);
	expect(item.errors[0].errid).toBe("notAvailable");
	expect(JSON.stringify([result, item.errors])).not.toContain(marker);
	expect(readFileSync(join(dir, "errors.txt"), "utf8")).not.toContain(marker);
	checkEvents();
});

test("retains normal display text, IDs and safe failure categories", async () => {
	const { item, downloader, send } = fixture();
	const trackAPI = { id: 42, title: "Love / Loss", artist: { name: "AC/DC" } } as any;
	vi.spyOn(downloader, "download").mockRejectedValue(new Error(signed));
	const result = await downloader.downloadWrapper({ trackAPI });
	await downloader.afterDownloadCollection([result]);
	expect(item.errors[0].data).toEqual({ id: 42, title: "Love / Loss", artist: "AC/DC" });
	expect(send).toHaveBeenCalledWith("updateQueue", expect.objectContaining({ title: "Playlist", progress: 50 }));
	expect(readFileSync(join(dir, "errors.txt"), "utf8")).toContain("42 | AC/DC - Love / Loss | Track download failed");
});

test("protects queue, cancellation, postprocessing, warnings and fallback logs", async () => {
	const { item, downloader, send, checkEvents } = fixture(embedded);
	const data = { id: 123, title: "Track", artist: signed };
	item.completeTrackProgress({ send });
	downloader.warn(data, "notAvailable", "fallback");
	downloader.log(data, "searchFallback");
	downloader.afterDownloadErrorReport("SaveLocalArtistArt", new Error(signed), data);
	item.isCanceled = true;
	await downloader.start();
	expect(item.title).toBe(embedded);
	expect(data.artist).toBe(signed);
	expect(send.mock.calls.map(([event]) => event)).toContain("currentItemCancelled");
	expect(JSON.stringify(item.errors)).not.toContain(marker);
	checkEvents();
});

test.each(["single", "collection"])("keeps signed metadata out of %s search logs", async type => {
	const { downloader } = fixture();
	const track = { data: { artist: "Artist", title: embedded }, searched: true };
	if (type === "single") await downloader.afterDownloadSingle(track);
	else await downloader.afterDownloadCollection([track]);
	expect(track.data.title).toBe(embedded);
	const log = readFileSync(join(dir, "searched.txt"), "utf8");
	expect(log).toContain("Artist");
	expect(log).not.toContain(marker);
});

test("keeps bitrate fallback metadata private while selecting the next format", async () => {
	const { send, checkEvents } = fixture();
	const track = {
		id: 1, title: embedded, mainArtist: { name: signed }, fallbackID: 0,
		filesizes: { mp3_320: 1 }, urls: {}, checkAndRenewTrackToken: vi.fn(),
	} as any;
	const dz = { currentUser: { can_stream_hq: true }, get_track_url: async () => signed } as any;
	const format = await utils.getPreferredBitrate(dz, track, TrackFormats.FLAC, true, false, "job", { send });
	expect(format).toBe(TrackFormats.MP3_320);
	expect(track.urls.MP3_320).toBe(signed);
	checkEvents();
});

test("hides URL-bearing metadata on a stream timeout and honors cancellation", async () => {
	const { item, send, checkEvents } = fixture(signed);
	const track = { id: 1, title: embedded, mainArtist: { name: signed }, downloadURL: signed };
	const source = new Readable({
		read() { this.destroy(Object.assign(new Error(signed), { code: "ETIMEDOUT" })); },
	});
	vi.spyOn(got, "stream").mockReturnValue(source as any);
	send.mockImplementation(() => { item.isCanceled = true; });
	await expect(decryption.streamTrack(join(dir, "file"), track, item, { send })).rejects.toBeInstanceOf(DownloadCanceled);
	expect(send).toHaveBeenCalledWith("downloadInfo", expect.objectContaining({ state: "downloadTimeout" }));
	checkEvents();
});

test("formats externally supplied display data safely, including mixed-case embedded URLs", () => {
	const title = "Preview <HTTPS://media.invalid/file?" + marker + ">";
	expect(utils.formatListener("finishDownload", { title })).not.toContain(marker);
});

test("omits signed display fields from artist notifications", async () => {
	const { send, checkEvents } = fixture();
	const artist = { id: 123, name: embedded };
	const dz = {
		api: { get_artist: async () => artist },
		gw: { get_artist_discography_tabs: async () => ({ all: [] }) },
	} as any;
	await generateArtistItem(dz, "123", 1, { send });
	expect(send.mock.calls.map(([event]) => event)).toEqual(["startAddingArtist", "finishAddingArtist"]);
	expect(artist.name).toBe(embedded);
	checkEvents();
});

test("keeps Spotify conversion metadata intact and protects every conversion event", async () => {
	const { send, checkEvents } = fixture();
	const plugin = new SpotifyPlugin(dir + sep);
	mkdirSync(plugin.configFolder);
	plugin.enabled = true;
	const item = new Convertable({
		type: "spotify_playlist", id: "playlist", title: embedded, size: 2, collection: {},
		conversion_data: ["1", "2"].map(id => ({
			id, name: signed, artists: [{ name: "Artist" }], album: { name: "Album" },
		})),
	});
	const result = await plugin.convert(null, item, DEFAULT_SETTINGS, { send });
	expect(result.title).toBe(embedded);
	expect(result.collection.tracks[0].title).toBe(signed);
	expect(send.mock.calls.map(([event]) => event)).toEqual(["startConversion", "updateQueue", "finishConversion"]);
	checkEvents();
});

test("filters URL-bearing error records again when writing a collection report", async () => {
	const { downloader } = fixture();
	const error = { data: { id: 123, artist: embedded, title: "Title" }, message: signed };
	await downloader.afterDownloadCollection([{ error }]);
	expect(readFileSync(join(dir, "errors.txt"), "utf8")).not.toContain(marker);
	expect(error.data.artist).toBe(embedded);
});
