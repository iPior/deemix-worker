import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	errorMessages, JobSummarySchema, type CreateJob, type Job, type JobEvent, type JobSummary, type QueuedJob,
} from "@deemix-worker/protocol";
import { JobFiles, JobStorage, storageFull, type JobOutput } from "./files.js";
import { JobStore, type JobRecord } from "./store.js";
import type { JobRepository } from "./jobs.js";

export type JobRunner = (
	job: Readonly<QueuedJob>, signal: AbortSignal, progress: (percent: number) => void, output: JobOutput
) => Promise<JobSummary | "cancelled">;

export const mockRunner: JobRunner = async (_job, signal, progress, output) => {
	for (const percent of [25, 50, 75, 100]) {
		await setTimeout(500, undefined, { signal });
		if (percent === 50 || percent === 100) {
			const path = join(output.directory, `track-${percent / 50}.bin`);
			const file = await open(path, "wx");
			try {
				output.track(path);
				await file.writeFile(Buffer.alloc(512 * 1024, percent), { signal });
			} finally {
				await file.close();
			}
			output.complete(path);
		}
		progress(percent);
	}
	return { successfulTracks: 2, failedTracks: 0 };
};

type Update<T = JobEvent> = T extends JobEvent ? Pick<T, "type" | "data"> : never;
type Listener = (event: JobEvent) => void;

class JobState {
	readonly files: JobFiles;
	expired = false;
	private readonly listeners = new Map<Listener, () => void>();
	private closed = false;

	constructor(
		readonly record: JobRecord,
		storage: JobStorage,
		private readonly jobs: JobRepository,
		private readonly store?: JobStore,
	) {
		this.files = new JobFiles(storage, record, patch => this.commit(patch));
	}

	get history() {
		return this.record.history;
	}

	// Replay and subscribe in one synchronous turn. IDs start at one.
	subscribe(after: number, send: Listener, close: () => void) {
		for (const event of this.history.slice(after)) send(event);
		if (this.closed || this.record.terminalOrder) {
			close();
			return;
		}
		this.listeners.set(send, close);
		return () => this.listeners.delete(send);
	}

	close() {
		this.closed = true;
		for (const close of this.listeners.values()) close();
		this.listeners.clear();
	}

	commit(patch: Partial<JobRecord>, victim?: string) {
		this.store?.save({ ...this.record, ...patch }, victim);
		Object.assign(this.record, patch);
		if (patch.job) this.jobs.save(patch.job);
	}

	publish(update: Update, patch: Partial<JobRecord> = {}, victim?: string) {
		const event: JobEvent = {
			version: 1, id: this.history.length + 1, jobId: this.record.job.jobId, timestamp: new Date().toISOString(), ...update,
		};
		this.commit({ ...patch, history: [...this.history, event] }, victim);
		for (const listener of this.listeners.keys()) listener(event);
		if (this.record.terminalOrder) this.close();
	}
}

export class JobQueue {
	private readonly pending: QueuedJob[] = [];
	private readonly deadlines = new Map<string, number>();
	private readonly storage: JobStorage;
	private readonly store?: JobStore;
	private readonly sweep: NodeJS.Timeout;
	private readonly states = new Map<string, JobState>();
	private active?: { jobId: string; controller: AbortController; done: Promise<Job> };
	private stopped = false;
	private terminalOrder = 0;

	constructor(
		private readonly jobs: JobRepository, private readonly runner: JobRunner,
		dataDir?: string, private readonly ttlSeconds = 86400, autoStart = true, provider = false,
	) {
		if (dataDir !== undefined) this.store = new JobStore(dataDir, provider);
		try {
			this.storage = new JobStorage(this.store?.root);
			this.restore(this.store?.load() ?? []);
		} catch (error) {
			this.store?.close();
			throw error;
		}
		this.sweep = setInterval(() => {
			for (const id of this.deadlines.keys()) this.cleanup(id);
		}, Math.min(ttlSeconds * 1000, 60_000)).unref();
		if (autoStart) this.advance();
	}

