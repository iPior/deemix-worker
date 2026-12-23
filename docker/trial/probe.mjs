import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { buildApp } from "/app/apps/worker/dist/app.js";
import { readConfig } from "/app/apps/worker/dist/config.js";

const file = "/private/credential";
const MiB = 1024 ** 2;
if (process.send) {
	process.once("message", ({ arl, job }) => {
		if (job.url.endsWith("/3")) {
			writeFileSync("/tmp/active", String(process.pid));
			return process.on("message", () => {});
		}
		if (!arl.startsWith(job.url.endsWith("/1") ? "first-" : "second-")) process.exit(1);
		process.send({ type: "authenticated" });
		process.once("message", () => process.send({ type: "done", result: { successfulTracks: 0, failedTracks: 0 } }));
	});
} else {
	const phase = process.argv[2];
	const token = process.env.TRIAL_BEARER;
	const env = { WORKER_TOKEN: token, WORKER_DATA_DIR: "/data", WORKER_DEEMIX_JOBS: "true", WORKER_DEEZER_ARL_FILE: file };
	assert.equal(process.getuid(), 1000);
	assert.match(readFileSync("/proc/self/limits", "utf8"), /Max core file size\s+0\s+0/);
	assert(!process.env.NODE_DEBUG && !process.env.NODE_OPTIONS && !process.env.DEBUG);
	assert.throws(() => writeFileSync("/private/check", ""), { code: "EROFS" });
	for (const [path, limit] of [["/data", 1024], ["/small", 8], ["/tmp", 16]]) {
		const { blocks, bsize } = statfsSync(path);
		assert.equal(blocks * bsize, limit * MiB);
	}
	const graph = readdirSync("/app/node_modules/.pnpm");
	for (const dep of ["semver@7.8.6", "http-cache-semantics@4.3.0", "zod@4.6.7"]) {
		const name = dep.split("@")[0];
		assert.deepEqual(graph.filter(row => row.startsWith(name + "@")), [dep]);
	}
	assert(!graph.some(row => /^(vitest|typescript|tsx|eslint|turbo)@/.test(row)));
	assert(!existsSync("/app/apps/worker/test"));
	if (phase === "first") {
		const refusal = spawnSync(process.execPath, ["--import", "/rehearsal/guard.mjs", "apps/worker/dist/index.js"], {
			env, timeout: 5000, encoding: "utf8",
		});
		assert.equal(refusal.status, 1);
		assert.match(refusal.stderr, /Worker startup failed/);
		assert.deepEqual(readdirSync("/data"), []);
		const block = Buffer.alloc(MiB);
		for (let i = 0; i < 8; i++) appendFileSync("/small/fill", block);
		assert.throws(() => appendFileSync("/small/fill", "x"), { code: "ENOSPC" });
		unlinkSync("/small/fill");
		writeFileSync("/small/recovered", block);
	}
	const config = readConfig(env, { entry: new URL(import.meta.url) });
	const logs = [];
	const app = buildApp({ ...config, logStream: { write: line => logs.push(line) } });
	const headers = { authorization: "Bearer " + token };
	async function submit(id) {
		const response = await app.inject({ method: "POST", url: "/v1/jobs", headers,
			payload: { url: "https://deezer.com/playlist/" + id, bitrate: "320" } });
		assert.equal(response.statusCode, 202);
		const url = "/v1/jobs/" + response.json().jobId;
		logs.push((await app.inject({ url: url + "/events", headers })).body);
		return (await app.inject({ url, headers })).json();
	}
	if (phase === "emergency") await submit(3);
	if (phase === "first") {
		assert.equal((await submit(1)).status, "completed");
		const block = Buffer.alloc(MiB);
		for (let i = 0; i < 450; i++) appendFileSync("/data/orphan", block);
		assert.equal((await submit(1)).error.code, "INSUFFICIENT_STORAGE");
	} else {
		assert.equal((await submit(2)).error.code, "INSUFFICIENT_STORAGE");
		unlinkSync("/data/orphan");
		assert.equal((await submit(2)).status, "completed");
	}
	await app.close();
	const db = new DatabaseSync("/data/deemix-worker-provider/jobs.sqlite", { readOnly: true });
	assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, phase === "first" ? 2 : 4);
	db.close();
	for (const secret of [readFileSync(file, "utf8").trim(), token, file]) assert(!logs.join("").includes(secret));
	console.log("Quota, restart state, credential and image checks passed", phase);
}
