import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
	errorMessages, JobSummarySchema, type CreateJob, type Job, type JobEvent, type JobSummary, type QueuedJob,
} from "@deemix-worker/protocol";
import type { JobRepository } from "./jobs.js";

export type JobRunner = (
	job: Readonly<QueuedJob>, signal: AbortSignal, progress: (percent: number) => void
) => Promise<JobSummary | "cancelled">;

export const mockRunner: JobRunner = async (_job, signal, progress) => {
	for (const percent of [25, 50, 75, 100]) {
		await setTimeout(500, undefined, { signal });
		progress(percent);
	}
	return { successfulTracks: 1, failedTracks: 0 };
};

type Update<T = JobEvent> = T extends JobEvent ? Pick<T, "type" | "data"> : never;
type Listener = (event: JobEvent) => void;

class JobEvents {
	readonly history: JobEvent[] = [];
	private readonly listeners = new Set<Listener>();
	private ended = false;

	// Replay and subscribe in one synchronous turn. IDs start at one.
	subscribe(after: number, send: Listener, close: () => void) {
		for (const event of this.history.slice(after)) send(event);
		if (this.ended) {
			close();
			return;
		}
		const listener = (event: JobEvent) => {
			send(event);
			if (this.ended) close();
		};
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	publish(jobId: string, update: Update) {
		if (this.ended) return;
		const event: JobEvent = {
			version: 1, id: this.history.length + 1, jobId, timestamp: new Date().toISOString(), ...update,
		};
		this.history.push(event);
		this.ended = ["jobFinished", "jobFailed", "jobCancelled"].includes(event.type);
		for (const listener of this.listeners) listener(event);
		if (this.ended) this.listeners.clear();
	}
}

export class JobQueue {
	private readonly pending: QueuedJob[] = [];
	private readonly terminal: string[] = [];
	private readonly streams = new Map<string, JobEvents>();
	private active?: { jobId: string; controller: AbortController; done: Promise<Job> };
	private stopped = false;

	constructor(private readonly jobs: JobRepository, private readonly runner: JobRunner) {}

	submit(request: CreateJob) {
		if (this.stopped) return;
		if (this.streams.size >= 100) {
			const oldest = this.terminal.shift();
			if (!oldest) return;
			this.streams.delete(oldest);
			this.jobs.delete(oldest);
		}
		const job: QueuedJob = {
			...request, jobId: randomUUID(), createdAt: new Date().toISOString(), status: "queued",
		};
		const events = new JobEvents();
		this.streams.set(job.jobId, events);
		this.jobs.save(job);
		events.publish(job.jobId, { type: "jobQueued", data: {} });
		this.pending.push(job);
		this.advance();
		return job;
	}

	events(jobId: string) {
		return this.streams.get(jobId);
	}

	cancel(jobId: string) {
		if (this.active?.jobId === jobId) {
			this.active.controller.abort();
			return this.active.done;
		}
		const index = this.pending.findIndex(job => job.jobId === jobId);
		if (index < 0) return this.jobs.get(jobId);
		const [job] = this.pending.splice(index, 1);
		return this.finish(job!, "cancelled");
	}

	async stop() {
		this.stopped = true;
		for (const job of this.pending.splice(0)) this.finish(job, "cancelled");
		this.active?.controller.abort();
		await this.active?.done;
	}

	private advance() {
		if (this.stopped || this.active) return;
		const job = this.pending.shift();
		if (!job) return;
		const controller = new AbortController();
		const done = this.run(job, controller.signal).finally(() => {
			this.active = undefined;
			this.advance();
		});
		this.active = { jobId: job.jobId, controller, done };
	}

	private async run(job: QueuedJob, signal: AbortSignal) {
		const events = this.streams.get(job.jobId)!;
		this.jobs.save({ ...job, status: "running" });
		events.publish(job.jobId, { type: "jobStarted", data: {} });
		let last = -1;
		let result: JobSummary | "cancelled" | undefined;
		try {
			result = await this.runner(job, signal, percent => {
				if (signal.aborted || !Number.isFinite(percent) || percent < 0 || percent > 100 || percent <= last) return;
				last = percent;
				events.publish(job.jobId, { type: "trackProgress", data: { percent } });
			});
		} catch {
			// Never publish an engine exception.
		}
		return this.finish(job, signal.aborted ? "cancelled" : result);
	}

	private finish(job: QueuedJob, result?: JobSummary | "cancelled"): Job {
		let snapshot: Job;
		let event: Update;
		if (result === "cancelled") {
			snapshot = { ...job, status: "cancelled" };
			event = { type: "jobCancelled", data: {} };
		} else {
			const summary = JobSummarySchema.safeParse(result);
			if (summary.success && (summary.data.successfulTracks > 0 || summary.data.failedTracks === 0)) {
				snapshot = { ...job, status: "completed", summary: summary.data };
				event = { type: "jobFinished", data: summary.data };
			} else {
				const error = { code: "INTERNAL_ERROR", message: errorMessages.INTERNAL_ERROR } as const;
				snapshot = { ...job, status: "failed", error };
				event = { type: "jobFailed", data: error };
			}
		}
		this.jobs.save(snapshot);
		this.terminal.push(job.jobId);
		this.streams.get(job.jobId)!.publish(job.jobId, event);
		return snapshot;
	}
}
