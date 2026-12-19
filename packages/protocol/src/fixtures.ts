import type { CreateJob, FileEntry, ProtocolError } from "./index.js";

export const jobId = "550e8400-e29b-41d4-a716-446655440000";
export const timestamp = "2026-12-19T15:00:00.000Z";
export const request = {
	url: "https://www.deezer.com/playlist/123456",
	bitrate: "flac",
} satisfies CreateJob;

export const file = {
	fileId: "550e8400-e29b-41d4-a716-446655440001",
	relativePath: "Artist/Album/01 - Song.flac",
	size: 1024,
	sha256: "ab".repeat(32),
	status: "ready",
} satisfies FileEntry;

export const error = {
	code: "INTERNAL_ERROR",
	message: "Internal worker error.",
} satisfies ProtocolError;
