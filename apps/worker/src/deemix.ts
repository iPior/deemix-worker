import { Collection, DEFAULT_SETTINGS, Downloader, generateDownloadObject, type Listener } from "deemix";
import { TrackFormats, type Deezer } from "deezer-sdk";
import { storageFull } from "./files.js";
import type { JobRunner } from "./queue.js";

const formats = {
	"128": TrackFormats.MP3_128,
	"320": TrackFormats.MP3_320,
	flac: TrackFormats.FLAC,
};

function engineFailure(error: unknown) {
	if (storageFull(error) && error instanceof Error && "code" in error) {
		return Object.assign(new Error("Storage exhausted"), { code: error.code });
	}
	return new Error("Deemix operation failed");
}

// Offline adapter tests can also supply a prebuilt session directly.
export function createDeemixRunner(
	session: Deezer, generate = generateDownloadObject,
	auth?: { valid(): boolean; expire(): void },
): JobRunner {
	return async (job, signal, progress, output) => {
		const format = formats[job.bitrate];
		let cancelled = false;
		let expired = false;
		let storageError: string | undefined;
		const listener: Listener = {
			send(key, data) {
				if (auth && !expired && (!auth.valid() || data?.errid === "notLoggedIn")) {
					expired = true;
					auth.expire();
				}
				if (expired) return;
				if (key === "currentItemCancelled") cancelled = true;
				if (cancelled || signal.aborted || key !== "updateQueue") return;
				// Downloader catches track errors and forwards only the message, dropping errno.
				if ((data?.failed || data?.postFailed) && typeof data.error === "string") {
					storageError ??= /^(ENOSPC|EDQUOT):/.exec(data.error)?.[1];
				}
				if (typeof data?.progress === "number") progress(data.progress);
				if (data?.downloaded === true && typeof data.downloadPath === "string") {
					output.complete(data.downloadPath);
				}
			},
		};
		let item;
		try {
			item = await generate(session, job.url, format, {}, listener);
		} catch (error) {
			if (cancelled || signal.aborted) return "cancelled";
			throw engineFailure(error);
		}
		if (expired || (auth && !auth.valid())) throw new Error("Session expired");
		if (signal.aborted || cancelled) return "cancelled";
		if (Array.isArray(item) || item.type !== "playlist") throw new Error("Expected a single playlist");
		if (session.transport && (!(item instanceof Collection) || !Array.isArray(item.collection?.tracks) || item.size !== item.collection.tracks.length ||
			item.size > session.transport.trackLimit)) session.transport.deny();
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.downloadLocation = output.directory;
		settings.maxBitrate = format;
		settings.executeCommand = "";
		settings.logErrors = false;
		settings.logSearched = false;
		if (auth) {
			// Keep provider metadata out of generated paths, tags and sidecars.
			settings.createPlaylistFolder = false;
			settings.createAlbumFolder = false;
			settings.playlistTracknameTemplate = "track-%position%";
			settings.saveArtwork = false;
			settings.tags = { multiArtistSeparator: "default" };
		}

		const abort = () => { item.isCanceled = true; };
		signal.addEventListener("abort", abort, { once: true });
		try {
			// The engine also sends finishDownload after currentItemCancelled.
			// Only a settled start() can confirm the final counts.
			await new Downloader(session, item, settings, listener).start();
		} catch (error) {
			if (!cancelled) throw engineFailure(error);
		} finally {
			signal.removeEventListener("abort", abort);
		}
		if (expired || (auth && !auth.valid())) throw new Error("Session expired");
		if (cancelled || item.isCanceled) return "cancelled";
		if (storageError) throw Object.assign(new Error("Storage exhausted"), { code: storageError });

		// A rejected fallback lookup can drain the engine queue without incrementing
		// either counter. Every remaining playlist entry is a failure after settlement.
		const failedTracks = Math.max(item.failed, item.size - item.downloaded);
		return { successfulTracks: item.downloaded, failedTracks };
	};
}
