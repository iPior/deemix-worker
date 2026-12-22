import { timingSafeEqual } from "node:crypto";
import {
	CreateJobSchema, errorMessages, FileParamsSchema, JobParamsSchema, type ErrorCode, type ProtocolError,
} from "@deemix-worker/protocol";
import rateLimit from "@fastify/rate-limit";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import { Transfers } from "./transfer.js";
import { JobQueue, type JobRunner } from "./queue.js";
import { InMemoryJobRepository, type JobRepository } from "./jobs.js";

const bodyLimit = 16 * 1024;

interface WorkerOptions {
	token: string;
	jobs?: JobRepository;
	runner?: JobRunner;
	dataDir?: string;
	provider?: boolean;
	maxTransfers?: number;
	ttlSeconds?: number;
	logStream?: { write(message: string): void };
}

function hasInput(request: FastifyRequest) {
	return request.body !== undefined || Object.keys(request.query as object).length > 0;
}

function publicError(code: ErrorCode): ProtocolError {
	return { code, message: errorMessages[code] };
}

function authorized(request: FastifyRequest, expected: Buffer) {
	const match = /^Bearer +([^ ]+)$/i.exec(request.headers.authorization ?? "");
	if (!match?.[1]) return false;
	// Node keeps only the first Authorization value in the normalized headers.
	const raw = request.raw.rawHeaders;
	let count = 0;
	for (let i = 0; i < raw.length; i += 2) {
		if (raw[i]?.toLowerCase() === "authorization") count++;
	}
	const supplied = Buffer.from(match[1]);
	return count === 1 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function buildApp({
	token, jobs = new InMemoryJobRepository(), runner, logStream, dataDir, provider, maxTransfers = 3, ttlSeconds,
}: WorkerOptions) {
	const expected = Buffer.from(token);

	async function protect(request: FastifyRequest, reply: FastifyReply) {
		const quota = await checkQuota(request);
		if (!quota.isAllowed && quota.isExceeded) {
			reply.header("retry-after", quota.ttlInSeconds);
			return reply.code(429).send(publicError("RATE_LIMITED"));
		}
		if (!authorized(request, expected)) {
			reply.header("www-authenticate", "Bearer");
			return reply.code(401).send(publicError("UNAUTHORIZED"));
		}
		// Fastify skips the body parser on GET and HEAD.
		const length = Number(request.headers["content-length"] ?? 0);
		if (length > bodyLimit) return reply.code(413).send(publicError("INVALID_REQUEST"));
		if (["GET", "HEAD"].includes(request.method) && (length || request.headers["transfer-encoding"])) {
			return reply.code(400).send(publicError("INVALID_REQUEST"));
		}
	}

	const app = Fastify({
		bodyLimit,
		trustProxy: false,
		requestIdHeader: false,
		logger: { stream: logStream },
		logController: new LogController({ disableRequestLogging: true }),
		// Router errors bypass the onRequest hook and can echo the raw URL by default.
		async frameworkErrors(_error, request, reply: FastifyReply) {
			try {
				await protect(request, reply);
				if (!reply.sent) reply.code(400).send(publicError("INVALID_REQUEST"));
			} catch {
				reply.code(500).send(publicError("INTERNAL_ERROR"));
			}
		},
	});
	app.decorate("jobs", jobs);

	app.register(rateLimit, { global: false, max: 60, timeWindow: 60_000, ipv6Subnet: 128 });
	let checkQuota: ReturnType<typeof app.createRateLimit>;
	app.addHook("onReady", async () => {
		checkQuota = app.createRateLimit();
	});
	app.addHook("onRequest", protect);
	app.addHook("onResponse", async (request, reply) => {
		request.log.info({ statusCode: reply.statusCode }, "Request completed");
	});

	app.setNotFoundHandler((_request, reply) => reply.code(404).send(publicError("INVALID_REQUEST")));
	app.setErrorHandler((error, request, reply) => {
		const status = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
		if (typeof status === "number" && status >= 400 && status < 500) {
			const invalidJobBody = status === 415 && request.routeOptions.url?.startsWith("/v1/jobs");
			return reply.code(invalidJobBody ? 400 : status).send(publicError("INVALID_REQUEST"));
		}
		return reply.code(500).send(publicError("INTERNAL_ERROR"));
	});

	app.get("/health", () => ({ status: "ok" }));
	if (runner) {
		const queue = new JobQueue(jobs, runner, dataDir, ttlSeconds, false, provider);
		// Don't consume queued jobs if the port can't bind. Injected requests
		// exercise the same path without starting an HTTP listener.
		app.addHook("onListen", async () => queue.advance());
		app.addHook("onRequest", async () => queue.advance());
		const transfers = new Transfers(maxTransfers);
		app.addHook("preClose", async () => {
			await queue.stop(transfers.stop());
		});

		app.get("/v1/jobs/:jobId/files", (request, reply) => {
			const params = JobParamsSchema.safeParse(request.params);
			if (!params.success || hasInput(request)) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const files = queue.output(params.data.jobId);
			if (!files) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			return files.manifest();
		});

		app.get("/v1/jobs/:jobId/files/:fileId", { exposeHeadRoute: false }, async (request, reply) => {
			const params = FileParamsSchema.safeParse(request.params);
			if (!params.success || hasInput(request)) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const { jobId, fileId } = params.data;
			const files = queue.output(jobId);
			if (!files) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			const error = await transfers.send(files, fileId, request.headers.range, reply, () => queue.cleanup(jobId));
			if (error === "missing") return reply.code(404).send(publicError("FILE_NOT_FOUND"));
			if (error === "invalid") return reply.code(416).send(publicError("INVALID_REQUEST"));
			if (error === "busy") return reply.code(429).send(publicError("RATE_LIMITED"));
			return reply;
		});

		app.post("/v1/jobs/:jobId/files/:fileId/ack", (request, reply) => {
			const params = FileParamsSchema.safeParse(request.params);
			if (!params.success || hasInput(request)) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const { jobId, fileId } = params.data;
			const files = queue.output(jobId);
			if (!files) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			if (!queue.acknowledge(jobId, fileId)) return reply.code(404).send(publicError("FILE_NOT_FOUND"));
			return { jobId, fileId, status: "acknowledged" };
		});

		app.delete("/v1/jobs/:jobId", (request, reply) => {
			const params = JobParamsSchema.safeParse(request.params);
			if (!params.success || hasInput(request)) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const { jobId } = params.data;
			const removed = queue.remove(jobId);
			if (removed === undefined) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			if (!removed) return reply.code(409).send(publicError("INVALID_JOB_STATE"));
			return reply.code(204).send();
		});

		app.post<{ Querystring: Record<string, unknown> }>("/v1/jobs", (request, reply) => {
			const body = CreateJobSchema.safeParse(request.body);
			if (!body.success || Object.keys(request.query).length) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const job = queue.submit(body.data);
			if (!job) return reply.code(429).send(publicError("RATE_LIMITED"));
			return reply.code(202).send(job);
		});

		app.get("/v1/jobs/:jobId", (request, reply) => {
			const params = JobParamsSchema.safeParse(request.params);
			if (!params.success) return reply.code(400).send(publicError("INVALID_REQUEST"));
			const job = queue.get(params.data.jobId);
			if (!job) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			return job;
		});

		app.post("/v1/jobs/:jobId/cancel", async (request, reply) => {
			const params = JobParamsSchema.safeParse(request.params);
			if (!params.success || request.body !== undefined) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}
			const job = await queue.cancel(params.data.jobId);
			if (!job) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			if (job.status !== "cancelled") return reply.code(409).send(publicError("INVALID_JOB_STATE"));
			return job;
		});

		app.get("/v1/jobs/:jobId/events", { exposeHeadRoute: false }, (request, reply) => {
			const params = JobParamsSchema.safeParse(request.params);
			if (!params.success) return reply.code(400).send(publicError("INVALID_REQUEST"));
			const events = queue.events(params.data.jobId);
			if (!events) return reply.code(404).send(publicError("JOB_NOT_FOUND"));
			const cursor = request.headers["last-event-id"];
			const after = cursor === undefined ? 0 : Number(cursor);
			if (cursor !== undefined && (
				typeof cursor !== "string" || !/^[1-9]\d*$/.test(cursor) || after > events.history.length
			)) {
				return reply.code(400).send(publicError("INVALID_REQUEST"));
			}

			reply.hijack();
			const stream = reply.raw;
			stream.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
			stream.flushHeaders();
			const unsubscribe = events.subscribe(after, event => {
				stream.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
			}, () => stream.end());
			if (unsubscribe) stream.once("close", unsubscribe);
		});
	}
	return app;
}
