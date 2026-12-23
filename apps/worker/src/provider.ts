import { fork } from "node:child_process";
import { join } from "node:path";
import type { JobSummary, QueuedJob } from "@deemix-worker/protocol";
import type { JobRunner } from "./queue.js";

// This capability is supplied by the offline composition only. There is
// deliberately no environment variable, CLI argument or request equivalent.
export interface ProviderProgram {
	entry: URL;
	execArgv?: string[];
}

export type ProviderMessage =
	| { type: "authenticated" }
	| { type: "progress"; percent: number }
	| { type: "file"; name: string }
	| { type: "done"; result: JobSummary | "cancelled" }
	| { type: "failed" | "storage" };

export interface ProviderRequest {
	job: Readonly<QueuedJob>;
	directory: string;
	arl: string;
}

const loginLimit = 30_000;
const jobLimit = 3_600_000;

export function providerRunner(program: ProviderProgram, credential: () => string): JobRunner {
	return async (job, signal, progress, output) => {
		const start = performance.now();
		const directory = output.directory;
		const request: ProviderRequest = { job, directory, arl: credential() };
		signal.throwIfAborted();
		const child = fork(program.entry, [], {
			execArgv: program.execArgv ?? [],
			env: { DEEMIX_MUSIC_DIR: directory },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
		const lifetime = new AbortController();
		let result: JobSummary | "cancelled" | undefined;
		let full = false;
		let authenticated = false;
		const remaining = () => start + (authenticated ? jobLimit : loginLimit) - performance.now();

		// SIGKILL also stops SDK retries, blocked sockets and non-cooperative
		// engine work. Never advance the queue until the child actually closes.
		function fail() {
			lifetime.abort();
			child.kill("SIGKILL");
		}
		function deadline() {
			if (remaining() <= 0) fail();
			else timer = setTimeout(deadline, Math.ceil(remaining()));
		}
		let timer = setTimeout(deadline, Math.max(0, Math.ceil(remaining())));
		signal.addEventListener("abort", fail, { once: true });
		child.on("error", fail);
		child.on("message", (message: ProviderMessage) => {
			if (result || lifetime.signal.aborted) return;
			if (remaining() <= 0) return fail();
			try {
				if (message.type === "authenticated" && !authenticated) {
					authenticated = true;
					clearTimeout(timer);
					deadline();
					child.send("run");
				} else if (!authenticated) fail();
				else if (message.type === "progress") progress(message.percent);
				else if (message.type === "file" && /^track-\d+\.(mp3|flac)$/.test(message.name)) {
					output.complete(join(directory, message.name), lifetime.signal);
				} else if (message.type === "done") {
					result = message.result;
					child.kill("SIGKILL");
				} else {
					full = message.type === "storage";
					fail();
				}
			} catch {
				fail();
			}
		});
		try {
			try {
				if (remaining() <= 0) fail();
				else child.send(request);
			} catch {
				fail();
			}
			await closed;
			if (!result) fail();
			await output.drain?.();
			if (signal.aborted) return "cancelled";
			if (full) throw Object.assign(new Error("Storage exhausted"), { code: "ENOSPC" });
			if (!result || lifetime.signal.aborted || remaining() <= 0) throw new Error("Provider job failed");
			return result;
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", fail);
		}
	};
}
