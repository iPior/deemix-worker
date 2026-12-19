import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { readConfig } from "../src/config.js";

const WORKER_TOKEN = randomUUID();

test("defaults to loopback and port 6595", () => {
	const { host, port, token } = readConfig({ WORKER_TOKEN });
	expect({ host, port }).toEqual({ host: "127.0.0.1", port: 6595 });
	expect(token === WORKER_TOKEN).toBe(true);
});

test.each(["192.168.1.4", "fd00::1"])("accepts explicit IP %s and port", host => {
	const config = readConfig({ WORKER_TOKEN, WORKER_HOST: host, WORKER_PORT: "65535" });
	expect(config.host).toBe(host);
	expect(config.port).toBe(65535);
});

test.each([undefined, "", "  ", "two words", "trailing ", "line\nbreak", "☃"])(
	"rejects missing or unusable bearer token %#",
	value => {
		expect(() => readConfig({ WORKER_TOKEN: value })).toThrow(/WORKER_TOKEN/);
	}
);

test.each(["", "localhost", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "::ffff:0:0"])(
	"rejects invalid or wildcard host %s",
	WORKER_HOST => {
		expect(() => readConfig({ WORKER_TOKEN, WORKER_HOST })).toThrow(/WORKER_HOST/);
	}
);

test.each(["", "0", "-1", "65536", "1.5", "1e3", "123abc", " 80"])(
	"rejects invalid port %s",
	WORKER_PORT => {
		expect(() => readConfig({ WORKER_TOKEN, WORKER_PORT })).toThrow(/WORKER_PORT/);
	}
);
