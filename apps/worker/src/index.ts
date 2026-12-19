import { buildApp } from "./app.js";
import { readConfig } from "./config.js";
import { mockRunner } from "./queue.js";

async function start() {
	const { host, port, token, mockJobs } = readConfig(process.env);
	const app = buildApp({ token, runner: mockJobs ? mockRunner : undefined });
	if (mockJobs) app.log.warn("Mock jobs enabled. Progress is simulated and no files are downloaded.");
	await app.listen({ host, port });

	async function shutdown() {
		try {
			await app.close();
			app.log.info("Worker stopped");
		} catch {
			app.log.error("Worker shutdown failed");
			process.exitCode = 1;
		}
	}
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
}

start().catch(() => {
	console.error("Worker startup failed. Check WORKER_HOST, WORKER_PORT and WORKER_TOKEN.");
	process.exitCode = 1;
});
