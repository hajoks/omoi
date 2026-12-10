import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExecResult, Sandbox } from "@omoi/core";

const LIMIT = 30_000;

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const head = (text: string): string =>
	text.length <= LIMIT
		? text
		: `${text.slice(0, LIMIT)}\n[truncated: ${text.length - LIMIT} more characters]`;

const tail = (text: string): string =>
	text.length <= LIMIT
		? text
		: `[truncated: ${text.length - LIMIT} earlier characters]\n${text.slice(-LIMIT)}`;

const text = (value: string, isError = false): AgentToolResult<undefined> => ({
	content: [{ type: "text", text: value }],
	details: undefined,
	...(isError ? { isError } : {}),
});

const failed = (result: ExecResult): AgentToolResult<undefined> =>
	text(tail(`exit code ${result.exitCode}\n${result.stderr || result.stdout}`.trimEnd()), true);

/** bash, read, write and edit, all running in the session's sandbox. */
export const sandboxTools = (sandbox: () => Promise<Sandbox>): AgentTool<any>[] => {
	const exec = async (
		command: string,
		options: { stdin?: string; timeoutMs?: number; signal?: AbortSignal } = {},
	) => (await sandbox()).exec({ command, ...options });

	const bash: AgentTool<any> = {
		name: "bash",
		label: "Bash",
		description:
			"Run a shell command in the sandbox and return its output. The working directory and files persist between calls.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string", description: "The command line to run." },
				timeout_seconds: {
					type: "number",
					description: "Kill the command after this long. Default 120.",
				},
			},
			required: ["command"],
			additionalProperties: false,
		},
		execute: async (_id, params: { command: string; timeout_seconds?: number }, signal) => {
			const result = await exec(params.command, {
				timeoutMs: (params.timeout_seconds ?? 120) * 1_000,
				...(signal ? { signal } : {}),
			});
			const output = tail([result.stdout, result.stderr].filter(Boolean).join("\n").trimEnd());
			if (result.exitCode !== 0)
				return text(`exit code ${result.exitCode}\n${output}`.trimEnd(), true);
			return text(output || "(no output)");
		},
	};

	const read: AgentTool<any> = {
		name: "read",
		label: "Read",
		description: "Read a text file from the sandbox.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		},
		execute: async (_id, params: { path: string }, signal) => {
			const result = await exec(`cat -- ${quote(params.path)}`, signal ? { signal } : {});
			return result.exitCode === 0 ? text(head(result.stdout)) : failed(result);
		},
	};

	const put = (path: string, content: string, signal?: AbortSignal): Promise<ExecResult> =>
		exec(`mkdir -p -- "$(dirname -- ${quote(path)})" && cat > ${quote(path)}`, {
			stdin: content,
			...(signal ? { signal } : {}),
		});

	const write: AgentTool<any> = {
		name: "write",
		label: "Write",
		description: "Create or overwrite a text file in the sandbox. Parent directories are created.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: false,
		},
		execute: async (_id, params: { path: string; content: string }, signal) => {
			const result = await put(params.path, params.content, signal);
			return result.exitCode === 0 ? text(`wrote ${params.path}`) : failed(result);
		},
	};

	const edit: AgentTool<any> = {
		name: "edit",
		label: "Edit",
		description: "Replace one exact occurrence of a string in a text file in the sandbox.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string" },
				old_text: { type: "string", description: "Must occur exactly once in the file." },
				new_text: { type: "string" },
			},
			required: ["path", "old_text", "new_text"],
			additionalProperties: false,
		},
		execute: async (_id, params: { path: string; old_text: string; new_text: string }, signal) => {
			const current = await exec(`cat -- ${quote(params.path)}`, signal ? { signal } : {});
			if (current.exitCode !== 0) return failed(current);
			const count = current.stdout.split(params.old_text).length - 1;
			if (params.old_text === "" || count !== 1) {
				return text(
					`old_text occurs ${count} times in ${params.path}; it must occur exactly once`,
					true,
				);
			}
			const result = await put(
				params.path,
				current.stdout.replace(params.old_text, () => params.new_text),
				signal,
			);
			return result.exitCode === 0 ? text(`edited ${params.path}`) : failed(result);
		},
	};

	return [bash, read, write, edit];
};
