import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const project = `worker-smoke-${randomUUID()}`;
const image = `deemix-worker:${project}`;
const token = randomUUID();
const env = { ...process.env, WORKER_IMAGE: image, WORKER_HOST_PORT: "0", WORKER_TOKEN: token };
// Ignore local settings. Let Docker choose a free loopback port for each container.
for (const key of ["WORKER_MOCK_JOBS", "WORKER_MAX_TRANSFERS", "WORKER_FILE_TTL_SECONDS"]) delete env[key];
const options = ["compose", "-p", project, "-f", "compose.yaml", "--env-file", "/dev/null"];
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 90_000, stdio: "pipe" });
const compose = (...args) => execFileSync("docker", [...options, ...args], {
	env, encoding: "utf8", timeout: 90_000, stdio: "pipe",
}).trim();

let server;
function start() {
	compose("up", "--no-build", "--pull", "never", "--force-recreate", "--wait", "--wait-timeout", "60");
	const id = compose("ps", "-q", "worker");
	const info = JSON.parse(docker("inspect", id))[0];
	assert.equal(info.State.Health.Status, "healthy");
	assert(!JSON.stringify([info.Args, info.Config.Healthcheck, info.State.Health]).includes(token));
	const address = compose("port", "worker", "6595");
	assert.match(address, /^127\.0\.0\.1:\d+$/);
	server = `http://${address}`;
	const [volume] = info.Mounts;
	assert.equal(volume.Type, "volume");
	assert.equal(volume.Destination, "/data");
	assert(volume.RW);
	assert.equal(volume.Name, `${project}_worker-data`);
	console.log(`Healthy ${id.slice(0, 12)} on ${server}, volume ${volume.Name}`);
	return id;
}

function stop(id) {
	compose("stop");
	assert.equal(docker("inspect", "-f", "{{.State.ExitCode}}", id).trim(), "0");
	const logs = compose("logs", "--no-color", "worker");
	assert(!logs.includes(token));
	assert.match(logs, /Worker stopped/);
}

const playlist = { url: "https://www.deezer.com/playlist/123456", bitrate: "320" };

async function request(path, status, { authorization = `Bearer ${token}`, body } = {}) {
	const response = await fetch(server + path, {
		method: body ? "POST" : "GET",
		headers: {
			...(authorization && { authorization }),
			...(body && { "Content-Type": "application/json" }),
			connection: "close",
		},
		body: JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	assert.equal(response.status, status, path);
	return response;
}

async function smoke(output) {
	assert.throws(() => execFileSync("docker", [...options, "config", "--quiet"], {
		env: { ...env, WORKER_TOKEN: "" }, stdio: "pipe",
	}), /WORKER_TOKEN/);
	// Default Compose must ignore provider settings from the host.
	env.WORKER_DEEMIX_JOBS = "true";
	env.WORKER_DEEZER_ARL_FILE = "/tmp/synthetic";
	const health = start();
	const guard = readFileSync("docker/trial/guard.mjs").toString("base64");
	docker("exec", health, "node", "--input-type=module", "-e", `
		import { spawnSync } from "node:child_process";
		import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
		import assert from "node:assert/strict";
		assert(!process.env.WORKER_DEEMIX_JOBS && !process.env.WORKER_DEEZER_ARL_FILE);
		const dir = mkdtempSync("/tmp/refusal-");
		try {
			writeFileSync(dir + "/credential", crypto.randomUUID(), { mode: 0o400 });
			const env = { ...process.env, WORKER_PORT: "6596", WORKER_DEEMIX_JOBS: "true",
				WORKER_DEEZER_ARL_FILE: dir + "/credential", WORKER_DATA_DIR: dir + "/data" };
			const result = spawnSync(process.execPath, ["--import", "data:text/javascript;base64,${guard}", "docker/worker.mjs"],
				{ env, timeout: 5000, encoding: "utf8" });
			assert.equal(result.status, 1);
			assert.match(result.stderr, /Worker startup failed/);
			assert(!existsSync(dir + "/data"));
		} finally {
			rmSync(dir, { recursive: true });
		}
	`);
	await request("/health", 401, { authorization: "" });
	await request("/health", 401, { authorization: "Bearer incorrect" });
	assert.deepEqual(await (await request("/health", 200)).json(), { status: "ok" });
	await request("/v1/jobs", 404, { body: playlist });
	docker("exec", health, "sh", "-ec", `
		test "$(id -u)" != 0
		test "$(stat -c %u /data)" = "$(id -u)"
		test -w /data
		test ! -e /data/deemix-worker
		node -e 'import("./apps/worker/dist/deemix.js")'
	`);
	stop(health);
	console.log("Checked auth, health-only default, non-root storage, workspace imports and SIGTERM");

	env.WORKER_MOCK_JOBS = "true";
	const first = start();
	await request("/v1/jobs", 401, { authorization: "", body: playlist });
	const { jobId } = await (await request("/v1/jobs", 202, { body: playlist })).json();
	const job = `/v1/jobs/${jobId}`;
	const stream = await (await request(job + "/events", 200)).text();
	const events = [...stream.matchAll(/^data: (.*)$/gm)].map(match => JSON.parse(match[1]));
	assert.deepEqual(events.filter(e => e.type === "trackProgress").map(e => e.data.percent), [25, 50, 75, 100]);
	assert.equal(events.at(-1).type, "jobFinished");
	assert.equal((await (await request(job, 200)).json()).status, "completed");
	const directory = `/data/deemix-worker/${jobId}`;
	docker("exec", first, "test", "-s", "/data/deemix-worker/jobs.sqlite");
	docker("exec", first, "test", "-d", directory);
	stop(first);
	console.log(`Job ${jobId} completed with all four progress events`);

	const second = start();
	assert.notEqual(first, second);
	assert.equal((await (await request(job, 200)).json()).status, "completed");
	const result = execFileSync(process.execPath, [
		"apps/cli/bin/deemix-worker.js", "resume", jobId, "--server", server, "--output", output,
	], { env: { ...process.env, DEEMIX_WORKER_TOKEN: token }, timeout: 30_000, encoding: "utf8" });
	assert.match(result, /Completed\. Verified 2 files\./);
	const tracks = ["track-1.bin", "track-2.bin"];
	assert.deepEqual(readdirSync(output).sort(), tracks);
	for (const [index, name] of tracks.entries()) {
		const bytes = readFileSync(join(output, name));
		assert(bytes.equals(Buffer.alloc(512 * 1024, (index + 1) * 50)), name);
		console.log(name, bytes.length, createHash("sha256").update(bytes).digest("hex"));
	}
	await request(job, 404);
	docker("exec", second, "test", "!", "-e", directory);
	stop(second);
	console.log("CLI resumed persisted job, verified both files and removed job and payload");
}

console.log("Building", image);
execFileSync("docker", ["build", "-t", image, "."], { stdio: "inherit", timeout: 600_000 });
try {
	const output = mkdtempSync(join(tmpdir(), project));
	try {
		await smoke(output);
	} finally {
		rmSync(output, { recursive: true, force: true });
		compose("down", "--volumes");
	}
} finally {
	docker("image", "rm", image);
}
