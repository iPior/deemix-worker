import { timingSafeEqual } from "node:crypto";
import { errorMessages, type ErrorCode, type ProtocolError } from "@deemix-worker/protocol";
import rateLimit from "@fastify/rate-limit";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import { InMemoryJobRepository, type JobRepository } from "./jobs.js";

const bodyLimit = 16 * 1024;

interface WorkerOptions {
	token: string;
	jobs?: JobRepository;
	logStream?: { write(message: string): void };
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

export function buildApp({ token, jobs = new InMemoryJobRepository(), logStream }: WorkerOptions) {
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
	app.setErrorHandler((error, _request, reply) => {
		const status = error instanceof Error && "statusCode" in error ? error.statusCode : undefined;
		if (typeof status === "number" && status >= 400 && status < 500) {
			return reply.code(status).send(publicError("INVALID_REQUEST"));
		}
		return reply.code(500).send(publicError("INTERNAL_ERROR"));
	});

	app.get("/health", () => ({ status: "ok" }));
	return app;
}
