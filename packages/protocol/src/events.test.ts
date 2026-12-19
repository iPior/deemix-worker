import { expect, test } from "vitest";
import { JobEventSchema, type JobEvent } from "./index.js";
import { error, file, jobId, timestamp } from "./fixtures.js";

const base = { version: 1, id: 1, jobId, timestamp } as const;
const events = [
	{ ...base, type: "jobQueued", data: {} },
	{ ...base, type: "jobStarted", data: { totalTracks: 2 } },
	{ ...base, type: "trackProgress", data: { percent: 50 } },
	{ ...base, type: "trackProgress", data: { percent: 100, trackIndex: 0 } },
	{ ...base, type: "fileReady", data: file },
	{ ...base, type: "jobFinished", data: { successfulTracks: 1, failedTracks: 1 } },
	{ ...base, type: "jobFailed", data: error },
	{ ...base, type: "jobCancelled", data: {} },
] satisfies JobEvent[];

test.each(events)("round-trips $type over JSON", (event) => {
	expect(JobEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
});

test.each([
	{ version: 2 }, { id: 0 }, { id: 1.5 }, { id: 2 ** 53 }, { jobId: "x" },
	{ timestamp: "noon" }, { type: "finishDownload" }, { stack: "trace" },
	{ type: "jobStarted", data: { totalTracks: -1 } },
	{ type: "trackProgress", data: { percent: 101 } },
	{ type: "trackProgress", data: { percent: -1 } },
	{ type: "fileReady", data: { ...file, status: "acknowledged" } },
	{ type: "jobFinished", data: {} }, { type: "jobFailed", data: file },
	{ type: "jobCancelled", data: { downloadPath: "/tmp" } },
])("rejects invalid event %j", (fields) => {
	const event = { ...base, type: "jobQueued", data: {}, ...fields };
	expect(JobEventSchema.safeParse(event).success).toBe(false);
});
