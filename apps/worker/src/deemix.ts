import { DEFAULT_SETTINGS, Downloader, generateDownloadObject, type Listener } from "deemix";
import { TrackFormats, type Deezer } from "deezer-sdk";
import type { JobRunner } from "./queue.js";

const formats = {
	"128": TrackFormats.MP3_128,
	"320": TrackFormats.MP3_320,
	flac: TrackFormats.FLAC,
};

// Offline integration boundary. The service does not create a Deezer session.
export function createDeemixRunner(
	session: Deezer, outputFor: (jobId: string) => string, generate = generateDownloadObject
): JobRunner {
	return async (job, signal, progress) => {
		const format = formats[job.bitrate];
		let cancelled = false;
		const listener: Listener = {
			send(key, data) {
				if (key === "currentItemCancelled") cancelled = true;
				if (!cancelled && key === "updateQueue" && typeof data?.progress === "number") progress(data.progress);
			},
		};
		const item = await generate(session, job.url, format, {}, listener);
		if (signal.aborted || cancelled) return "cancelled";
		if (Array.isArray(item) || item.type !== "playlist") throw new Error("Expected a single playlist");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.downloadLocation = outputFor(job.jobId);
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
			if (!cancelled) throw error;
		} finally {
			signal.removeEventListener("abort", abort);
		}
		if (cancelled || item.isCanceled) return "cancelled";

		// A rejected fallback lookup can drain the engine queue without incrementing
		// either counter. Every remaining playlist entry is a failure after settlement.
		const failedTracks = Math.max(item.failed, item.size - item.downloaded);
		return { successfulTracks: item.downloaded, failedTracks };
	};
}
