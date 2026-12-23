// Exit with a distinct status on any forbidden startup side effect.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Server, Socket } from "node:net";

const open = fs.openSync;
fs.openSync = function (path, ...args) {
	if (path === process.env.WORKER_DEEZER_ARL_FILE || String(path).startsWith("/proc/self/fd/")) process.exit(81);
	return open(path, ...args);
};
Server.prototype.listen = () => process.exit(82);
Socket.prototype.connect = () => process.exit(83);
syncBuiltinESMExports();
