import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fixture, playlist } from "./fixture.js";
import { prefix } from "./proxy.js";

const size = 512 * 1024;
const tracks = ["track-1.bin", "track-2.bin"];
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
type Scenario = Awaited<ReturnType<typeof fixture>>;

function checkOutput(directory: string) {
	expect(readdirSync(directory).sort()).toEqual(tracks);
	for (const [i, name] of tracks.entries()) {
		const expected = Buffer.alloc(size, i ? 100 : 50);
		const actual = readFileSync(join(directory, name));
		expect(actual.equals(expected), name).toBe(true);
		expect(digest(actual), name).toBe(digest(expected));
	}
}

function jobId(stdout: string) {
	const match = /^Job ([\da-f-]+)$/m.exec(stdout);
	expect(match).toBeTruthy();
	return match![1]!;
}

function checkProgress(stdout: string) {
	expect(stdout.match(/Progress \d+%/g)).toEqual(["Progress 25%", "Progress 50%", "Progress 75%", "Progress 100%"]);
	expect(stdout).toContain("Completed. Verified 2 files.");
	const ready = [...stdout.matchAll(/^Ready (\S+)$/gm)].map(match => match[1]!);
	expect(new Set(ready).size).toBe(2);
	expect(ready).toHaveLength(2);
	expect([...stdout.matchAll(/^Verified (\S+) /gm)].map(match => match[1]!)).toEqual(ready);
	return ready;
}

async function checkCleanup(s: Scenario, id: string, ids: string[]) {
	const job = "/v1/jobs/" + id;
	const changes = s.traffic.requests.filter(call => call.path.endsWith("/ack") || call.method === "DELETE");
	expect(changes.map(({ method, path, status }) => [method, path, status])).toEqual([
		...ids.map(id => ["POST", job + "/files/" + id + "/ack", 200]),
		["DELETE", job, 204],
	]);
	expect((await s.api(job)).status).toBe(404);
	expect(existsSync(join(s.store, id))).toBe(false);
	await s.stopAndCheckStore();
}

test("authenticates submissions and publishes both verified tracks with progress", async () => {
	const s = await fixture();
	const denied = await s.download(randomUUID());
	expect(denied.code).toBe(1);
	expect(denied.stderr).toContain("HTTP 401");
	expect(s.traffic.requests).toMatchObject([{ method: "POST", path: "/v1/jobs", status: 401 }]);
	expect(denied.stdout).not.toContain("Job ");
	expect(readdirSync(s.output)).toEqual([]);
	await s.stopAndCheckStore();

	const valid = await fixture();
	const result = await valid.download();
	expect(result).toMatchObject({ code: 0, stderr: "" });
	const submissions = valid.traffic.requests.filter(call => call.path === "/v1/jobs");
	expect(submissions).toMatchObject([{ method: "POST", status: 202 }]);
	expect(JSON.parse(submissions[0]!.body)).toEqual(playlist);
	const ids = checkProgress(result.stdout);
	checkOutput(valid.output);
	await checkCleanup(valid, jobId(result.stdout), ids);
});

test("reconnects from the last event and resumes the interrupted file with a byte range", async () => {
	const s = await fixture("interrupt");
	const result = await s.download();
	expect(result).toMatchObject({ code: 0, stderr: "" });
	const id = jobId(result.stdout);
	const job = "/v1/jobs/" + id;
	const ids = checkProgress(result.stdout);
	const { cutAfter, requests } = s.traffic;
	expect(requests.filter(call => call.path === "/v1/jobs")).toHaveLength(1);
	expect(cutAfter).toMatch(/^[1-9]\d*$/);
	expect(result.stdout.indexOf("Progress 75%")).toBeGreaterThan(result.stdout.indexOf("Ready " + ids[0]));
	const streams = requests.filter(call => call.path === job + "/events");
	expect(streams.map(call => [call.cursor, call.status])).toEqual([[undefined, 200], [cutAfter, 200]]);
	const files = requests.filter(call => call.method === "GET" && call.path.startsWith(job + "/files/"));
	expect(files.map(call => [call.path, call.range, call.status, call.contentRange])).toEqual([
		[job + "/files/" + ids[0], undefined, 200, undefined],
		[job + "/files/" + ids[0], `bytes=${prefix}-`, 206, `bytes ${prefix}-${size - 1}/${size}`],
		[job + "/files/" + ids[1], undefined, 200, undefined],
	]);
	checkOutput(s.output);
	await checkCleanup(s, id, ids);
});