	private restore(records: JobRecord[]) {
		let interrupted: QueuedJob | undefined;
		for (const record of records) {
			const { job } = record;
			this.jobs.save(job);
			this.states.set(job.jobId, new JobState(record, this.storage, this.jobs, this.store));
			if (job.status === "queued") this.pending.push(job);
			if (job.status === "running") interrupted = { ...job, status: "queued" };
		}
		const terminal = records.filter(record => record.terminalOrder)
			.sort((a, b) => a.terminalOrder! - b.terminalOrder!);
		for (const record of terminal) {
			this.terminalOrder = record.terminalOrder!;
			const state = this.states.get(record.job.jobId)!;
			// A shorter retention policy also applies to restored jobs. Persist it
			// before serving so a later increase cannot resurrect expired files.
			if (!record.deleting && (record.ttlSeconds === undefined || record.ttlSeconds > this.ttlSeconds)) {
				state.commit({ ttlSeconds: this.ttlSeconds });
			}
			this.retainTerminal(state);
		}
		if (interrupted) this.finish(interrupted);
	}

	private retainTerminal(state: JobState) {
		const { job, ttlSeconds } = state.record;
		const ended = Date.parse(state.history.at(-1)!.timestamp);
		this.deadlines.set(job.jobId, ended + (ttlSeconds ?? this.ttlSeconds) * 1000);
		this.cleanup(job.jobId);
	}

	// Access expires at the terminal deadline, independently of the sweep,
	// database availability and reader reservations. Never undo an observed
	// expiry if the clock moves backwards while cleanup is pending.
	private expired(state: JobState) {
		const id = state.record.job.jobId;
		const deadline = this.deadlines.get(id);
		if (!state.expired && (state.record.deleting || (deadline !== undefined && Date.now() >= deadline))) {
			state.expired = true;
			this.jobs.delete(id);
		}
		return state.expired;
	}

	private visible(jobId: string) {
		const state = this.states.get(jobId);
		if (state && !this.expired(state)) return state;
	}

	get(jobId: string) {
		if (this.visible(jobId)) return this.jobs.get(jobId);
	}

	output(jobId: string) {
		return this.visible(jobId)?.files;
	}

	remove(jobId: string) {
		const state = this.states.get(jobId);
		if (!state || state.expired || state.record.deleting) return;
		// An existing transfer reserves the payload against explicit DELETE.
		if (state.files.readers) return false;
		if (!this.expired(state)) return this.cleanup(jobId, true);
	}

	acknowledge(jobId: string, fileId: string) {
		const state = this.states.get(jobId)!;
		const file = state.files.get(fileId);
		if (!file) return false;
		if (file.entry.status === "ready") {
			const files = state.record.files.map(item => item === file
				? { ...item, entry: { ...item.entry, status: "acknowledged" as const } } : item);
			state.commit({ files });
		}
		this.cleanup(jobId);
		return true;
	}

	private forget(jobId: string) {
		this.jobs.delete(jobId);
		this.deadlines.delete(jobId);
		this.states.delete(jobId);
	}

	// Physical expiry cleanup requires a durable marker, even after the
	// public deadline has elapsed. Failed writes are retried by the sweep.
	private retire(state: JobState) {
		if (!state.record.deleting) state.commit({ deleting: true });
		this.jobs.delete(state.record.job.jobId);
	}

	cleanup(jobId: string, remove = false) {
		const state = this.states.get(jobId);
		if (!this.deadlines.has(jobId) || !state || (remove && state.files.readers)) return false;
		const expired = this.expired(state);
		if (!expired && !state.files.allAcknowledged) return false;
		try {
			if (expired) this.retire(state);
			if (state.files.readers) return false;
			const removed = state.files.removePayload();
			if (!removed) return false;
			if (removed === "retained") {
				// An acknowledged job can relinquish its public metadata while
				// unknown descendants stay untouched and cleanup remains retryable.
				if (remove) this.retire(state);
				return remove;
			}
			if (remove || expired) {
				this.store?.delete(jobId);
				this.forget(jobId);
			} else if (state.record.directory) {
				state.commit({ directory: undefined });
			}
			return true;
		} catch (error) {
			if (remove) throw error;
			// Leave metadata in place for the next sweep or startup.
			return false;
		}
	}

	private evictionCandidate() {
		for (const id of this.deadlines.keys()) {
			const state = this.states.get(id)!;
			if (state.files.readers || !state.files.allAcknowledged) continue;
			if (this.expired(state)) this.retire(state);
			if (state.files.removePayload() === true) return id;
		}
	}

