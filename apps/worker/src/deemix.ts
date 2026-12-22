import { DEFAULT_SETTINGS, Downloader, generateDownloadObject, type Listener } from "deemix";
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

// Offline integration boundary. The service does not create a Deezer session.
export function createDeemixRunner(
	session: Deezer, generate = generateDownloadObject
): JobRunner {
	return async (job, signal, progress, output) => {
		const format = formats[job.bitrate];
		let cancelled = false;
		let storageError: string | undefined;
		const listener: Listener = {
			send(key, data) {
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
		if (signal.aborted || cancelled) return "cancelled";
		if (Array.isArray(item) || item.type !== "playlist") throw new Error("Expected a single playlist");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.downloadLocation = output.directory;
		settings.maxBitrate = format;
		settings.executeCommand = "";
		settings.logErrors = false;
		settings.logSearched = false;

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
		if (cancelled || item.isCanceled) return "cancelled";
		if (storageError) throw Object.assign(new Error("Storage exhausted"), { code: storageError });

		// A rejected fallback lookup can drain the engine queue without incrementing
		// either counter. Every remaining playlist entry is a failure after settlement.
		const failedTracks = Math.max(item.failed, item.size - item.downloaded);
		return { successfulTracks: item.downloaded, failedTracks };
	};
}
