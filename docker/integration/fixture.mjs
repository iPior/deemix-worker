// Synthetic provider IPC peer. No SDK, external input or playable audio.
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trialWriter } from "../../apps/worker/dist/trial-storage.js";
import { check, fixtureScope } from "./policy.mjs";

process.on("disconnect", () => process.exit(1));
const [{ job, arl, directory }] = await once(process, "message");
const inventory = fixtureScope(0);
const [account, phase] = arl.split(".");
check(account === inventory.account && job.url === inventory.url);
if (phase === "revoked") {
	appendFileSync("/tmp/attempts", "x");
	process.exit(1);
}
check(phase === "first" || phase === "second");
process.send({ type: "authenticated" });
check((await once(process, "message"))[0] === "run");

// Hold one job across abrupt shutdown, and another for explicit cancellation.
// A stale credential on recovery would stall the queued 320 job again.
if ((phase === "first" && job.bitrate === "320") || (phase === "second" && job.bitrate === "128")) {
	process.send({ type: "progress", percent: 1 });
	writeFileSync("/tmp/" + job.jobId, String(process.pid), { flag: "wx" });
	await once(process, "disconnect");
}
const deny = () => process.exit(1);
const write = trialWriter(directory, async name => {
	process.send({ type: "own", name });
	check((await once(process, "message"))[0] === name);
}, deny, () => process.exit(2), [arl, directory]);
for (const position of inventory.tracks) {
	const lossless = job.bitrate === "flac";
	const name = "track-0" + position + (lossless ? ".flac" : ".mp3");
	const bytes = Buffer.alloc(512 * 1024);
	if (lossless) {
		bytes.write("fLaC");
		bytes.writeUInt32BE(0x80000022, 4);
		bytes.writeUInt16BE(0xfff8, 42);
	} else bytes.writeUInt32BE(job.bitrate === "128" ? 0xfffb9000 : 0xfffbe000);
	bytes[64] = position;
	await write(join(directory, name), [bytes]);
	process.send({ type: "file", name });
	process.send({ type: "progress", percent: position * 50 });
}
process.send({ type: "done", result: { successfulTracks: inventory.tracks.length, failedTracks: 0 } });
