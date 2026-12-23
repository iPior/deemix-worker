import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";

const maxLength = 4096;

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Invalid provider credential");
}

// Pin each directory while opening the next component. O_NOFOLLOW alone
// only protects the last component of a path.
function openPrivateFile(path: string) {
	check(process.platform === "linux" && path.startsWith("/") && resolve(path) === path);
	let fd = openSync("/", constants.O_DIRECTORY);
	try {
		const components = path.slice(1).split("/");
		for (const [index, component] of components.entries()) {
			const flags = index === components.length - 1 ? constants.O_NONBLOCK : constants.O_DIRECTORY;
			const next = openSync(`/proc/self/fd/${fd}/${component}`, flags | constants.O_NOFOLLOW);
			closeSync(fd);
			fd = next;
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

export function readArl(path: string, token: string, dataDir?: string) {
	const bytes = Buffer.alloc(maxLength + 3);
	try {
		if (dataDir !== undefined) {
			const data = resolve(dataDir);
			let existing = data;
			while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
			check(realpathSync(existing) === existing && relative(data, path).startsWith("../"));
		}
		check(!/^deemix-worker-[a-zA-Z0-9]{6}\//.test(relative(realpathSync(tmpdir()), path)));
		const fd = openPrivateFile(path);
		try {
			const stat = fstatSync(fd);
			check(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid!());
			check([0o400, 0o600].includes(stat.mode & 0o7777) && stat.size > 0 && stat.size < bytes.length);
			let length = 0;
			while (length < bytes.length) {
				const count = readSync(fd, bytes, length, bytes.length - length, null);
				if (!count) break;
				length += count;
			}
			check(length === stat.size && realpathSync(`/proc/self/fd/${fd}`) === path);
			const value = bytes.toString("latin1", 0, length).replace(/\r?\n$/, "");
			// RFC 6265 cookie-octet, excluding whitespace and separators.
			check(value.length <= maxLength && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(value));
			check(value !== token);
			return value;
		} finally {
			closeSync(fd);
		}
	} catch {
		throw new Error("Invalid provider credential");
	} finally {
		bytes.fill(0);
	}
}
