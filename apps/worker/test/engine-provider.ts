// Only provider I/O is synthetic. Keep the real login, playlist mapper,
// track enrichment, download pipeline, ownership handshake and file scanner.
import { Socket } from "node:net";
import { serveProvider } from "../src/provider-job.js";
import { TrialTransport } from "../src/trial-transport.js";
import { audio } from "./audio.js";

// The orphan test observes this one loopback socket and the actual output.
const connect = Socket.prototype.connect;
Socket.prototype.connect = () => process.exit(3);
let marker = "";
let mode = "";
let format = 3;
let refreshed = false;
const token = (kind: string) => "private-fixture-" + kind + "-value";
const artist = { id: 3, name: "artist", picture_small: "artist/" + "a".repeat(50) };
const track = () => ({
	SNG_ID: 1, SNG_TITLE: marker, ART_ID: 3, ART_NAME: marker, ALB_ID: 2, ALB_TITLE: "album",
	MD5_ORIGIN: 1, FILESIZE_MP3_320: 512, FILESIZE_FLAC: 512, TRACK_TOKEN: token("track"),
	LYRICS_ID: "0", FALLBACK: { SNG_ID: 1 },
});
TrialTransport.prototype.json = async function (kind, url, body, cookie) {
	const method = url.searchParams.get("method");
	if (method === "deezer.getUserData") {
		if (!cookie || (marker && !refreshed)) return this.deny();
		marker = cookie.slice(4);
		mode = marker.split("-")[0]!;
		return { error: [], results: { checkForm: token(refreshed ? "newgateway" : "gateway"), USER: {
			USER_ID: 1, OPTIONS: { license_token: token(refreshed ? "newlicense" : "license"), web_hq: true, web_lossless: true },
			MULTI_ACCOUNT: { ENABLED: false }, SETTING: { global: { language: "en" } },
		} } };
	}
	if (url.pathname.startsWith("/playlist/")) {
		if (mode === "account") return { error: { code: 901 } };
		if (url.searchParams.get("limit") !== "6") this.deny();
		return { id: 1, title: marker, creator: artist, public: true, creation_date: "2020-01-01",
			picture_small: "https://signed.invalid/" + marker, nb_tracks: 1,
			...(mode === "short" && { tracks: { data: [] } }),
			...(mode === "next" && { tracks: { data: [{ id: 1 }], next: "more" } }),
			...(mode === "count" && { tracks: { data: [{ id: 1 }], total: 8 } }),
			...(mode === "row" && { tracks: { data: [{}] } }),
			...(mode === "mismatch" && { tracks: { data: [{ id: 2 }] } }),
		};
	}
	if (method === "deezer.pagePlaylist") return { error: [], results: { DATA: {
		PLAYLIST_ID: 1, TITLE: "playlist", NB_SONG: 1, DATE_ADD: "2020-01-01", PARENT_USER_ID: 1, STATUS: 0,
	} } };
	if (method === "playlist.getSongs") {
		if ((body as { nb: number }).nb !== 6) this.deny();
		return { error: [], results: { data: [track()] } };
	}
	if (method === "deezer.pageTrack" && !refreshed && mode.startsWith("new")) {
		refreshed = true;
		return { error: { GATEWAY_ERROR: "invalid api token" } };
	}
	if (method === "deezer.pageTrack" && mode === "denied") return { error: { PERMISSION_DENIED: "denied" } };
	if (method === "song.getData") return { error: [], results: track() };
	if (method === "deezer.pageTrack") return { error: [], results: { DATA: track() } };
	if (url.pathname.startsWith("/album/")) return { title: marker, artist, contributors: [], nb_disk: 1, nb_tracks: 1 };
	if (url.pathname.startsWith("/artist/")) return artist;
	if (url.pathname.startsWith("/track/") && mode === "optional") return { error: { code: 901 } };
	if (url.pathname.startsWith("/track/")) return {};
	if (kind === "media") {
		format = JSON.stringify(body).includes("FLAC") ? 9 : 3;
		return { data: [{ media: [{ sources: [{ url: "https://fixture.invalid/song?" + marker }] }] }] };
	}
	return this.deny();
};
TrialTransport.prototype.destination = input => new URL(input);
TrialTransport.prototype.stream = async function* () {
	const bytes = audio(format);
	if (["license", "track", "gateway", "newlicense", "newgateway"].includes(mode)) bytes.write(token(mode), 90);
	if (mode === "tag") bytes.write("ID3" + marker, 0);
	if (mode === "signed") bytes.write("https://signed.invalid/" + marker, 120);
	if (mode === "secret") bytes.write(marker, 90);
	if (mode === "comments") bytes[4] = 0;
	yield bytes.subarray(0, 100);
	yield bytes.subarray(100);
	if (mode === "stream") {
		const socket = new Socket();
		Reflect.apply(connect, socket, [Number(marker.split("-")[1]), "127.0.0.1"]);
		socket.write(String(process.pid) + "\n");
		while (true) {
			await new Promise(resolve => setTimeout(resolve, 10));
			yield bytes;
			socket.write(".");
		}
	}
};
serveProvider();
