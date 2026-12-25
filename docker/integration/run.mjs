// Run from the repository root. The only inputs are this checkout and a local Docker engine.
import { spawn } from "node:child_process";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import {
	cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, fixtureScope, openWindow } from "./policy.mjs";

check(process.getuid() === 1000 && process.argv.length === 2);
check(process.cwd() === join(import.meta.dirname, "../.."));
const scratch = realpathSync(tmpdir());
check(scratch !== process.cwd() && !scratch.startsWith(process.cwd() + "/"));
process.umask(0o077);
const root = mkdtempSync(join(scratch, "offline-integration-"));
const home = join(root, "home");
const data = join(root, "data");
const secrets = join(root, "private");
const mock = join(root, "mock");
const image = "deemix-worker:offline-" + randomUUID();
const bearer = randomUUID();
const sensitive = [bearer, "/private/credential", secrets, "signed.invalid"];
function scan(buffer) {
	for (const value of sensitive) check(!buffer.includes(value));
}
function scanTree(folder) {
	for (const entry of readdirSync(folder, { withFileTypes: true })) {
		const path = join(folder, entry.name);
		scan(entry.name);
		if (entry.isDirectory()) scanTree(path);
		else {
			check(entry.isFile());
			scan(readFileSync(path));
		}
	}
}
let scope, window;
const shutdown = new AbortController();
function interrupt() {
	process.exitCode = 1;
	shutdown.abort();
	window?.close();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, interrupt);

// A broken consumer can report failure on a later write, even during rollback.
// Keep these handlers for the process lifetime. Never wait for diagnostics to
// drain or attempt to report a diagnostic failure through the same stream.
function reporter(stream) {
	let broken = false;
	function fail() {
		broken = true;
		interrupt();
	}
	stream.on("error", fail);
	return message => {
		if (broken) return;
		try {
			stream.write(message + "\n", error => {
				if (error) fail();
			});
		} catch {
			fail();
		}
	};
}
const progress = reporter(process.stdout);
const diagnostic = reporter(process.stderr);

// Supervise the CLI separately from the container. Wait for actual closure
// before reconciling a lost create response or removing a running container.
// Cleanup and rollback have independent timeouts and survive repeated signals.
async function docker(args, timeout = 30_000, signal) {
	signal?.throwIfAborted();
	const child = spawn("docker", args, {
		env: { HOME: home, PATH: process.env.PATH }, detached: true, stdio: ["ignore", "pipe", "pipe"],
	});
	const stop = () => {
		// The detached process group also owns any CLI helpers holding the pipes.
		if (!child.pid) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if (error.code !== "ESRCH") child.kill("SIGKILL");
		}
	};
	const timer = setTimeout(stop, timeout);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		let size = 0;
		let readFailed = false;
		const output = [[], []];
		for (const [i, stream] of [child.stdout, child.stderr].entries()) {
			stream.on("error", () => {
				readFailed = true;
				stop();
			});
			stream.on("data", bytes => {
				size += bytes.length;
				if (size > (16 << 20)) stop();
				else output[i].push(bytes);
			});
		}
		const status = await new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		const [stdout, stderr] = output.map(parts => Buffer.concat(parts));
		scan(stdout);
		scan(stderr);
		check(!readFailed && status === 0 && size <= (16 << 20));
		return stdout.toString().trim();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}

async function removeContainer(id, label) {
	// The daemon may have committed creation before the CLI was interrupted.
	// Recover only this unique operation's ID, never a name or image match.
	if (!id) {
		for (let attempt = 0; attempt < 5 && !id; attempt++) {
			await delay(200);
			id = await docker(["ps", "-a", "-q", "--no-trunc", "--filter", "label=" + label]);
		}
	}
	check(/^[a-f0-9]{64}$/.test(id));
	await docker(["rm", "-f", id]);
}

