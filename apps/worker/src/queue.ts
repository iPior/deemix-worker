import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	errorMessages, JobSummarySchema, type CreateJob, type Job, type JobEvent, type JobSummary, type QueuedJob,
} from "@deemix-worker/protocol";
import { JobFiles, JobStorage, storageFull, type JobOutput } from "./files.js";
import type { JobRepository } from "./jobs.js";

export type JobRunner = (
	job: Readonly<QueuedJob>, signal: AbortSignal, progress: (percent: number) => void, output: JobOutput
) => Promise<JobSummary | "cancelled">;

export const mockRunner: JobRunner = async (_job, signal, progress, output) => {
	for (const percent of [25, 50, 75, 100]) {
		await setTimeout(500, undefined, { signal });
		if (percent === 50 || percent === 100) {
			const path = join(output.directory, `track-${percent / 50}.bin`);
			await writeFile(path, Buffer.alloc(512 * 1024, percent), { flag: "wx", signal });
			output.complete(path);
		}
		progress(percent);
	}
	return { successfulTracks: 2, failedTracks: 0 };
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
	private readonly terminal = new Map<string, number>();
	private readonly files = new Map<string, JobFiles>();
	private readonly storage: JobStorage;
	private readonly sweep: NodeJS.Timeout;
	private readonly streams = new Map<string, JobEvents>();
	private active?: { jobId: string; controller: AbortController; done: Promise<Job> };
	private stopped = false;

	constructor(
		private readonly jobs: JobRepository, private readonly runner: JobRunner,
		dataDir?: string, private readonly ttlSeconds = 86400,
	) {
		this.storage = new JobStorage(dataDir);
		this.sweep = setInterval(() => {
			for (const id of this.terminal.keys()) this.cleanup(id);
		}, Math.min(ttlSeconds * 1000, 60_000)).unref();
	}

	output(jobId: string) {
		return this.files.get(jobId);
	}

	// All decisions about expiry, eviction and removal are synchronous with reader reservations.
	cleanup(jobId: string, remove = false) {
		const ended = this.terminal.get(jobId);
		const files = this.files.get(jobId);
		if (ended === undefined || !files || files.readers) return false;
		const expired = Date.now() - ended >= this.ttlSeconds * 1000;
		if (!expired && !files.allAcknowledged) return false;
		if (!files.removePayload()) return false;
		if (remove || expired) {
			this.terminal.delete(jobId);
			this.streams.delete(jobId);
			this.files.delete(jobId);
			this.jobs.delete(jobId);
		}
		return true;
	}

	submit(request: CreateJob) {
		if (this.stopped) return;
		if (this.streams.size >= 100) {
			if (![...this.terminal.keys()].some(id => this.cleanup(id, true))) return;
		}
		const job: QueuedJob = {
			...request, jobId: randomUUID(), createdAt: new Date().toISOString(), status: "queued",
		};
		const events = new JobEvents();
		this.streams.set(job.jobId, events);
		this.files.set(job.jobId, new JobFiles(this.storage, job.jobId));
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
		clearInterval(this.sweep);
		for (const job of this.pending.splice(0)) this.finish(job, "cancelled");
		this.active?.controller.abort();
		await this.active?.done;
		this.storage.close();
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
		const files = this.files.get(job.jobId)!;
		let accepting = true;
		let pending = Promise.resolve();
		let failed = false;
		let full = false;
		function recordFailure(error: unknown) {
			failed = true;
			full ||= storageFull(error);
		}
		const output: JobOutput = {
			get directory() {
				if (!accepting || signal.aborted) throw new Error("Inactive job");
				return files.createDirectory();
			},
			complete(path) {
				if (!accepting || signal.aborted) return;
				// Deemix listeners are synchronous. Drain completed tracks in order before finishing.
				pending = pending.then(async () => {
					if (signal.aborted) return;
					const entry = await files.register(path, signal);
					if (entry) events.publish(job.jobId, { type: "fileReady", data: entry });
				}).catch(recordFailure);
			},
		};
		try {
			result = await this.runner(job, signal, percent => {
				if (!accepting || signal.aborted || !Number.isFinite(percent) || percent < 0 || percent > 100 || percent <= last) return;
				last = percent;
				events.publish(job.jobId, { type: "trackProgress", data: { percent } });
			}, output);
		} catch (error) {
			recordFailure(error);
		}
		accepting = false;
		await pending;
		if (signal.aborted || result === "cancelled") return this.finish(job, "cancelled");
		return this.finish(job, failed ? undefined : result, full);
	}

	private finish(job: QueuedJob, result?: JobSummary | "cancelled", full = false): Job {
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
				const code = full ? "INSUFFICIENT_STORAGE" : "INTERNAL_ERROR";
				const error = { code, message: errorMessages[code] } as const;
				snapshot = { ...job, status: "failed", error };
				event = { type: "jobFailed", data: error };
			}
		}
		this.jobs.save(snapshot);
		this.terminal.set(job.jobId, Date.now());
		this.cleanup(job.jobId);
		this.streams.get(job.jobId)!.publish(job.jobId, event);
		return snapshot;
	}
}
