// Run in a dedicated child. Exercise the real SDK and downloader with a
// synthetic transport. Never return a stream URL or record request contents.
import { appendFileSync } from "node:fs";
import { TrialTransport } from "../src/trial-transport.js";
import { Socket } from "node:net";
import { join } from "node:path";
import { Collection } from "deemix";
import { serveProvider } from "../src/provider-job.js";

const [target, mode] = process.argv.slice(2);
function record(event: string) {
	appendFileSync(join(process.env.DEEMIX_MUSIC_DIR!, "calls"), event + "\n");
}

// Fail closed if any transport escapes the stub.
Socket.prototype.connect = () => process.exit(2);
let refreshing = false;
const sibling = Promise.withResolvers<void>();
TrialTransport.prototype.json = async (kind, url, body) => {
	if (kind === "api") {
		record("API");
		return {
			artist: { id: 3, name: "artist", picture_small: "artist/" + "a".repeat(50) },
			title: "album", contributors: [], nb_disk: target === "album" ? 0 : 1, nb_tracks: 2,
		};
	}
	const method = url.searchParams.get("method");
	record(method ?? "media");
	if (method === "deezer.getUserData") {
		const revoked = refreshing && mode !== "authenticated";
		if (refreshing) {
			record(revoked ? "logout" : "renewed");
			// The other track's in-flight page completes just after refresh.
			setImmediate(sibling.resolve);
		}
		return { error: [], results: { checkForm: revoked && mode === "badtoken" ? "   " : "token", USER: {
			USER_ID: revoked && mode === "anonymous" ? 0 : revoked && mode === "changed" ? 2 : 1, OPTIONS: { license_token: "synthetic", web_hq: true },
			MULTI_ACCOUNT: { ENABLED: false }, SETTING: { global: { language: "en" } },
		} } };
	}
	if (method === "deezer.pageTrack") {
		const id = (body as { SNG_ID: number }).SNG_ID;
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
