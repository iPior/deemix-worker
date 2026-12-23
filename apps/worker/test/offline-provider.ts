import { audio } from "./audio.js";
// Child-process fixture. Exercise the SDK cookie login and the real adapter,
// substituting only provider I/O. The child gets no worker environment.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Collection, Downloader } from "deemix";
import { Deezer } from "deezer-sdk";
import { serveProvider } from "../src/provider-job.js";

function stall(phase: string): Promise<never> {
	writeFileSync(join(process.env.DEEMIX_MUSIC_DIR!, phase), String(process.pid));
	// Wait for input that never arrives on the still-open IPC channel.
	return new Promise(() => process.on("message", () => {}));
}

let credential = "";
let mode = "";
const sessions = new Set<Deezer>();
const login = Deezer.prototype.loginViaArl;
Deezer.prototype.loginViaArl = async function (arl) {
	if (sessions.size || process.env.WORKER_TOKEN || process.env.WORKER_DEEZER_ARL_FILE) throw new Error();
	sessions.add(this);
	credential = arl;
	mode = arl.split("-")[0]!;
	if (mode === "stall") return stall("login");
	if (mode === "throws") throw new Error("private-error " + arl);
	if (mode === "inconsistent") return true;
	this.gw.get_user_data = async () => ({
		USER: {
			USER_ID: mode === "anonymous" ? 0 : 1,
			MULTI_ACCOUNT: { ENABLED: false },
			OPTIONS: { license_token: arl },
			SETTING: { global: { language: "en" } },
		},
	});
	return login.call(this, arl);
};

Downloader.prototype.download = async function ({ trackAPI }) {
	if (!sessions.has(this.dz) || this.settings.tags.title || this.settings.tags.cover ||
		this.settings.saveArtwork || this.settings.createPlaylistFolder || this.settings.createAlbumFolder) throw new Error();
	if (mode === "hang") return stall("job");
	if (mode === "storage") throw Object.assign(new Error("private-error " + credential), { code: "EDQUOT" });
	if (mode === "expired") this.dz.loggedIn = false;
	if (mode === "engine") {
		this.listener.send("updateQueue", { failed: true, errid: "notLoggedIn" });
		return stall("expired");
	}
	if (trackAPI.id === 2) throw new Error("private-error https://signed.invalid/" + credential);
	const name = this.settings.playlistTracknameTemplate!.replace("%position%", "01");
	const path = join(this.settings.downloadLocation, name + (this.bitrate === 9 ? ".flac" : ".mp3"));
	writeFileSync(path, audio(this.bitrate));
	this.listener.send("updateQueue", { progress: 50 });
	this.listener.send("updateQueue", { downloaded: true, downloadPath: path, session: this.dz, credential });
	this.downloadObject.downloaded++;
	return {};
};

serveProvider(async (dz, url, bitrate) => {
	const cookie = await dz.cookieJar.getCookieString("https://www.deezer.com");
	if (!sessions.has(dz) || cookie !== "arl=" + credential || !dz.loggedIn) throw new Error();
	if ((mode === "second") !== url.endsWith("/2")) throw new Error();
	return new Collection({
		type: "playlist", id: 1, bitrate, size: 2, title: "https://signed.invalid/" + credential,
		collection: { tracks: [1, 2].map(id => ({ id, artist: { name: credential } })) },
	});
});
