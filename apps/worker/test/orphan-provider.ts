import { appendFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { Deezer } from "deezer-sdk";
import { serveProvider } from "../src/provider-job.js";

function active(port: number): Promise<never> {
	const socket = connect(port, "127.0.0.1");
	socket.once("connect", () => {
		socket.write(String(process.pid) + "\n");
		setInterval(() => {
			appendFileSync(join(process.env.DEEMIX_MUSIC_DIR!, "writes"), ".");
			socket.write(".");
		}, 10);
	});
	return new Promise(() => {});
}

Deezer.prototype.loginViaArl = arl => active(Number(arl.split("-")[1]));
serveProvider();
