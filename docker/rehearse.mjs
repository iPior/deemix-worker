// Offline only. Never consume the operator's project, .env, volume or secrets.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.getuid(), 1000, "Use an isolated Linux host with UID 1000 and a local Docker Engine");
process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), "offline-"));
const project = "offline-" + randomUUID();
const image = process.argv[2] ?? "deemix-worker:" + project;
const secrets = join(dir, "private");
const bearer = randomUUID();
const canaries = [bearer, randomUUID(), randomUUID(), secrets, "signed.invalid"];
const env = {
	PATH: process.env.PATH, HOME: dir, TRIAL_IMAGE: image, TRIAL_PRIVATE: secrets, TRIAL_BEARER: bearer,
};
function scan(buffer) {
	for (const value of canaries) assert(!buffer.includes(value), "Unexpected private data");
}
function binary(...args) {
	const { status, stdout, stderr } = spawnSync("docker", args, { env, timeout: 600_000, maxBuffer: 32 << 20 });
	scan(stdout);
	scan(stderr);
	if (status !== 0) throw new Error("Docker " + args[0] + " failed: " + stderr.toString().slice(-1200));
	return stdout;
}
const docker = (...args) => binary(...args).toString().trim();
const compose = (...args) => docker("compose", "-p", project, "--env-file", "/dev/null", "-f", "docker/trial/compose.yaml", ...args);
const rotate = (phase, value) => {
	writeFileSync(join(secrets, "next"), phase + "-" + value, { mode: 0o400 });
	renameSync(join(secrets, "next"), join(secrets, "credential"));
};
let built = false;
try {
	mkdirSync(secrets);
	rotate("first", canaries[1]);
	if (!process.argv[2]) {
		docker("build", "-t", image, ".");
		built = true;
	}
	const archive = join(dir, "image.tar");
	docker("image", "save", "-o", archive, image);
	const contents = readFileSync(archive);
	scan(contents);
	assert(contents.includes("apps/worker/dist/index.js"), "Cannot inspect compressed image layers");
	assert(!contents.includes("engine-provider.ts") && !contents.includes("/rehearsal/guard.mjs"));
	console.log("Verified image archive and test isolation");
	compose("up", "-d", "--no-build", "--pull", "never", "trial");
	const id = compose("ps", "-q", "trial");
	const inspect = (container, format) => docker("inspect", "-f", format, container);
	assert.equal(inspect(id, "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{len .HostConfig.PortBindings}}"), "none true 0");
	const privateMount = '{{range .Mounts}}{{if eq .Destination "/private"}}{{.RW}}{{end}}{{end}}';
	assert.equal(inspect(id, privateMount), "false");
	const run = phase => console.log(compose("exec", "-T", "-e", "TRIAL_BEARER", "trial", "node", "/rehearsal/probe.mjs", phase));
	run("first");
	rotate("second", canaries[2]);
	run("second");
	const quarantine = join(dir, "quarantine.tar");
	writeFileSync(quarantine, binary("exec", id, "tar", "-cf", "-", "-C", "/data", "."));
	const backup = readFileSync(quarantine);
	assert(backup.includes("jobs.sqlite"));
	scan(backup);
	compose("logs", "--no-color", "trial");
	compose("exec", "-d", "-T", "-e", "TRIAL_BEARER", "trial", "node", "/rehearsal/probe.mjs", "emergency");
	docker("exec", id, "sh", "-ec", 'for i in $(seq 1 100); do if test -s /tmp/active; then kill -0 "$(cat /tmp/active)"; exit; fi; sleep .1; done; exit 1');
	compose("kill", "-s", "SIGKILL", "trial");
	assert.equal(docker("inspect", "-f", "{{.State.Running}}", id), "false");
	compose("rm", "-f", "trial");
	rmSync(secrets, { recursive: true });
	console.log("Stopped trial, removed credential mount, quarantined and inspected disposable backup");
	compose("up", "-d", "--no-build", "--pull", "never", "rollback");
	const restored = compose("ps", "-q", "rollback");
	assert.equal(inspect(restored, privateMount), "");
	compose("exec", "-T", "rollback", "node", "--input-type=module", "-e", `
		import assert from "node:assert/strict";
		import { existsSync } from "node:fs";
		const url = "http://127.0.0.1:6595/health";
		const headers = { Authorization: "Bearer " + process.env.WORKER_TOKEN };
		for (let n = 0; n < 50; n++) {
			if ((await fetch(url).catch(() => null))?.status === 401) break;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		assert.equal((await fetch(url)).status, 401);
		assert.equal((await fetch(url, { headers })).status, 200);
		assert(existsSync("/data/deemix-worker/jobs.sqlite"));
		assert(!existsSync("/data/deemix-worker-provider"));
	`);
	console.log("Verified authenticated mock rollback on separate storage");
} finally {
	try {
		compose("down", "--volumes", "--timeout", "1");
		if (built) docker("image", "rm", image);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
