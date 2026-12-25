import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { buildApp } from "../../apps/worker/dist/app.js";
import { readConfig } from "../../apps/worker/dist/config.js";
import { check } from "./policy.mjs";

check(!existsSync("/private") && !existsSync("/data/deemix-worker-provider"));
const token = randomUUID();
const env = { WORKER_TOKEN: token, WORKER_DATA_DIR: "/data" };
let refused = false;
try {
	readConfig({ ...env, WORKER_DEEMIX_JOBS: "true", WORKER_DEEZER_ARL_FILE: "/private/credential" });
} catch (error) {
	refused = error.message === "Provider jobs unavailable";
}
check(refused);
const app = buildApp({ ...readConfig({ ...env, WORKER_MOCK_JOBS: "true" }), logStream: { write() {} } });
const url = "/health";
check((await app.inject({ url })).statusCode === 401);
check((await app.inject({ url, headers: { authorization: "Bearer " + token } })).statusCode === 200);
await app.close();
check(existsSync("/data/deemix-worker/jobs.sqlite") && !existsSync("/data/deemix-worker-provider"));
