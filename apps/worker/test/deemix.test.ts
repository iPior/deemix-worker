import { randomUUID } from "node:crypto";
import { JobEventSchema, JobSchema, type Bitrate } from "@deemix-worker/protocol";
import { Collection, DEFAULT_SETTINGS, Downloader, type Settings } from "deemix";
import { Deezer, TrackFormats } from "deezer-sdk";
import { afterEach, expect, test, vi } from "vitest";
import { createDeemixRunner } from "../src/deemix.js";
import { InMemoryJobRepository } from "../src/jobs.js";
import { JobQueue } from "../src/queue.js";

afterEach(() => vi.restoreAllMocks());

const url = "https://deezer.com/playlist/1";

function fixture() {
	const session = new Deezer();
	const generate = vi.fn(async (_session, _url, bitrate) => new Collection({
		type: "playlist", id: 1, bitrate, size: 2,
		collection: { tracks: [1, 2].map(id => ({ id, artist: { name: "artist" } })) },
	}));
	const runner = createDeemixRunner(session, id => "/fixture/" + id, generate);
	const jobs = new InMemoryJobRepository();
	const queue = new JobQueue(jobs, runner);
	const after = vi.spyOn(Downloader.prototype, "afterDownloadCollection").mockResolvedValue();
	const download = vi.spyOn(Downloader.prototype, "download");
	return { session, queue, jobs, generate, after, download };
}

test("real Downloader bridges aggregate progress and partial counts with isolated per-job settings", async () => {
	const { session, queue, jobs, generate, download, after } = fixture();
	const defaults = structuredClone(DEFAULT_SETTINGS);
	const settings: Settings[] = [];
	const secret = randomUUID();
	download.mockImplementation(async function (this: Downloader, { trackAPI }) {
		if (trackAPI.id === 2) throw new Error("/private/" + secret);
		this.listener.send("updateQueue", { downloaded: true, downloadPath: "/private/" + secret });
		this.downloadObject.downloaded++;
		return {};
	});
	after.mockImplementation(async function (this: Downloader) {
		settings.push(this.settings);
		this.settings.tags.title = false;
	});
	const formats: Record<Bitrate, number> = {
		"128": TrackFormats.MP3_128, "320": TrackFormats.MP3_320, flac: TrackFormats.FLAC,
	};
	for (const bitrate of Object.keys(formats) as Bitrate[]) {
		const { jobId } = queue.submit({ url, bitrate })!;
		await vi.waitFor(() => expect(jobs.get(jobId)?.status).toBe("completed"));
		expect(generate).toHaveBeenLastCalledWith(session, url, formats[bitrate], {}, expect.any(Object));
		expect(settings.at(-1)).toMatchObject({
			downloadLocation: "/fixture/" + jobId, maxBitrate: formats[bitrate], executeCommand: "", logErrors: false,
		});
		const summary = { successfulTracks: 1, failedTracks: 1 };
		expect(JobSchema.parse(jobs.get(jobId))).toMatchObject({ summary });
		const history = queue.events(jobId)!.history.map(event => JobEventSchema.parse(event));
		expect(history.map(event => event.type)).toEqual(["jobQueued", "jobStarted", "trackProgress", "jobFinished"]);
		expect(history[2]?.data).toEqual({ percent: 50 });
		expect(history[3]?.data).toEqual(summary);
		expect(JSON.stringify(history)).not.toContain(secret);
	}
	expect(new Set(settings.map(s => s.tags)).size).toBe(3);
	expect(DEFAULT_SETTINGS).toEqual(defaults);
});

test("currentItemCancelled wins over the real finishDownload callback and late progress", async () => {
	const { queue, jobs, download, after } = fixture();
	download.mockResolvedValue({});
	const keys: string[] = [];
	after.mockImplementation(async function (this: Downloader) {
		const send = this.listener.send;
		this.listener.send = (key, data) => {
			keys.push(key);
			send(key, data);
			if (key === "currentItemCancelled") send("updateQueue", { progress: 95 });
		};
		this.downloadObject.isCanceled = true;
	});
	const { jobId } = queue.submit({ url, bitrate: "320" })!;
	await vi.waitFor(() => expect(keys).toContain("finishDownload"));
	expect(keys).toContain("currentItemCancelled");
	expect(jobs.get(jobId)?.status).toBe("cancelled");
	expect(queue.events(jobId)!.history.map(e => e.type)).toEqual(["jobQueued", "jobStarted", "jobCancelled"]);
});

test("active cancellation sets the engine flag, including during playlist resolution", async () => {
	const { queue, download, after } = fixture();
	download.mockResolvedValue({});
	const a = queue.submit({ url, bitrate: "128" })!;
	await queue.cancel(a.jobId);
	expect(download).not.toHaveBeenCalled();
	let cancelled = false;
	after.mockImplementation(async function (this: Downloader) {
		void queue.cancel(b.jobId);
		cancelled = this.downloadObject.isCanceled;
	});
	const b = queue.submit({ url, bitrate: "128" })!;
	await vi.waitFor(() => expect(after).toHaveBeenCalled());
	expect(cancelled).toBe(true);
});