async function run(phase) {
	const rollback = phase === "rollback";
	const command = (args, timeout = 30_000) => rollback
		? docker(args, timeout)
		: docker(args, Math.min(timeout, window.active()), window.signal);
	const label = "offline.operation=" + randomUUID();
	const mount = (src, dest, ro = false) => ["--mount", "type=bind,src=" + src + ",dst=" + dest + (ro ? ",readonly" : "")];
	const args = ["create", "--label", label, "--network", "none", "--read-only", "--user", "1000:1000", "--no-healthcheck",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--ulimit", "core=0", "--log-driver", "none",
		"--tmpfs", "/tmp:size=16m,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev",
		...mount(import.meta.dirname, "/app/docker/integration", true), ...mount(rollback ? mock : data, "/data"),
		...(rollback ? [] : mount(secrets, "/private", true)), image, "node", "--disable-warning=ExperimentalWarning",
		...(rollback ? ["docker/integration/rollback.mjs"] : ["docker/integration/drill.mjs", phase, JSON.stringify(scope), String(window.deadline)])];
	let id;
	try {
		const result = await command(args);
		check(/^[a-f0-9]{64}$/.test(result));
		id = result;
		const isolation = "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}}" +
			" {{len .HostConfig.PortBindings}} {{.HostConfig.RestartPolicy.Name}}" +
			'{{range .Mounts}}{{if eq .Destination "/private"}} {{.RW}}{{end}}{{end}}';
		check(await command(["inspect", "-f", isolation, id]) === "none true false 0 no" + (rollback ? "" : " false"));
		await command(["start", "-a", id], rollback ? 30_000 : window.active());
		check(await command(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", id]) === "exited 0");
	} finally {
		await removeContainer(id, label);
	}
	if (!rollback) {
		window.active();
		scanTree(data);
	}
	progress("Offline checks passed " + phase);
	await yieldTurn();
}

// Register ownership before spawning the build. A lost CLI reply can hide
// a tag already committed by the daemon. Only reconcile our random tag.
let buildStarted = false;
let built = false;
async function removeImage() {
	if (!buildStarted) return;
	for (let attempt = 0; ; attempt++) {
		try {
			await docker(["image", "rm", image]);
			return;
		} catch (error) {
			if (built || attempt >= 5) throw error;
			await delay(250);
		}
	}
}
let success = false;
try {
	for (const dir of [home, data, secrets, mock]) mkdirSync(dir);
	const { bavail, bsize, blocks } = statfsSync(data);
	check(bavail * bsize >= (512 + 64) * 1024 ** 2);
	progress("Offline store reports 1 GiB capacity " + (blocks * bsize === 1024 ** 3));
	progress("Live blocked. Durable quota, egress, revocation and authorization require independent verification.");
	await yieldTurn();
	shutdown.signal.throwIfAborted();
	buildStarted = true;
	await docker(["build", "-q", "-t", image, "."], 600_000, shutdown.signal);
	built = true;
	try {
		shutdown.signal.throwIfAborted();
		scope = fixtureScope(Date.now());
		window = openWindow(scope);
		writeFileSync(join(secrets, "bearer"), bearer, { mode: 0o400 });
		let identity;
		for (const phase of ["first", "second", "revoked"]) {
			window.active();
			const value = [scope.account, phase, randomUUID()].join(".");
			sensitive.push(value);
			writeFileSync(join(secrets, "next"), value, { mode: 0o400, flag: "wx" });
			renameSync(join(secrets, "next"), join(secrets, "credential"));
			await run(phase);
			const db = statSync(join(data, "deemix-worker-provider/jobs.sqlite"));
			const current = [db.dev, db.ino, db.birthtimeMs].join("/");
			if (phase === "first") {
				identity = current;
				const backup = join(root, "backup");
				cpSync(data, backup, { recursive: true });
				scanTree(backup);
			} else check(identity === current);
			window.active();
		}
	} finally {
		window?.close();
		try {
			rmSync(secrets, { recursive: true, force: true });
		} finally {
			await run("rollback");
		}
	}
	shutdown.signal.throwIfAborted();
	success = true;
} catch {
	diagnostic("Offline drill failed. Inspect isolated synthetic state locally. Live use blocked.");
	process.exitCode = 1;
} finally {
	try {
		try {
			if (!built) rmSync(secrets, { recursive: true, force: true });
		} finally {
			await removeImage();
		}
		if (shutdown.signal.aborted) diagnostic("Interrupted. Synthetic state remains isolated.");
		else if (success) rmSync(root, { recursive: true, force: true });
	} catch {
		diagnostic("Cleanup incomplete. Inspect disposable Docker resources and private temporary storage.");
		process.exitCode = 1;
	}
}
