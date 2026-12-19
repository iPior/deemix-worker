import { expect, test } from "vitest";
import { FileAckSchema, FileEntrySchema, FileManifestSchema, FileParamsSchema } from "./index.js";
import { file, jobId } from "./fixtures.js";

test("represents a manifest and job-scoped acknowledgement", () => {
	const params = { jobId, fileId: file.fileId };
	expect(FileParamsSchema.parse(params)).toEqual(params);
	const ack = { ...params, status: "acknowledged" };
	expect(FileAckSchema.parse(ack)).toEqual(ack);
	for (const status of ["ready", "acknowledged"]) {
		const manifest = { jobId, files: [{ ...file, status }] };
		expect(FileManifestSchema.parse(manifest)).toEqual(manifest);
	}
	expect(FileAckSchema.safeParse({ ...ack, status: "ready" }).success).toBe(false);
	expect(FileAckSchema.safeParse({ ...ack, jobId: undefined }).success).toBe(false);
});

test.each([
	"", ".", "..", "../file", "a/../b", "a/./b", "a//b", "a/", "/tmp/song",
	"C:/Music", "C:\\Music", "C:relative", "\\\\server\\share", "a\\..\\b",
	"file:stream", "a\0b", "a\nb", "dir./file", "dir /file", "NUL.mp3", "com1",
])("rejects unsafe path %j", (relativePath) => {
	expect(FileEntrySchema.safeParse({ ...file, relativePath }).success).toBe(false);
});

test.each([
	{ size: -1 }, { size: 0.1 }, { size: 2 ** 53 }, { sha256: "ab" },
	{ sha256: "g".repeat(64) }, { fileId: "other" }, { downloadPath: "/tmp/song" },
])("rejects invalid metadata %j", (fields) => {
	expect(FileEntrySchema.safeParse({ ...file, ...fields }).success).toBe(false);
});
