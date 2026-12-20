#!/usr/bin/env node
import { main } from "../dist/cli.js";

const controller = new AbortController();
process.on("SIGINT", () => controller.abort());
process.exitCode = await main(process.argv.slice(2), process.env.DEEMIX_WORKER_TOKEN, controller.signal);
