import { z } from "zod";
import { ProtocolErrorSchema } from "./errors.js";
import { BitrateSchema, JobIdSchema, PlaylistUrlSchema, TimestampSchema } from "./primitives.js";

export const JobParamsSchema = z.strictObject({ jobId: JobIdSchema });

export const CreateJobSchema = z.strictObject({
	url: PlaylistUrlSchema,
	bitrate: BitrateSchema,
});

export const JobSummarySchema = z.strictObject({
	successfulTracks: z.int().nonnegative(),
	failedTracks: z.int().nonnegative(),
});

const snapshot = CreateJobSchema.extend({
	jobId: JobIdSchema,
	createdAt: TimestampSchema,
});

export const QueuedJobSchema = snapshot.extend({ status: z.literal("queued") });
export const CancelledJobSchema = snapshot.extend({ status: z.literal("cancelled") });

export const JobSchema = z.discriminatedUnion("status", [
	QueuedJobSchema,
	snapshot.extend({ status: z.literal("running") }),
	snapshot.extend({ status: z.literal("completed"), summary: JobSummarySchema }),
	snapshot.extend({ status: z.literal("failed"), error: ProtocolErrorSchema }),
	CancelledJobSchema,
]);

export type JobParams = z.infer<typeof JobParamsSchema>;
export type CreateJob = z.infer<typeof CreateJobSchema>;
export type JobSummary = z.infer<typeof JobSummarySchema>;
export type QueuedJob = z.infer<typeof QueuedJobSchema>;
export type CancelledJob = z.infer<typeof CancelledJobSchema>;
export type Job = z.infer<typeof JobSchema>;
export type JobStatus = Job["status"];
