import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { buildApp } from "../../apps/worker/dist/app.js";
import { readArl } from "../../apps/worker/dist/credential.js";
import { providerRunner } from "../../apps/worker/dist/provider.js";
import { check, openWindow } from "./policy.mjs";

const root = "/data/deemix-worker-provider";
const credential = "/private/credential";
const [phase, input, limit] = process.argv.slice(2);
const scope = JSON.parse(input);
const window = openWindow(scope, Date.now, Number(limit));
check(["first", "second", "revoked"].includes(phase));
check(process.getuid() === 1000 && Object.keys(networkInterfaces()).every(name => name === "lo"));
check(/Max core file size\s+0\s+0/.test(readFileSync("/proc/self/limits", "utf8")));
check(/ \/private ro[, ]/.test(readFileSync("/proc/self/mountinfo", "utf8")));
window.active();
const token = readFileSync("/private/bearer", "utf8");
// Recheck immediately before the file open, including after synchronous
// job directory creation and capacity checks inside providerRunner.
function readCredential() {
	window.active();
	return readArl(credential, token, "/data");
}
const sensitive = [token, credential, readCredential(), "signed.invalid"];
const runner = providerRunner({ entry: new URL("./fixture.mjs", import.meta.url) }, readCredential, [token, credential]);
function scan(value) {
	for (const needle of sensitive) check(!value.includes(needle));
}
const logs = [];
window.active();
const app = buildApp({
	token, dataDir: "/data", provider: true, runner: window.guard(runner), logStream: { write: line => logs.push(line) },
});
window.signal.addEventListener("abort", () => process.exit(2), { once: true });
const origin = await app.listen({ host: "127.0.0.1", port: 0 });
async function request(path, status = 200, method = "GET", extra = {}, body) {
	window.active();
	const response = await fetch(origin + "/v1/jobs" + path, {
		method, body, redirect: "error", signal: window.signal, headers: { authorization: "Bearer " + token, ...extra },
	});
	check(response.status === status);
	return response;
}
async function json(...args) {
	const text = await (await request(...args)).text();
	scan(text);
	return JSON.parse(text);
}
async function submit(bitrate) {
	const body = JSON.stringify({ url: scope.url, bitrate });
	return (await json("", 202, "POST", { "content-type": "application/json" }, body)).jobId;
}
async function stalled(id) {
	const path = "/tmp/" + id;
	while (!existsSync(path)) await delay(20);
	const pid = Number(readFileSync(path));
	check(pid > 1 && process.kill(pid, 0));
	return pid;
}
async function events(id) {
	const path = "/" + id + "/events";
	const response = await request(path);
	const reader = response.body.getReader();
	let prefix = "";
	while (!prefix.includes("\n\n")) {
		const { value, done } = await reader.read();
		check(!done);
		prefix += Buffer.from(value).toString();
	}
	await reader.cancel();
	scan(prefix);
	check(prefix.startsWith("id: 1\ndata: ") && prefix.split("\n\n")[0].includes('"jobQueued"'));
	const replay = await (await request(path, 200, "GET", { "last-event-id": "1" })).text();
	scan(replay);
	return replay.trim().split("\n\n").map((frame, index) => {
		const event = JSON.parse(frame.split("\ndata: ")[1]);
		check(frame.startsWith("id: " + (index + 2) + "\n") && event.id === index + 2 && event.jobId === id);
		return event;
	});
}
async function verify(id, bitrate) {
	const history = await events(id);
	check(history.at(-1).type === "jobFinished" && history.some(event => event.type === "trackProgress"));
	const files = (await json("/" + id + "/files")).files;
	check(files.length === 2);
	const announced = history.filter(event => event.type === "fileReady");
	check(announced.length === files.length);
	for (const [i, file] of files.entries()) {
		const path = "/" + id + "/files/" + file.fileId;
		check(announced[i].data.fileId === file.fileId);
		check(file.relativePath === "track-0" + (i + 1) + (bitrate === "flac" ? ".flac" : ".mp3"));
		const reader = (await request(path)).body.getReader();
		const { value } = await reader.read();
		await reader.cancel();
		check(value.length > 0 && value.length < file.size);
		const resumed = await request(path, 206, "GET", { range: "bytes=" + value.length + "-" });
		check(resumed.headers.get("content-range") === "bytes " + value.length + "-" + (file.size - 1) + "/" + file.size);
		const bytes = Buffer.concat([value, Buffer.from(await resumed.arrayBuffer())]);
		scan(bytes);
		check(bytes.length === file.size && file.size === 524288 && bytes[64] === i + 1);
		check(createHash("sha256").update(bytes).digest("hex") === file.sha256);
		if (bitrate === "flac") check(bytes.toString("ascii", 0, 4) === "fLaC" && bytes.readUInt32BE(4) === 0x80000022);
		else check(bytes.readUInt32BE() === (bitrate === "128" ? 0xfffb9000 : 0xfffbe000));
		check((await json(path + "/ack", 200, "POST")).status === "acknowledged");
	}
	while (existsSync(root + "/" + id)) await delay(20);
	await request("/" + id, 204, "DELETE");
	await request("/" + id, 404);
}

if (phase === "first") {
	const retained = await submit("128");
	check((await events(retained)).at(-1).type === "jobFinished");
	const interrupted = await submit("320");
	await stalled(interrupted);
	const queued = await submit("320");
	check((await json("/" + queued)).status === "queued");
	writeFileSync("/data/checkpoint", JSON.stringify({ retained, interrupted, queued }), { flag: "wx" });
} else if (phase === "second") {
	const { retained, interrupted, queued } = JSON.parse(readFileSync("/data/checkpoint"));
	check((await json("/" + interrupted)).status === "failed" && !existsSync("/tmp/" + interrupted));
	await verify(retained, "128");
	await verify(queued, "320");
	await verify(await submit("flac"), "flac");
	const active = await submit("128");
	const pid = await stalled(active);
	check((await json("/" + active + "/cancel", 200, "POST")).status === "cancelled");
	check(!existsSync("/proc/" + pid));
} else {
	const revoked = await submit("320");
	const history = await events(revoked);
	check(history.at(-1).type === "jobFailed" && !history.some(event => event.type === "fileReady"));
	check(readFileSync("/tmp/attempts", "utf8") === "x");
	check((await json("/" + revoked)).error.code === "INTERNAL_ERROR");
}
if (phase !== "first") await app.close();
scan(logs.join(""));
for (const file of readdirSync("/tmp")) scan(readFileSync("/tmp/" + file));
window.active();
// Deliberately exit PID 1 with the SQLite store open and one job active on the first leg.
process.exit(0);
