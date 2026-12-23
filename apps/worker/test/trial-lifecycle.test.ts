import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { trialWriter } from "../src/trial-storage.js";
import { expect, test, vi } from "vitest";

test.each(["login", "stream"])("abrupt parent death closes %s I/O and exits the job child", async phase => {
	const directory = mkdtempSync(join(tmpdir(), "orphan-"));
	const sockets = new Set<Socket>();
	let bytes = "";
	let connections = 0;
	const server = createServer(socket => {
		connections++;
		sockets.add(socket);
		socket.on("data", chunk => { bytes += chunk; });
		socket.on("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error();
	const parent = fork(new URL("./orphan-parent.ts", import.meta.url), [directory, phase + "-" + address.port], {
		execArgv: ["--import", "tsx"], env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	try {
		await vi.waitFor(() => expect(bytes).toMatch(/^\d+\n\.\./), { timeout: 10_000 });
		const pid = Number(bytes.split("\n")[0]);
		expect(process.kill(pid, 0)).toBe(true);
		const closed = once(parent, "exit");
		parent.kill("SIGKILL");
		await closed;
		await vi.waitFor(() => {
			expect(sockets.size).toBe(0);
			// PID 1 can delay reaping an exited orphan in containers.
			try {
				expect(readFileSync("/proc/" + pid + "/stat", "utf8")).toMatch(/\) Z /);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		});
		const size = () => statSync(join(directory, phase === "stream" ? "track-01.mp3" : "writes")).size;
		expect(size()).toBeGreaterThan(0);
		const snapshot = [bytes.length, size()];
		await setTimeout(250);
		expect([bytes.length, size()]).toEqual(snapshot);
		expect(connections).toBe(1);
	} finally {
		parent.kill("SIGKILL");
		for (const socket of sockets) socket.destroy();
		server.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 15_000);

test.each(["initial", "parallel", "late"])("rejects %s tokens in the private temporary file", async mode => {
	const directory = mkdtempSync(join(tmpdir(), "private-"));
	const path = join(directory, "track-01.mp3");
	const token = "synthetic-track-canary";
	const secrets = [directory];
	const deny = (): never => { throw new Error("Denied"); };
	const write = trialWriter(directory, async () => {}, deny, deny, secrets);
	if (mode === "initial") secrets.push(token);
	async function* data() {
		yield Buffer.concat([Buffer.from([255, 251, 0, 0]), Buffer.from(token.slice(0, 10))]);
		if (mode === "parallel") secrets.push(token);
		yield Buffer.from(token.slice(10));
		if (mode === "late") secrets.push(token);
	}
	try {
		await expect(write(path, data())).rejects.toThrow("Denied");
		if (mode !== "late") expect(readFileSync(path).includes(token)).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
