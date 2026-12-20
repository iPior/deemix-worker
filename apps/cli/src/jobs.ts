import {
	FileAckSchema, FileManifestSchema, JobSchema, type FileEntry, type Job, type JobEvent,
} from "@deemix-worker/protocol";
import { watch } from "./events.js";
import { save } from "./files.js";
import { check, CliError, retry, Transient, type WorkerApi } from "./http.js";

async function snapshot(api: WorkerApi, jobId: string) {
	const job = await api.json("/" + jobId, JobSchema);
	check(job.jobId === jobId);
	return job;
}

function sameEntry(a: FileEntry, b: FileEntry) {
	return a.fileId === b.fileId && a.relativePath === b.relativePath && a.sha256 === b.sha256 && a.size === b.size;
}

export async function follow(api: WorkerApi, root: string, initial: Job | string, report: (line: string, progress?: boolean) => void) {
	let job = typeof initial === "string" ? await snapshot(api, initial) : initial;
	const { jobId } = job;
	const path = "/" + jobId;
	const verified = new Map<string, { file: FileEntry; guard: () => void }>();

	async function reconcile(ready?: FileEntry, recheck = false) {
		const manifest = await api.json(path + "/files", FileManifestSchema);
		check(manifest.jobId === jobId);
		for (const file of manifest.files) api.checkReference(file.fileId, file.relativePath);
		const entries = new Map(manifest.files.map(file => [file.fileId, file]));
		check(entries.size === manifest.files.length && new Set(manifest.files.map(file => file.relativePath)).size === entries.size);
		for (const { file } of verified.values()) {
			const current = entries.get(file.fileId);
			check(current && sameEntry(file, current) && current.status === "acknowledged",
				"Worker manifest changed after acknowledgement.");
		}
		if (ready) {
			const current = entries.get(ready.fileId);
			check(current && sameEntry(ready, current), "Event and manifest disagree.");
		}
		for (const file of manifest.files) {
			if (verified.has(file.fileId) && !recheck) continue;
			const guard = await save(api, root, jobId, file);
			if (file.status === "ready" && !verified.has(file.fileId)) {
				const ack = await api.json(`${path}/files/${file.fileId}/ack`, FileAckSchema, { method: "POST", beforeSend: guard });
				check(ack.jobId === jobId && ack.fileId === file.fileId);
			}
			if (!verified.has(file.fileId)) report(`Verified ${file.fileId} (${file.size} bytes)`);
			verified.set(file.fileId, { file, guard });
		}
	}

	async function onEvent(event: JobEvent, gap: boolean) {
		if (gap) {
			report("Event gap, checking current manifest.");
			if (event.type !== "fileReady") await reconcile();
		}
		switch (event.type) {
			case "jobQueued": report("Queued"); break;
			case "jobStarted": report("Running"); break;
			case "trackProgress": {
				const { trackIndex, percent } = event.data;
				report(`${trackIndex === undefined ? "Progress" : "Track " + (trackIndex + 1)} ${percent}%`, true);
				break;
			}
			case "fileReady":
				api.checkReference(event.data.fileId, event.data.relativePath);
				report(`Ready ${event.data.fileId}`);
				await reconcile(event.data);
		}
	}

	if (job.status === "running" || job.status === "queued") {
		// Replayed fileReady events may already have been acknowledged by a previous client.
		if (typeof initial === "string") await reconcile();
		const terminal = await watch(api, jobId, onEvent);
		const current = await snapshot(api, jobId);
		check(current.url === job.url && current.bitrate === job.bitrate && current.createdAt === job.createdAt);
		check(
			(terminal.type === "jobFinished" && current.status === "completed" &&
				terminal.data.successfulTracks === current.summary.successfulTracks &&
				terminal.data.failedTracks === current.summary.failedTracks) ||
			(terminal.type === "jobCancelled" && current.status === "cancelled") ||
			(terminal.type === "jobFailed" && current.status === "failed" && terminal.data.code === current.error.code),
			"Terminal event and worker status disagree.",
		);
		job = current;
	}
	await reconcile(undefined, true);
	if (job.status === "failed") {
		report("Job failed. " + job.error.message);
		return 1;
	}
	if (job.status === "cancelled") {
		report("Job cancelled.");
		return 3;
	}
	check(job.status === "completed");
	const { successfulTracks, failedTracks } = job.summary;
	if (failedTracks) {
		report(`Partial success. ${successfulTracks} succeeded, ${failedTracks} failed.`);
		return 2;
	}
	check(!successfulTracks || verified.size, "Worker reported success without files.");
	await retry(api.signal, async () => {
		for (const { guard } of verified.values()) guard();
		try {
			const response = await api.request(path, "DELETE");
			check(response.status === 204);
		} catch (error) {
			const message = "Files verified. Worker cleanup failed.";
			if (error instanceof Transient) throw new Transient(message, error.retryAfter);
			throw new CliError(message);
		}
	});
	report(`Completed. Verified ${verified.size} files.`);
	return 0;
}
