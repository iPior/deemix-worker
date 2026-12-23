// Run in a dedicated child. Exercise the real SDK and downloader with a
// synthetic transport. Never return a stream URL or record request contents.
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { Collection } from "deemix";
import { serveProvider } from "../src/provider-job.js";

const [target, mode] = process.argv.slice(2);
function record(event: string) {
	appendFileSync(join(process.env.DEEMIX_MUSIC_DIR!, "calls"), event + "\n");
}

// Match the ESM instance used by the SDK. Fail closed if any transport escapes the stub.
Socket.prototype.connect = () => process.exit(2);
const transport = createRequire(import.meta.resolve("deezer-sdk")).resolve("got");
const { default: got } = await import(pathToFileURL(transport).href);
let refreshing = false;
const sibling = Promise.withResolvers<void>();
got.get = () => {
	record("API");
	return { json: async () => ({
		artist: { id: 3, name: "artist", picture_small: "artist/" + "a".repeat(50) },
		title: "album", contributors: [], nb_disk: target === "album" ? 0 : 1, nb_tracks: 2,
	}) };
};
got.post = (_url: string, args: { searchParams?: { method: string }; json: { SNG_ID?: number } }) => {
	const method = args.searchParams?.method;
	record(method ?? "media");
	return { json: async () => {
		if (method === "deezer.getUserData") {
			const revoked = refreshing && mode === "anonymous";
			if (refreshing) {
				record(revoked ? "logout" : "renewed");
				// The other track's in-flight page completes just after refresh.
				setImmediate(sibling.resolve);
			}
			return { error: [], results: { checkForm: "token", USER: {
				USER_ID: revoked ? 0 : 1, OPTIONS: { license_token: "synthetic", web_hq: true },
				MULTI_ACCOUNT: { ENABLED: false }, SETTING: { global: { language: "en" } },
			} } };
		}
		if (method === "deezer.pageTrack") {
			const id = args.json.SNG_ID;
			if (id === 2) await sibling.promise;
			return { error: [], results: { DATA: {
				SNG_ID: id, SNG_TITLE: "song", ART_ID: 3, ART_NAME: "artist", ALB_ID: 2, ALB_TITLE: "album",
				FILESIZE_MP3_320: 1, TRACK_TOKEN: "dummy", LYRICS_ID: target === "lyrics" && id === 1 ? "1" : "0",
			} } };
		}
		if (!refreshing && (method === "song.getLyrics" || method === "album.getData")) {
			refreshing = true;
			return { error: { GATEWAY_ERROR: "invalid api token" } };
		}
		return method ? { error: [], results: {} } : { data: [] };
	} };
};

serveProvider(async (session, _url, bitrate, _plugins, listener) => {
	// Let the process exit naturally if the job finishes without termination.
	process.channel!.unref();
	if (target === "engine" || target === "state") {
		record("logout");
		if (target === "state") session.loggedIn = false;
		listener.send("updateQueue", target === "engine" ? { errid: "notLoggedIn" } : {});
		record("continued");
	}
	return new Collection({
		type: "playlist", id: 1, bitrate, size: 2,
		collection: { tracks: [1, 2].map(id => ({ id, title: "song", artist: { name: "artist" }, position: id, bpm: 100 })) },
	});
});
