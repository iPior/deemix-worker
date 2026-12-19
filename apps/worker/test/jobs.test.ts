import { randomUUID } from "node:crypto";
import { QueuedJobSchema } from "@deemix-worker/protocol";
import { expect, test } from "vitest";
import { InMemoryJobRepository, type JobRepository } from "../src/jobs.js";

function queued() {
	return QueuedJobSchema.parse({
		jobId: randomUUID(),
		createdAt: "2026-12-19T12:00:00.000Z",
		status: "queued",
		bitrate: "flac",
		url: "https://www.deezer.com/playlist/123",
	});
}

test("updates one job independently and keeps new stores empty", () => {
	const jobs: JobRepository = new InMemoryJobRepository();
	const first = queued();
	const second = queued();
	jobs.save(first);
	expect(jobs.get(second.jobId)).toBeUndefined();
	jobs.save(second);
	jobs.save({ ...first, status: "running" });
	expect(jobs.get(first.jobId)).toEqual({ ...first, status: "running" });
	expect(jobs.get(second.jobId)).toEqual(second);
	const fresh: JobRepository = new InMemoryJobRepository();
	expect(fresh.get(first.jobId)).toBeUndefined();
});

test("isolates nested snapshots from mutations on save and retrieval", () => {
	const jobs: JobRepository = new InMemoryJobRepository();
	const job = {
		...queued(),
		status: "completed" as const,
		summary: { successfulTracks: 2, failedTracks: 1 },
	};
	jobs.save(job);
	job.summary.failedTracks = 99;
	const saved = jobs.get(job.jobId);
	if (saved?.status !== "completed") throw new Error("Missing completed job");
	expect(saved.summary.failedTracks).toBe(1);
	saved.summary.successfulTracks = 0;
	expect(jobs.get(job.jobId)).toMatchObject({ summary: { successfulTracks: 2 } });
});
