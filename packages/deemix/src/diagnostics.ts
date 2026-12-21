import type { Listener } from "./types/listener.js";

// A title or artist can contain an entire signed URL, including a signature
// in the path. Omit the whole display field instead of parsing out query keys.
function displayValue(value: unknown) {
	if (typeof value === "string") {
		const text = value.replace(/[\t\r\n]/g, "");
		if (/https?(?::|%3a)(?:[\\/]|%2f)|\/\/[^\s/]+\.[^\s/]/i.test(text)) {
			return "[URL omitted]";
		}
	}
	if (value !== null && typeof value === "object") return "[omitted]";
	return value;
}

export function diagnosticFields(fields: Record<string, unknown>) {
	return Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [key, displayValue(value)])
	);
}

export function listenerData(fields: Record<string, unknown>) {
	const safe = diagnosticFields(fields);
	if (fields.data && typeof fields.data === "object") {
		safe.data = diagnosticFields(fields.data as Record<string, unknown>);
	}
	// File completion carries operational paths that the worker must open.
	for (const path of ["downloadPath", "extrasPath"]) {
		if (typeof fields[path] === "string") safe[path] = fields[path];
	}
	return safe;
}

export function notify(listener: Listener, event: string, fields: Record<string, unknown>) {
	listener.send(event, listenerData(fields));
}
