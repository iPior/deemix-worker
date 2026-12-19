import { z } from "zod";
import {
	FileIdSchema, FileSizeSchema, JobIdSchema, RelativePathSchema, Sha256Schema,
} from "./primitives.js";

export const FileParamsSchema = z.strictObject({
	jobId: JobIdSchema,
	fileId: FileIdSchema,
});

export const FileEntrySchema = z.strictObject({
	fileId: FileIdSchema,
	relativePath: RelativePathSchema,
	size: FileSizeSchema,
	sha256: Sha256Schema,
	status: z.enum(["ready", "acknowledged"]),
});

export const FileManifestSchema = z.strictObject({
	jobId: JobIdSchema,
	files: z.array(FileEntrySchema),
});

export const FileAckSchema = FileParamsSchema.extend({
	status: z.literal("acknowledged"),
});

export type FileParams = z.infer<typeof FileParamsSchema>;
export type FileEntry = z.infer<typeof FileEntrySchema>;
export type FileManifest = z.infer<typeof FileManifestSchema>;
export type FileAck = z.infer<typeof FileAckSchema>;
