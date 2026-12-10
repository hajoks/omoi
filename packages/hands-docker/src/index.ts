import { spawn } from "node:child_process";
import type { ExecResult, Hands, Sandbox } from "@omoi/core";

export type DockerHandsConfig = {
	image: string;
	/**
	 * The Docker network the sandbox joins. Make it an internal network whose only other
	 * member is the egress gateway, so that the gateway is the sandbox's only way out.
	 */
	network: string;
	/** Environment of the sandbox, typically what points it at the egress gateway. */
	env?: (sessionId: string) => Record<string, string>;
	/** Mount point of the session's volume, and where commands start. Default /workspace. */
	workdir?: string;
	/** Further `docker run` flags. Default: no capabilities, no privilege escalation, at most 512 processes. */
	runArgs?: readonly string[];
	/** The docker binary. Default "docker". */
	docker?: string;
};

const OUTPUT_LIMIT = 1_000_000;

const collect = (stream: NodeJS.ReadableStream): (() => string) => {
	const chunks: Buffer[] = [];
	let size = 0;
	stream.on("data", (chunk: Buffer) => {
		if (size < OUTPUT_LIMIT) chunks.push(chunk.subarray(0, OUTPUT_LIMIT - size));
		size += chunk.length;
	});
	return () => Buffer.concat(chunks).toString("utf8");
};

const run = (
	binary: string,
	args: readonly string[],
	options: { stdin?: string; signal?: AbortSignal } = {},
): Promise<ExecResult> =>
	new Promise((resolve, reject) => {
		const child = spawn(binary, args, {
			stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			...(options.signal ? { signal: options.signal } : {}),
		});
		const stdout = collect(child.stdout as NodeJS.ReadableStream);
		const stderr = collect(child.stderr as NodeJS.ReadableStream);
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ exitCode: code ?? 1, stdout: stdout(), stderr: stderr() }),
		);
		if (child.stdin) {
			// The command may exit without reading its input.
			child.stdin.on("error", () => {});
			child.stdin.end(options.stdin);
		}
	});

/** `destroy` removes the session's container and its workspace for good. */
export type DockerHands = Hands & { destroy: (sessionId: string) => Promise<void> };

export const containerName = (sessionId: string): string => `omoi-${sessionId}`;

/**
 * One container per session, with the workspace on a named volume. Parking removes the
 * container and keeps the volume, so the files outlive both the container and the runtime.
 */
export const createDockerHands = (config: DockerHandsConfig): DockerHands => {
	const docker = config.docker ?? "docker";
	const workdir = config.workdir ?? "/workspace";
	const runArgs = config.runArgs ?? [
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--pids-limit=512",
	];

	const must = async (args: readonly string[]): Promise<string> => {
		const result = await run(docker, args);
		if (result.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.trim()}`);
		return result.stdout.trim();
	};

	const ensure = async (sessionId: string): Promise<void> => {
		const name = containerName(sessionId);
		const state = await run(docker, ["inspect", "--format", "{{.State.Running}}", name]);
		if (state.exitCode === 0 && state.stdout.trim() === "true") return;
		if (state.exitCode === 0) {
			await must(["start", name]);
			return;
		}
		const env = Object.entries(config.env?.(sessionId) ?? {}).flatMap(([key, value]) => [
			"--env",
			`${key}=${value}`,
		]);
		await must([
			"run",
			"--detach",
			"--name",
			name,
			"--label",
			`omoi.session=${sessionId}`,
			"--network",
			config.network,
			"--volume",
			`${name}:${workdir}`,
			"--workdir",
			workdir,
			...runArgs,
			...env,
			config.image,
			"sleep",
			"infinity",
		]);
	};

	const sandbox = (sessionId: string): Sandbox => ({
		async exec({ command, stdin, timeoutMs, signal }) {
			// `timeout` runs inside the container, so the command dies there and not just the docker client.
			const seconds =
				timeoutMs === undefined ? undefined : Math.max(1, Math.ceil(timeoutMs / 1_000));
			const wrapped = seconds === undefined ? [] : ["timeout", "-s", "KILL", String(seconds)];
			const result = await run(
				docker,
				[
					"exec",
					...(stdin === undefined ? [] : ["--interactive"]),
					containerName(sessionId),
					...wrapped,
					"sh",
					"-c",
					command,
				],
				{ ...(stdin === undefined ? {} : { stdin }), ...(signal ? { signal } : {}) },
			);
			if (seconds !== undefined && result.exitCode === 137) {
				return { ...result, stderr: `${result.stderr}\nkilled after ${seconds}s`.trimStart() };
			}
			return result;
		},
	});

	const park = async (sessionId: string): Promise<void> => {
		const result = await run(docker, ["rm", "--force", containerName(sessionId)]);
		if (result.exitCode !== 0 && !result.stderr.includes("No such container")) {
			throw new Error(`docker rm failed: ${result.stderr.trim()}`);
		}
	};

	return {
		async provision(sessionId) {
			await ensure(sessionId);
			return sandbox(sessionId);
		},
		park,
		async destroy(sessionId) {
			await park(sessionId);
			await must(["volume", "rm", "--force", containerName(sessionId)]);
		},
	};
};
