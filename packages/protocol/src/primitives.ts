import { z } from "zod";

export const JobIdSchema = z.uuid();
export const FileIdSchema = z.uuid();
export const EventIdSchema = z.int().positive();
export const TimestampSchema = z.iso.datetime();
export const BitrateSchema = z.enum(["128", "320", "flac"]);
export const PlaylistUrlSchema = z.string().regex(
	/^https:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}\/)?playlist\/[1-9]\d*\/?$/
);
export const FileSizeSchema = z.int().nonnegative();
export const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

const reservedName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

export const RelativePathSchema = z.string().refine((path) =>
	path.split("/").every((part) =>
		part.length > 0 &&
		!/[<>:"\\|?*]|[. ]$/u.test(part) &&
		!/\p{Cc}/u.test(part) &&
		!reservedName.test(part)
	), "Expected a portable relative file path"
);

export type JobId = z.infer<typeof JobIdSchema>;
export type FileId = z.infer<typeof FileIdSchema>;
export type EventId = z.infer<typeof EventIdSchema>;
export type Bitrate = z.infer<typeof BitrateSchema>;
