import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
	FileEntrySchema, JobEventSchema, JobSchema, RelativePathSchema, type Job, type JobEvent,
} from "@deemix-worker/protocol";
import type { FileIdentity, OwnedPath, StoredFile } from "./files.js";

// One row per retained job. Each transition replaces the whole record in one
// autocommit statement, including the event and any file it announces.
export interface JobRecord {
	job: Job;
	history: JobEvent[];
	files: StoredFile[];
	directory?: FileIdentity;
	owned?: OwnedPath[];
	terminalOrder?: number;
	ttlSeconds?: number;
	deleting?: boolean;
}

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error("Invalid worker storage");
}

function validateIdentity(stat: FileIdentity) {
	check(Number.isInteger(stat.dev) && Number.isInteger(stat.ino) && Number.isFinite(stat.birthtimeMs));
}

// Validate the whole store before allowing recovery to touch any payload.
function decode(id: unknown, json: unknown) {
	check(typeof json === "string");
	const record: JobRecord = JSON.parse(json);
	const { job, history, files, directory, terminalOrder, deleting } = record;
	JobSchema.parse(job);
	check(job.jobId === id && Array.isArray(history) && Array.isArray(files));
	if (directory !== undefined) validateIdentity(directory);
	const owned = new Map<string, OwnedPath>();
	if (record.owned !== undefined) {
		check(Array.isArray(record.owned));
		for (const item of record.owned) {
			RelativePathSchema.parse(item.name);
			validateIdentity(item.stat);
			const parent = item.name.substring(0, item.name.lastIndexOf("/"));
			check(!parent || owned.get(parent)?.directory);
			check(typeof item.directory === "boolean" && !owned.has(item.name));
			owned.set(item.name, item);
		}
	}
	const paths = new Set<string>();
	const ids = new Set<string>();
	let fileIndex = 0;
	let status: Job["status"] = "queued";
	for (const [i, event] of history.entries()) {
		JobEventSchema.parse(event);
		check(event.jobId === id && event.id === i + 1);
		if (!i) {
			check(event.type === "jobQueued");
			continue;
		}
		if (status === "queued") check(event.type === "jobStarted" || event.type === "jobCancelled");
		else check(status === "running" && event.type !== "jobQueued" && event.type !== "jobStarted");
		switch (event.type) {
			case "jobStarted":
				status = "running";
				break;
			case "fileReady": {
				const { entry, stat } = files[fileIndex++]!;
				FileEntrySchema.parse(entry);
				validateIdentity(stat);
				const output = owned.get(entry.relativePath);
				check(output && !output.directory && output.stat.ino === stat.ino && output.stat.dev === stat.dev
					&& output.stat.birthtimeMs === stat.birthtimeMs);
				check(Number.isFinite(stat.ctimeMs) && Number.isFinite(stat.mtimeMs) && stat.size === entry.size);
				check(isDeepStrictEqual(event.data, { ...entry, status: "ready" }));
				check(!ids.has(entry.fileId) && !paths.has(entry.relativePath));
				ids.add(entry.fileId);
				paths.add(entry.relativePath);
				break;
			}
			case "jobCancelled":
				status = "cancelled";
				break;
			case "jobFailed":
				check(job.status === "failed" && isDeepStrictEqual(job.error, event.data));
				status = "failed";
				break;
			case "jobFinished":
				check(job.status === "completed" && isDeepStrictEqual(job.summary, event.data));
				status = "completed";
				break;
		}
	}
	check(history.length && status === job.status && fileIndex === files.length);
	check(!files.length || directory || files.every(file => file.entry.status === "acknowledged"));
	if (status === "queued" || status === "running") {
		check(terminalOrder === undefined && deleting === undefined && record.ttlSeconds === undefined);
		check(status !== "queued" || !directory);
	} else {
		check(terminalOrder && Number.isSafeInteger(terminalOrder) && terminalOrder > 0);
		check(deleting === undefined || deleting === true);
		if (record.ttlSeconds !== undefined) check(Number.isSafeInteger(record.ttlSeconds) && record.ttlSeconds > 0);
	}
	return record;
}

const schema = "CREATE TABLE jobs (position INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, state TEXT NOT NULL) STRICT";

function prepareDirectory(parent: string, provider: boolean) {
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	check(lstatSync(parent).isDirectory());
	const root = join(realpathSync(parent), provider ? "deemix-worker-provider" : "deemix-worker");
	const path = join(root, "jobs.sqlite");
	const fresh = !lstatSync(root, { throwIfNoEntry: false });
	if (fresh) mkdirSync(root, { mode: 0o700 });
	const directory = lstatSync(root);
	check(directory.isDirectory() && (directory.mode & 0o777) === 0o700);
	accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
	if (fresh) closeSync(openSync(path, "wx", 0o600));
	// SQLite may recover a hot rollback journal when acquiring the first lock.
	for (const suffix of ["", "-journal", "-wal", "-shm"]) {
		const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
		if (suffix && !stat) continue;
		check(stat?.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600);
		check(!suffix || suffix === "-journal");
		accessSync(path + suffix, constants.R_OK | constants.W_OK);
	}
	return { root, path, fresh };
}

export class JobStore {
	private readonly db: DatabaseSync;
	readonly root: string;

	constructor(parent: string, provider = false) {
		const { root, path, fresh } = prepareDirectory(resolve(parent), provider);
		this.root = root;
		this.db = new DatabaseSync(path);
		try {
			// Retain SQLite's exclusive lock until close. The OS releases it on crash.
			this.db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
			// Reject a renamed store from the other mode. Legacy mock databases use SQLite's default ID.
			const applicationId = provider ? 0x44575031 : 0;
			if (fresh) this.db.exec(schema + "; PRAGMA user_version=1; PRAGMA application_id=" + applicationId);
			check(this.db.prepare("PRAGMA application_id").get()?.application_id === applicationId);
			check(this.db.prepare("PRAGMA user_version").get()?.user_version === 1);
			check(this.db.prepare("PRAGMA quick_check").get()?.quick_check === "ok");
			const objects = this.db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL").all();
			check(objects.length === 1 && objects[0]?.sql === schema);
			this.db.exec("COMMIT");
		} catch (error) {
			this.close();
			throw error;
		}
	}

	load() {
		const rows = this.db.prepare("SELECT id, state FROM jobs ORDER BY position").all();
		check(rows.length <= 100);
		const records = rows.map(row => decode(row.id, row.state));
		const terminal = records.flatMap(record => record.terminalOrder ?? []);
		check(new Set(terminal).size === terminal.length);
		const active = records.filter(record => !record.terminalOrder);
		check(active.slice(1).every(record => record.job.status === "queued"));
		return records;
	}

	// Never make an eviction visible unless admission commits with it.
	save(record: JobRecord, victim?: string) {
		if (!victim) return this.write(record);
		this.db.exec("BEGIN");
		try {
			this.delete(victim);
			this.write(record);
			this.db.exec("COMMIT");
		} catch (error) {
			if (this.db.isTransaction) this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private write(record: JobRecord) {
		this.db.prepare("INSERT INTO jobs(id, state) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state")
			.run(record.job.jobId, JSON.stringify(record));
	}

	delete(id: string) {
		this.db.prepare("DELETE FROM jobs WHERE id=?").run(id);
	}

	close() {
		this.db.close();
	}
}
