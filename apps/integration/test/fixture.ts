import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, vi } from "vitest";
import { proxy, type Fault } from "./proxy.js";

const host = "127.0.0.1";
export const playlist = { url: "https://www.deezer.com/playlist/123456", bitrate: "320" };

async function listen(server: Server) {
	server.listen(0, host);
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback address");
	return address.port;
}

export async function fixture(fault?: Fault) {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "worker-integration-"));
	const output = join(root, "output");
	const store = join(root, "deemix-worker");
	const token = randomUUID();
	const children = new Set<ChildProcess>();
	let origin: string;
	const traffic = proxy(() => origin, output, fault);
	const { server } = traffic;
	onTestFinished(async () => {
		const closed = server[Symbol.asyncDispose]();
		server.closeAllConnections();
		try {
			await Promise.all([...children].map(child => {
				const exited = once(child, "close", { signal: AbortSignal.timeout(5000) });
				child.kill("SIGKILL");
				return exited;
			}));
			await closed;
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		expect(traffic.errors).toEqual([]);
	});

	function launch(entry: string, args: string[], env: NodeJS.ProcessEnv) {
		const child = spawn(process.execPath, [join(import.meta.dirname, "../..", entry), ...args], {
			cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
		});
		children.add(child);
		child.on("close", () => children.delete(child));
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk; });
		child.stderr.on("data", chunk => { stderr += chunk; });
		return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
	}

	async function api(path: string, method = "GET", body?: typeof playlist) {
		return fetch(origin + path, {
			method, signal: AbortSignal.timeout(10_000), redirect: "error",
			headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
			body: JSON.stringify(body),
		});
	}

	async function start() {
		// The worker entrypoint requires a positive port. Wait for this
		// child's own listen log before sending it any requests.
		const reservation = createServer();
		const port = await listen(reservation);
		await reservation[Symbol.asyncDispose]();
		origin = `http://${host}:${port}`;
		const worker = launch("worker/dist/index.js", [], {
			WORKER_HOST: host, WORKER_PORT: String(port), WORKER_MOCK_JOBS: "true",
			WORKER_DATA_DIR: root, WORKER_TOKEN: token,
		});
		await vi.waitUntil(() => {
			if (worker.child.exitCode !== null) throw new Error("Worker exited before listening. Check the build and port.");
			return worker.stdout.includes("Server listening at " + origin);
		}, { timeout: 8000 });
		expect(await (await api("/health")).json()).toEqual({ status: "ok" });
		return worker.child;
	}

	const serverUrl = `http://${host}:${await listen(server)}`;
	let worker = await start();
	async function stop() {
		const closed = once(worker, "close", { signal: AbortSignal.timeout(5000) });
		worker.kill("SIGTERM");
		expect(await closed).toEqual([0, null]);
	}

	async function cli(args: string[], credential: string = token) {
		const result = launch("cli/bin/deemix-worker.js", [...args, "--server", serverUrl], {
			DEEMIX_WORKER_TOKEN: credential,
		});
		const [code] = await once(result.child, "close", { signal: AbortSignal.timeout(15_000) });
		return { code, stdout: result.stdout, stderr: result.stderr };
	}

	async function restart() {
		await stop();
		worker = await start();
	}

	async function stopAndCheckStore() {
		await stop();
		const db = new DatabaseSync(join(store, "jobs.sqlite"), { readOnly: true });
		try {
			expect(db.prepare("SELECT id FROM jobs").all()).toEqual([]);
		} finally {
			db.close();
		}
	}

	const download = (credential?: string) => cli(
		["download", playlist.url, "--output", output, "--bitrate", playlist.bitrate], credential,
	);
	return { api, cli, download, output, store, traffic, restart, stopAndCheckStore };
}
