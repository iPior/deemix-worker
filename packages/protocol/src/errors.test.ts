import { expect, test } from "vitest";
import { ErrorCodeSchema, errorMessages, ProtocolErrorSchema } from "./index.js";
import { error } from "./fixtures.js";

test("each known code has a public message", () => {
	for (const code of ErrorCodeSchema.options) {
		const response = { code, message: errorMessages[code] };
		expect(ProtocolErrorSchema.parse(response)).toEqual(response);
	}
});

test.each([
	{ code: "UNKNOWN" }, { stack: "trace" }, { message: "Failed at /private/path" },
	{ message: errorMessages.UNAUTHORIZED },
])("rejects non-public errors %j", (fields) => {
	expect(ProtocolErrorSchema.safeParse({ ...error, ...fields }).success).toBe(false);
});
