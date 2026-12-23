import { buildApp } from "./app.js";
import { readConfig } from "./config.js";

async function start() {
	// No provider program is enabled until the activation review.
	const { host, port, mockJobs, ...options } = readConfig(process.env);
	const app = buildApp(options);
	if (mockJobs) app.log.warn("Mock jobs enabled. Only synthetic files are produced.");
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
	console.error("Worker startup failed. Check worker configuration.");
	process.exitCode = 1;
});
