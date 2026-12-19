import { z } from "zod";

export const ErrorCodeSchema = z.enum([
	"INVALID_REQUEST",
	"UNAUTHORIZED",
	"UNSUPPORTED_URL",
	"JOB_NOT_FOUND",
	"FILE_NOT_FOUND",
	"INVALID_JOB_STATE",
	"RATE_LIMITED",
	"INSUFFICIENT_STORAGE",
	"INTERNAL_ERROR",
]);

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

// Only these messages may cross the wire. Never forward an engine exception.
export const errorMessages: Readonly<Record<ErrorCode, string>> = {
	INVALID_REQUEST: "Invalid request.",
	UNAUTHORIZED: "Authentication required.",
	UNSUPPORTED_URL: "Unsupported playlist URL.",
	JOB_NOT_FOUND: "Job not found.",
	FILE_NOT_FOUND: "File not found.",
	INVALID_JOB_STATE: "Operation unavailable in the current job state.",
	RATE_LIMITED: "Too many requests.",
	INSUFFICIENT_STORAGE: "Insufficient storage.",
	INTERNAL_ERROR: "Internal worker error.",
};

export const ProtocolErrorSchema = z.strictObject({
	code: ErrorCodeSchema,
	message: z.string(),
}).refine(({ code, message }) => message === errorMessages[code]);

export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;
