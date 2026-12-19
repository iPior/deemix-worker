import { z } from "zod";
import { ProtocolErrorSchema } from "./errors.js";
import { FileEntrySchema } from "./files.js";
import { JobSummarySchema } from "./jobs.js";
import { EventIdSchema, JobIdSchema, TimestampSchema } from "./primitives.js";

const envelope = z.strictObject({
	version: z.literal(1),
	id: EventIdSchema,
	jobId: JobIdSchema,
	timestamp: TimestampSchema,
});

const empty = z.strictObject({});

export const JobEventSchema = z.discriminatedUnion("type", [
	envelope.extend({ type: z.literal("jobQueued"), data: empty }),
	envelope.extend({
		type: z.literal("jobStarted"),
		data: z.strictObject({ totalTracks: z.int().nonnegative().optional() }),
	}),
	envelope.extend({
		type: z.literal("trackProgress"),
		data: z.strictObject({
			percent: z.number().min(0).max(100),
			trackIndex: z.int().nonnegative().optional(),
		}),
	}),
	envelope.extend({
		type: z.literal("fileReady"),
		data: FileEntrySchema.extend({ status: z.literal("ready") }),
	}),
	envelope.extend({ type: z.literal("jobFinished"), data: JobSummarySchema }),
	envelope.extend({ type: z.literal("jobFailed"), data: ProtocolErrorSchema }),
	envelope.extend({ type: z.literal("jobCancelled"), data: empty }),
]);

export type JobEvent = z.infer<typeof JobEventSchema>;
