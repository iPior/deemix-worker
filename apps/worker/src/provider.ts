import { capacity, inspectAudio } from "./trial-storage.js";
import { storageFull } from "./files.js";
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
	| { type: "file" | "own"; name: string }
	| { type: "done"; result: JobSummary | "cancelled" }
	| { type: "failed" | "storage" };

export interface ProviderRequest {
	job: Readonly<QueuedJob>;
	directory: string;
	arl: string;
}

const loginLimit = 30_000;
const jobLimit = 900_000;

export function providerRunner(program: ProviderProgram, credential: () => string, privateValues: string[] = []): JobRunner {
	return async (job, signal, progress, output) => {
		const start = performance.now();
		const directory = output.directory;
		capacity(directory);
		const request: ProviderRequest = { job, directory, arl: credential() };
		signal.throwIfAborted();
		const child = fork(program.entry, [], {
			execArgv: program.execArgv ?? [],
			env: { DEEMIX_MUSIC_DIR: directory },
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const closed = new Promise<number | null>(resolve => child.once("close", resolve));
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
				else if ((message.type === "file" || message.type === "own") && /^track-0[1-5]\.(mp3|flac)$/.test(message.name)) {
					const path = join(directory, message.name);
					if (message.type === "own") {
						output.track(path);
						child.send(message.name);
					} else {
						const inspect = inspectAudio(message.name, [request.arl, directory, ...privateValues]);
						output.complete(path, lifetime.signal, chunk => {
							try {
								if (remaining() <= 0) fail();
								inspect(chunk);
							} catch (error) {
								fail();
								throw error;
							}
						});
					}
				} else if (message.type === "done") {
					result = message.result;
					child.kill("SIGKILL");
				} else {
					full = message.type === "storage";
					fail();
				}
			} catch (error) {
				full ||= storageFull(error);
				fail();
			}
		});
		try {
			try {
				if (remaining() <= 0) fail();
				else child.send(request);
			} catch (error) {
				full ||= storageFull(error);
				fail();
			}
			const code = await closed;
			full ||= code === 2;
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
