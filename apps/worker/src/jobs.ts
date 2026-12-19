import type { Job } from "@deemix-worker/protocol";

export interface JobRepository {
	save(job: Job): void;
	delete(jobId: string): void;
	get(jobId: string): Job | undefined;
}

export class InMemoryJobRepository implements JobRepository {
	private readonly jobs = new Map<string, Job>();

	save(job: Job) {
		this.jobs.set(job.jobId, structuredClone(job));
	}

	delete(jobId: string) {
		this.jobs.delete(jobId);
	}

	get(jobId: string) {
		return structuredClone(this.jobs.get(jobId));
	}
}
