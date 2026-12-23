import { isIP, SocketAddress } from "node:net";
import { readArl } from "./credential.js";
import { providerRunner, type ProviderProgram } from "./provider.js";
import { mockRunner } from "./queue.js";

function isInterfaceAddress(host: string) {
	switch (isIP(host)) {
		case 4:
			return host !== "0.0.0.0";
		case 6: {
			// Collapse alternate spellings of the IPv6 and IPv4-mapped wildcards.
			const { address } = new SocketAddress({ address: host, family: "ipv6" });
			return address !== "::" && address !== "::ffff:0.0.0.0";
		}
		default:
			return false;
	}
}

function positiveInteger(name: string, value: string) {
	const n = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
		throw new Error(`${name} must be a positive integer`);
	}
	return n;
}

export function readConfig(env: NodeJS.ProcessEnv, program?: ProviderProgram) {
	const host = env.WORKER_HOST ?? "127.0.0.1";
	const port = env.WORKER_PORT ?? "6595";
	const token = env.WORKER_TOKEN;

	if (!isInterfaceAddress(host)) throw new Error("WORKER_HOST must be a specific IP address");
	if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
		throw new Error("WORKER_PORT must be a decimal port from 1 to 65535");
	}
	if (!token || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
		throw new Error("WORKER_TOKEN must be a nonempty bearer token");
	}
	const dataDir = env.WORKER_DATA_DIR;
	if (dataDir !== undefined && !dataDir.trim()) throw new Error("WORKER_DATA_DIR must be nonempty");
	const mockJobs = env.WORKER_MOCK_JOBS === "true";
	const flag = env.WORKER_DEEMIX_JOBS ?? "false";
	if (flag !== "true" && flag !== "false") throw new Error("Invalid WORKER_DEEMIX_JOBS");
	const provider = flag === "true";
	let runner = mockJobs ? mockRunner : undefined;
	if (provider) {
		const path = env.WORKER_DEEZER_ARL_FILE;
		if (mockJobs || !program || !path) throw new Error("Provider jobs unavailable");
		const credential = () => readArl(path, token, dataDir);
		credential(); // Fail before opening storage or recovering jobs. Never cache the value.
		runner = providerRunner(program, credential, [token, path]);
	}
	return {
		host, port: Number(port), token, mockJobs, runner, dataDir, provider,
		maxTransfers: positiveInteger("WORKER_MAX_TRANSFERS", env.WORKER_MAX_TRANSFERS ?? "3"),
		ttlSeconds: positiveInteger("WORKER_FILE_TTL_SECONDS", env.WORKER_FILE_TTL_SECONDS ?? "86400"),
	};
}
