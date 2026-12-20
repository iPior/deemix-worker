import { isIPv4 } from "node:net";
import { CancelledJobSchema, CreateJobSchema, JobIdSchema, QueuedJobSchema } from "@deemix-worker/protocol";
import { Command, CommanderError } from "commander";
import { prepareOutput } from "./files.js";
import { check, CliError, WorkerApi } from "./http.js";
import { follow } from "./jobs.js";

interface Options {
	server: string;
	allowInsecureHttp?: boolean;
	output: string;
	bitrate: string;
}

function origin(options: Options) {
	const { server } = options;
	const address = URL.parse(server);
	check(address && /^https?:\/\/[^@/?#\\\s]+\/?$/i.test(server) && !address.username && !address.password,
		"Expected an HTTP(S) server origin without credentials, path or query.");
	const host = address.hostname;
	const local = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
	check(address.protocol === "https:" || local || options.allowInsecureHttp,
		"Use HTTPS outside loopback or opt in with --allow-insecure-http.");
	return address.origin;
}

function parseId(api: WorkerApi, value: string) {
	const id = JobIdSchema.safeParse(value);
	check(id.success, "Invalid job ID.");
	api.checkReference(id.data);
	return id.data;
}

export async function main(args: string[], token: string | undefined, signal: AbortSignal) {
	let code = 0;
	let progressLine = false;

	// Filter the complete rendered text, including credentials embedded in
	// other values. The replacement cannot occur in a valid bearer token.
	function write(stream: NodeJS.WritableStream, text: string) {
		stream.write(token ? text.replaceAll(token, "***") : text);
	}

	function report(line: string, progress = false) {
		const redraw = "\r\x1b[2K";
		const live = progress && process.stdout.isTTY && !(token && redraw.includes(token));
		write(process.stdout, (progressLine ? redraw : "") + line + (live ? "" : "\n"));
		progressLine = Boolean(live);
	}

	function connect(options: Options) {
		check(token && /^[A-Za-z0-9._~+/-]+=*$/.test(token), "Set a valid DEEMIX_WORKER_TOKEN.");
		return new WorkerApi(origin(options), token, signal);
	}

	const program = new Command()
		.name("deemix-worker")
		.description("Transfer playlists from a remote worker. Set DEEMIX_WORKER_TOKEN for authentication.")
		.configureOutput({ writeOut: text => write(process.stdout, text), writeErr: () => {} })
		.exitOverride();

	function command(name: string, description: string) {
		return program.command(name).description(description)
			.allowExcessArguments(false)
			.requiredOption("--server <origin>", "worker HTTPS origin or loopback HTTP")
			.option("--allow-insecure-http", "send the bearer token over non-loopback HTTP");
	}

	command("download <url>", "Submit a playlist and transfer its files")
		.requiredOption("--output <directory>", "local destination")
		.option("--bitrate <quality>", "128, 320 or flac", "flac")
		.action(async (url: string, options: Options) => {
			const api = connect(options);
			const request = CreateJobSchema.safeParse({ url, bitrate: options.bitrate });
			check(request.success, "Invalid playlist URL or bitrate.");
			const root = prepareOutput(options.output);
			const job = await api.json("", QueuedJobSchema, { method: "POST", body: JSON.stringify(request.data) });
			check(job.url === url && job.bitrate === options.bitrate);
			api.checkReference(job.jobId);
			report("Job " + job.jobId);
			code = await follow(api, root, job, report);
		});

	command("resume <jobId>", "Continue a retained job and verify existing files")
		.requiredOption("--output <directory>", "original local destination")
		.action(async (value: string, options: Options) => {
			const api = connect(options);
			const jobId = parseId(api, value);
			const root = prepareOutput(options.output);
			report("Job " + jobId);
			code = await follow(api, root, jobId, report);
		});

	command("cancel <jobId>", "Cancel a queued or running job on the worker")
		.action(async (value: string, options: Options) => {
			const api = connect(options);
			const jobId = parseId(api, value);
			const reply = await api.json(`/${jobId}/cancel`, CancelledJobSchema, { method: "POST" });
			check(reply.jobId === jobId);
			report("Cancelled " + jobId);
		});

	try {
		await program.parseAsync(args, { from: "user" });
		return code;
	} catch (error) {
		if (progressLine) write(process.stdout, "\n");
		if (signal.aborted) {
			write(process.stderr, "Interrupted. Resume with the job ID if available.\n");
			return 130;
		}
		if (error instanceof CommanderError && error.exitCode === 0) return 0;
		const message = error instanceof CliError ? error.message : error instanceof CommanderError
			? "Invalid arguments. See deemix-worker --help."
			: "Operation failed. Check the output directory and worker response.";
		write(process.stderr, message + "\n");
		return 1;
	}
}