	submit(request: CreateJob) {
		if (this.stopped) return;
		const full = this.states.size >= 100;
		const victim = full ? this.evictionCandidate() : undefined;
		if (full && !victim) return;
		const job: QueuedJob = {
			...request, jobId: randomUUID(), createdAt: new Date().toISOString(), status: "queued",
		};
		const state = new JobState({ job, history: [], files: [] }, this.storage, this.jobs, this.store);
		state.publish({ type: "jobQueued", data: {} }, { job }, victim);
		if (victim) this.forget(victim);
		this.states.set(job.jobId, state);
		this.pending.push(job);
		this.advance();
		return job;
	}

	events(jobId: string) {
		return this.visible(jobId);
	}

	cancel(jobId: string) {
		if (this.active?.jobId === jobId) {
			this.active.controller.abort();
			return this.active.done;
		}
		const index = this.pending.findIndex(job => job.jobId === jobId);
		if (index < 0) return this.get(jobId);
		const result = this.finish(this.pending[index]!, "cancelled");
		this.pending.splice(index, 1);
		return result;
	}

	async stop(transfersDrained?: Promise<void>) {
		this.stopped = true;
		clearInterval(this.sweep);
		if (!this.store) {
			for (const job of this.pending.splice(0)) this.finish(job, "cancelled");
		}
		this.active?.controller.abort(this.store ? "shutdown" : undefined);
		try {
			await this.active?.done;
		} finally {
			for (const state of this.states.values()) state.close();
			await transfersDrained;
			this.storage.close();
			this.store?.close();
		}
	}

	private pause() {
		// The last committed snapshot remains authoritative until recovery.
		this.stopped = true;
		this.active = undefined;
		for (const state of this.states.values()) state.close();
	}

	advance() {
		if (this.stopped || this.active) return;
		const job = this.pending[0];
		if (!job) return;
		const state = this.states.get(job.jobId)!;
		try {
			state.publish({ type: "jobStarted", data: {} }, { job: { ...job, status: "running" } });
		} catch {
			// A failed start must leave the job queued and cancellable.
			this.pause();
			return;
		}
		this.pending.shift();
		const controller = new AbortController();
		const done = this.run(job, state, controller.signal);
		this.active = { jobId: job.jobId, controller, done };
		void done.then(() => {
			this.active = undefined;
			this.advance();
		}, () => this.pause());
	}

	private async run(job: QueuedJob, state: JobState, signal: AbortSignal) {
		let last = -1;
		let result: JobSummary | "cancelled" | undefined;
		const files = state.files;
		let accepting = true;
		let pending = Promise.resolve();
		let failed = false;
		let full = false;
		function recordFailure(error: unknown) {
			failed = true;
			if (storageFull(error) && error instanceof Error) {
				full = true;
				try {
					files.trackIncomplete(error);
				} catch {
					// Keep unverified partial data for manual recovery.
				}
			}
		}
		const output: JobOutput = {
			get directory() {
				if (!accepting || signal.aborted) throw new Error("Inactive job");
				return files.createDirectory();
			},
			track(path) {
				if (!accepting || signal.aborted) throw new Error("Inactive job");
				files.track(path);
			},
			drain: () => pending,
			complete(path, lifetime, inspect) {
				if (!accepting || signal.aborted) return;
				try {
					files.track(path);
				} catch (error) {
					recordFailure(error);
					return;
				}
				// Deemix listeners are synchronous. Drain completed tracks in order before finishing.
				pending = pending.then(async () => {
					const active = lifetime ? AbortSignal.any([signal, lifetime]) : signal;
					if (active.aborted) return;
					const file = await files.register(path, active, inspect);
					if (file && !active.aborted) {
						state.publish({ type: "fileReady", data: file.entry }, { files: [...state.record.files, file] });
					}
				}).catch(recordFailure);
			},
		};
		try {
			result = await this.runner(job, signal, percent => {
				if (!accepting || signal.aborted || !Number.isFinite(percent) || percent < 0 || percent > 100 || percent <= last) return;
				last = percent;
				state.publish({ type: "trackProgress", data: { percent } });
			}, output);
		} catch (error) {
			recordFailure(error);
		}
		accepting = false;
		await pending;
		if (signal.reason === "shutdown") return this.finish(job);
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
		const state = this.states.get(job.jobId)!;
		state.publish(event, { job: snapshot, terminalOrder: ++this.terminalOrder, ttlSeconds: this.ttlSeconds });
		this.retainTerminal(state);
		return snapshot;
	}
}
