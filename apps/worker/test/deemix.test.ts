import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { JobEventSchema, JobSchema, type Bitrate } from "@deemix-worker/protocol";
import { Collection, DEFAULT_SETTINGS, Downloader, type Settings } from "deemix";
import { Deezer, TrackFormats } from "deezer-sdk";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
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
	const runner = createDeemixRunner(session, generate);
	const root = mkdtempSync(join(tmpdir(), "adapter-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const jobs = new InMemoryJobRepository();
	const queue = new JobQueue(jobs, runner, root);
	onTestFinished(() => queue.stop());
	const after = vi.spyOn(Downloader.prototype, "afterDownloadCollection").mockResolvedValue();
	const download = vi.spyOn(Downloader.prototype, "download");
	return { root, session, queue, jobs, generate, after, download };
}

test("real Downloader bridges aggregate progress and partial counts with isolated per-job settings", async () => {
	const { root, session, queue, jobs, generate, download, after } = fixture();
	const defaults = structuredClone(DEFAULT_SETTINGS);
	const settings: Settings[] = [];
	const secret = randomUUID();
	download.mockImplementation(async function (this: Downloader, { trackAPI }) {
		if (trackAPI.id === 2) throw new Error("/private/" + secret);
		const path = join(this.settings.downloadLocation, "song.mp3");
		writeFileSync(path, "fixture");
		this.listener.send("updateQueue", { downloaded: true, downloadPath: path });
		this.listener.send("updateQueue", { downloaded: true, downloadPath: path });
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
		const directory = settings.at(-1)!.downloadLocation;
		expect(basename(directory)).toBe(jobId);
		expect(relative(root, directory)).not.toMatch(/^\.\./);
		expect(existsSync(directory)).toBe(true);
		expect(settings.at(-1)).toMatchObject({
			maxBitrate: formats[bitrate], executeCommand: "", logErrors: false,
		});
		const summary = { successfulTracks: 1, failedTracks: 1 };
		expect(JobSchema.parse(jobs.get(jobId))).toMatchObject({ summary });
		const history = queue.events(jobId)!.history.map(event => JobEventSchema.parse(event));
		expect(history.map(event => event.type)).toEqual(["jobQueued", "jobStarted", "trackProgress", "fileReady", "jobFinished"]);
		expect(history[2]?.data).toEqual({ percent: 50 });
		expect(history[3]?.data).toMatchObject({ relativePath: "song.mp3", size: 7 });
		expect(history[4]?.data).toEqual(summary);
		expect(JSON.stringify(history)).not.toContain(root);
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

test.each([
	{ ids: [1], summary: null },
	{ ids: [1, 1], summary: null },
	{ ids: [1, 2], summary: { successfulTracks: 1, failedTracks: 1 } },
	{ ids: [2, 1, 0], summary: { successfulTracks: 1, failedTracks: 2 } },
	{ ids: [], summary: { successfulTracks: 0, failedTracks: 0 } },
])("accounts for rejected fallback lookups when settling playlist $ids", async ({ ids, summary }) => {
	const realDownload = Downloader.prototype.download;
	const { session, queue, jobs, generate, download } = fixture();
	const tracks = ids.map(id => ({ id, artist: { name: "artist" } }));
	generate.mockResolvedValueOnce(new Collection({
		type: "playlist", id: 1, size: tracks.length, collection: { tracks },
	}));
	const lookup = vi.spyOn(session.gw, "get_track_with_fallback").mockRejectedValue(new Error("private"));
	download.mockImplementation(async function (this: Downloader, data) {
		if (data.trackAPI.id === 2) {
			this.downloadObject.downloaded++;
			return {};
		}
		// Deemix treats ID 0 as unavailable and an unencoded track as eligible for fallback.
		type Track = NonNullable<Parameters<Downloader["download"]>[1]>;
		const unencoded: Partial<Track> = { MD5: 0, fallbackID: 42, async parseData(this: Track) { return this; } };
		return realDownload.call(this, data, unencoded as Track);
	});

	const { jobId } = queue.submit({ url, bitrate: "320" })!;
	await vi.waitFor(() => expect(jobs.get(jobId)?.status).not.toBe("running"));
	expect(lookup).toHaveBeenCalledTimes(ids.filter(id => id === 1).length);
	const job = JobSchema.parse(jobs.get(jobId));
	const terminal = JobEventSchema.parse(queue.events(jobId)!.history.at(-1));
	if (summary) {
		expect(job).toMatchObject({ status: "completed", summary });
		expect(terminal).toMatchObject({ type: "jobFinished", data: summary });
	} else {
		expect(job).toMatchObject({ status: "failed", error: { code: "INTERNAL_ERROR" } });
		expect(terminal).toMatchObject({ type: "jobFailed", data: { code: "INTERNAL_ERROR" } });
	}
});

test("rejects out-of-job completion notifications without publishing the engine path", async () => {
	const { root, queue, jobs, download } = fixture();
	const path = join(root, randomUUID());
	writeFileSync(path, "unrelated");
	download.mockImplementation(async function (this: Downloader) {
		this.listener.send("updateQueue", { downloaded: true, downloadPath: path });
		this.downloadObject.downloaded++;
		return {};
	});
	const { jobId } = queue.submit({ url, bitrate: "320" })!;
	await vi.waitFor(() => expect(jobs.get(jobId)?.status).toBe("failed"));
	const events = queue.events(jobId)!.history;
	expect(events.some(event => event.type === "fileReady")).toBe(false);
	expect(JSON.stringify(events)).not.toContain(path);
	expect(existsSync(path)).toBe(true);
});

test("recognizes a disk error caught by the engine without publishing its message", async () => {
	const { queue, jobs, download } = fixture();
	const secret = randomUUID();
	download.mockRejectedValue(Object.assign(new Error("ENOSPC: write /" + secret), { code: "ENOSPC" }));
	const { jobId } = queue.submit({ url, bitrate: "128" })!;
	await vi.waitFor(() => expect(jobs.get(jobId)?.status).toBe("failed"));
	const events = queue.events(jobId)!.history;
	expect(events.at(-1)?.data).toMatchObject({ code: "INSUFFICIENT_STORAGE" });
	expect(JSON.stringify(events)).not.toContain(secret);
});

test("adapter drops private provider diagnostics before they reach a runner caller", async () => {
	const secret = randomUUID();
	const runner = createDeemixRunner(new Deezer(), async () => {
		throw Object.assign(new Error("https://provider.test/?" + secret), { body: secret });
	});
	const result = await runner(
		{ jobId: randomUUID(), createdAt: new Date().toISOString(), status: "queued", url, bitrate: "128" },
		new AbortController().signal, vi.fn(), { directory: "", complete: vi.fn(), track: vi.fn() }
	).catch(error => error);
	expect(result).toBeInstanceOf(Error);
	expect(result.stack + JSON.stringify(result)).not.toContain(secret);
});
