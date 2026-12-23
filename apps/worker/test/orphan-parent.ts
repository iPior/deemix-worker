import { providerRunner } from "../src/provider.js";

const [directory, marker] = process.argv.slice(2);
const run = providerRunner({
	entry: new URL(marker!.startsWith("stream") ? "./engine-provider.ts" : "./orphan-provider.ts", import.meta.url), execArgv: ["--import", "tsx"],
}, () => marker!);
await run({
	jobId: "fixture", createdAt: new Date().toISOString(), status: "queued",
	url: "https://deezer.com/playlist/1", bitrate: "320",
}, new AbortController().signal, () => {}, { directory: directory!, track() {}, complete() {} });
