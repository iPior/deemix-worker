import { expect, test } from "vitest";
import { CreateJobSchema, JobSchema, JobParamsSchema } from "./index.js";
import { error, jobId, request, timestamp } from "./fixtures.js";

test.each(["128", "320", "flac"])("accepts bitrate %s", (bitrate) => {
	const body = { url: "https://deezer.com/fr/playlist/42/", bitrate };
	expect(CreateJobSchema.parse(body)).toEqual(body);
});

test.each([
	{ output: "/tmp" }, { downloadLocation: "Music" }, { arl: "secret" },
	{ bitrate: 320 }, { bitrate: "lossless" }, { bitrate: undefined },
	{ url: "http://www.deezer.com/playlist/42" },
	{ url: "https://www.deezer.com.example.org/playlist/42" },
	{ url: "https://user@deezer.com/playlist/42" },
	{ url: "https://deezer.page.link/example" },
	{ url: "https://deezer.com/track/42" },
	{ url: "https://deezer.com/playlist/42?redirect=example" },
	{ url: "https://deezer.com/playlist/42/../1" },
	{ url: "https://deezer.com/playlist/abc" },
])("rejects invalid submission %j", (fields) => {
	expect(CreateJobSchema.safeParse({ ...request, ...fields }).success).toBe(false);
});

const job = { ...request, jobId, createdAt: timestamp };

test("validates status-specific snapshots including partial success", () => {
	const summary = { successfulTracks: 3, failedTracks: 1 };
	for (const state of [
		{ status: "queued" }, { status: "running" }, { status: "cancelled" },
		{ status: "completed", summary }, { status: "failed", error },
	]) {
		const snapshot = { ...job, ...state };
		expect(JobSchema.parse(snapshot)).toEqual(snapshot);
	}
});

test.each([
	{ status: "finished" }, { status: "failed" }, { status: "completed" },
	{ status: "cancelled", error }, { status: "running", createdAt: "yesterday" },
	{ status: "completed", summary: { successfulTracks: 1, failedTracks: -1 } },
])("rejects inconsistent snapshots %j", (state) => {
	expect(JobSchema.safeParse({ ...job, ...state }).success).toBe(false);
});

test("requires a UUID for job routes", () => {
	expect(JobParamsSchema.safeParse({ jobId: "../other" }).success).toBe(false);
});
