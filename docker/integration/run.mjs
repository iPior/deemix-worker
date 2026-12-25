// Run from the repository root. The only inputs are this checkout and a local Docker engine.
import { spawnSync } from "node:child_process";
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
function docker(args, timeout = 30_000) {
	const { status, stdout, stderr } = spawnSync("docker", args, {
		env: { HOME: home, PATH: process.env.PATH }, timeout, maxBuffer: 16 << 20, killSignal: "SIGKILL",
	});
	scan(stdout);
	scan(stderr);
	if (status !== 0) console.error("Docker operation failed", args[0]);
	check(status === 0);
	return stdout.toString().trim();
}

let scope, window;
function run(phase) {
	const rollback = phase === "rollback";
	const mount = (src, dest, ro = false) => ["--mount", "type=bind,src=" + src + ",dst=" + dest + (ro ? ",readonly" : "")];
	const args = ["create", "--network", "none", "--read-only", "--user", "1000:1000", "--no-healthcheck",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--ulimit", "core=0", "--log-driver", "none",
		"--tmpfs", "/tmp:size=16m,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev",
		...mount(import.meta.dirname, "/app/docker/integration", true), ...mount(rollback ? mock : data, "/data"),
		...(rollback ? [] : mount(secrets, "/private", true)), image, "node", "--disable-warning=ExperimentalWarning",
		...(rollback ? ["docker/integration/rollback.mjs"] : ["docker/integration/drill.mjs", phase, JSON.stringify(scope)])];
	const id = docker(args);
	check(/^[a-f0-9]{64}$/.test(id));
	try {
		const isolation = "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}}" +
			" {{len .HostConfig.PortBindings}} {{.HostConfig.RestartPolicy.Name}}" +
			'{{range .Mounts}}{{if eq .Destination "/private"}} {{.RW}}{{end}}{{end}}';
		check(docker(["inspect", "-f", isolation, id]) === "none true false 0 no" + (rollback ? "" : " false"));
		docker(["start", "-a", id], rollback ? 30_000 : window.active());
		check(docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", id]) === "exited 0");
	} finally {
		docker(["rm", "-f", id]);
	}
	if (!rollback) {
		window.active();
		scanTree(data);
	}
	console.log("Offline checks passed", phase);
}

let built = false;
let success = false;
try {
	for (const dir of [home, data, secrets, mock]) mkdirSync(dir);
	const { bavail, bsize, blocks } = statfsSync(data);
	check(bavail * bsize >= (512 + 64) * 1024 ** 2);
	console.log("Offline store reports 1 GiB capacity", blocks * bsize === 1024 ** 3);
	console.log("Live blocked. Durable quota, egress, revocation and authorization require independent verification.");
	docker(["build", "-q", "-t", image, "."], 600_000);
	built = true;
	try {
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
			run(phase);
			const db = statSync(join(data, "deemix-worker-provider/jobs.sqlite"));
			const current = [db.dev, db.ino, db.birthtimeMs].join("/");
			if (phase === "first") {
				identity = current;
				const backup = join(root, "backup");
				cpSync(data, backup, { recursive: true });
				scanTree(backup);
			} else check(identity === current);
		}
	} finally {
		window?.close();
		try {
			rmSync(secrets, { recursive: true, force: true });
		} finally {
			run("rollback");
		}
	}
	success = true;
} catch {
	console.error("Offline drill failed. Inspect isolated synthetic state locally. Live use blocked.");
	process.exitCode = 1;
} finally {
	try {
		if (built) docker(["image", "rm", image]);
		if (success) rmSync(root, { recursive: true, force: true });
	} catch {
		console.error("Cleanup incomplete. Inspect disposable Docker resources and private temporary storage.");
		process.exitCode = 1;
	}
}
