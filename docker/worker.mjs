import { networkInterfaces } from "node:os";

// Both PID 1 and the independent health probe use the Compose bridge address.
const addresses = Object.values(networkInterfaces()).flat().filter(ip => ip.family === "IPv4" && !ip.internal);
if (addresses.length !== 1) throw new Error("Expected one container IPv4 address");
const host = addresses[0].address;

if (process.argv[2] === "health") {
	try {
		const response = await fetch(`http://${host}:${process.env.WORKER_PORT}/health`, {
			headers: { Authorization: `Bearer ${process.env.WORKER_TOKEN}` },
			redirect: "error",
			signal: AbortSignal.timeout(3000),
		});
		if (response.status !== 200 || (await response.json()).status !== "ok") process.exitCode = 1;
	} catch {
		process.exitCode = 1;
	}
} else {
	process.env.WORKER_HOST = host;
	await import("../apps/worker/dist/index.js");
}