test("rejects corruption and resumes the retained job after a SQLite restart", async () => {
	const s = await fixture("corrupt");
	const failure = await s.download();
	expect(failure.code).toBe(1);
	expect(failure.stderr).toContain("SHA-256 verification failed");
	const id = jobId(failure.stdout);
	const job = "/v1/jobs/" + id;
	const { requests } = s.traffic;
	const manifest = await (await s.api(job + "/files")).json() as {
		files: { fileId: string; relativePath: string; status: string }[];
	};
	expect(manifest.files).toMatchObject([
		{ relativePath: tracks[0], status: "acknowledged" },
		{ relativePath: tracks[1], status: "ready" },
	]);
	const ids = manifest.files.map(file => file.fileId);
	const partial = `.deemix-worker-${id}-${ids[1]}.part`;
	expect(readdirSync(s.output).sort()).toEqual([partial, tracks[0]]);
	const corrupt = readFileSync(join(s.output, partial));
	expect(corrupt.length).toBe(size);
	expect(digest(corrupt)).not.toBe(digest(Buffer.alloc(size, 100)));
	expect(requests.filter(call => call.path.endsWith("/ack"))).toMatchObject([
		{ path: job + "/files/" + ids[0] + "/ack", status: 200 },
	]);
	expect(requests.some(call => call.method === "DELETE")).toBe(false);
	expect(await (await s.api(job)).json()).toMatchObject({ status: "completed" });
	expect((await s.api(job, "DELETE")).status).toBe(409);
	checkOutput(join(s.store, id));

	await s.restart();
	expect(await (await s.api(job + "/files")).json()).toEqual(manifest);
	// Follow the documented recovery step for a known corrupt full-sized partial.
	unlinkSync(join(s.output, partial));
	const resumed = await s.cli(["resume", id, "--output", s.output]);
	expect(resumed).toMatchObject({ code: 0, stderr: "" });
	expect(resumed.stdout).toContain("Completed. Verified 2 files.");
	expect(requests.filter(call => call.path === "/v1/jobs")).toHaveLength(1);
	checkOutput(s.output);
	await checkCleanup(s, id, ids);
});

test("cancels queued and running jobs explicitly and advances the queue", async () => {
	const s = await fixture();
	async function submit() {
		const response = await s.api("/v1/jobs", "POST", playlist);
		expect(response.status).toBe(202);
		return (await response.json() as { jobId: string }).jobId;
	}
	async function snapshot(id: string) {
		return (await s.api("/v1/jobs/" + id)).json();
	}
	async function events(id: string) {
		const response = await s.api(`/v1/jobs/${id}/events`);
		expect(response.status).toBe(200);
		return [...(await response.text()).matchAll(/^data: (.*)$/gm)].map(match => {
			const event = JSON.parse(match[1]!);
			expect(event.jobId).toBe(id);
			return event.type;
		});
	}

	const active = await submit();
	const queued = await submit();
	const next = await submit();
	for (const [id, status] of [[queued, "queued"], [active, "running"]] as const) {
		expect(await snapshot(id)).toMatchObject({ status });
		expect(await s.cli(["cancel", id])).toEqual({ code: 0, stdout: `Cancelled ${id}\n`, stderr: "" });
		expect(await snapshot(id)).toMatchObject({ status: "cancelled" });
	}
	expect(s.traffic.requests).toMatchObject([queued, active].map(id => ({
		method: "POST", path: `/v1/jobs/${id}/cancel`, status: 200,
	})));
	expect((await events(next)).at(-1)).toBe("jobFinished");
	expect(await snapshot(next)).toMatchObject({ status: "completed" });
	expect(await events(queued)).toEqual(["jobQueued", "jobCancelled"]);
	expect(existsSync(join(s.store, queued))).toBe(false);
	const history = await events(active);
	expect(history[1]).toBe("jobStarted");
	expect(history.at(-1)).toBe("jobCancelled");
});
