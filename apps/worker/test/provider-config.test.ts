import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { readConfig } from "../src/config.js";

const program = { entry: new URL("./offline-provider.ts", import.meta.url) };
const token = randomUUID();

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "credential-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "arl");
	const data = join(root, "data");
	const env = {
		WORKER_TOKEN: token, WORKER_DEEMIX_JOBS: "true", WORKER_DEEZER_ARL_FILE: file, WORKER_DATA_DIR: data,
	};
	const write = (value: string) => writeFileSync(file, value, { mode: 0o600 });
	return { env, file, data, root, write };
}

test.each(["", "0", "1", "TRUE", "yes", " true", "false "])("rejects malformed provider flag %#", value => {
	expect(() => readConfig({ WORKER_TOKEN: token, WORKER_DEEMIX_JOBS: value })).toThrow();
});

test("refuses missing, conflicting or disabled provider configuration before opening storage", () => {
	const { env, write, data } = fixture();
	write(randomUUID());
	expect(() => readConfig(env)).toThrow();
	expect(() => readConfig({ ...env, WORKER_MOCK_JOBS: "true" }, program)).toThrow();
	for (const path of [undefined, "", "arl"]) {
		expect(() => readConfig({ ...env, WORKER_DEEZER_ARL_FILE: path }, program)).toThrow();
	}
	expect(existsSync(data)).toBe(false);
});

test("ignores a path alone, including in mock mode, without requiring an activation program", () => {
	const { env } = fixture();
	for (const value of [undefined, "false"]) {
		const disabled = { ...env, WORKER_DEEMIX_JOBS: value };
		expect(readConfig(disabled).runner).toBeUndefined();
		expect(readConfig({ ...disabled, WORKER_MOCK_JOBS: "true" }).runner).toBeTypeOf("function");
	}
});

test.each(["", "\n", "a\n\n", "a\nb", "\tx", "x ", "x;y", "x,y", "x\\y", 'x"y', "é", "x\0", "x".repeat(4097), token])(
	"rejects empty, unsafe, oversized and reused credentials privately %#", value => {
		const { env, write } = fixture();
		write(value);
		expect(() => readConfig(env, program)).toThrow(/^Invalid provider credential$/);
	}
);

test.each(["directory", "symlink", "symlink parent", "hardlink", "permissions", "unreadable", "fifo", "data", "aliased data"])(
	"refuses unsafe credential file or location %s", kind => {
		const { env, file, data, root, write } = fixture();
		if (kind === "directory") mkdirSync(file);
		else if (kind === "fifo") execFileSync("mkfifo", [file]);
		else {
			write(randomUUID());
			if (kind === "permissions") chmodSync(file, 0o640);
			if (kind === "unreadable") chmodSync(file, 0);
			if (kind === "hardlink") linkSync(file, file + ".link");
			if (kind === "symlink") {
				renameSync(file, file + ".real");
				symlinkSync(file + ".real", file);
			}
			if (kind === "symlink parent") {
				symlinkSync(root, join(root, "alias"));
				env.WORKER_DEEZER_ARL_FILE = join(root, "alias", "arl");
			}
			if (kind === "data") env.WORKER_DATA_DIR = root;
			if (kind === "aliased data") {
				symlinkSync(root, data);
				env.WORKER_DATA_DIR = data;
			}
		}
		expect(() => readConfig(env, program)).toThrow(/^Invalid provider credential$/);
	}
);

test.each(["", "\n", "\r\n"])("accepts a private cookie with optional final newline %#", ending => {
	const { env, file, write } = fixture();
	write(randomUUID() + "+/=" + ending);
	chmodSync(file, 0o400);
	expect(readConfig(env, program).runner).toBeTypeOf("function");
});

test("the Node entry refuses provider mode before credential access, storage, listening or outbound connections", () => {
	const { env, write, data } = fixture();
	write(randomUUID());
	const guard = new URL("../../../docker/trial/guard.mjs", import.meta.url).href;
	const result = spawnSync(process.execPath, ["--import", "tsx", "--import", guard, "src/index.ts"], {
		env, timeout: 10_000, encoding: "utf8",
	});
	expect(result.status).toBe(1);
	expect(result.stderr.trim()).toBe("Worker startup failed. Check worker configuration.");
	expect(result.stdout).toBe("");
	expect(existsSync(data)).toBe(false);
}, 15_000);
