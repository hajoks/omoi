import {
	Agent,
	type AgentMessage,
	type AgentTool,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	cleanupSessionResources,
	type Model,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type Harness,
	type InboundEvent,
	type Json,
	type RunBody,
	type Sandbox,
	status,
} from "@omoi/core";
import { sandboxTools } from "./tools.ts";

export { sandboxTools } from "./tools.ts";

export type PiHarnessConfig = {
	model: Model<any>;
	/** For example `models.streamSimple.bind(models)` from pi-ai. */
	streamFn: StreamFn;
	/** Fixed for a session once its first run has started. */
	systemPrompt: string;
	thinkingLevel?: ThinkingLevel;
	/** The tools of one run. Defaults to `sandboxTools`. */
	tools?: (sandbox: () => Promise<Sandbox>) => AgentTool<any>[];
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	/** How an inbound event reads to the model. */
	render?: (event: InboundEvent) => string;
};

export const INTERRUPTED =
	"This tool call was interrupted before its result was recorded. It may or may not have taken effect. Check the current state before you repeat it.";

const entry = (message: AgentMessage): RunBody => ({
	type: "message",
	message: message as unknown as Json,
});

const toolCalls = (message: AssistantMessage) =>
	message.content.filter((block) => block.type === "toolCall");

/** Error results for the tool calls of the last assistant message that never got a result. */
const interrupted = (transcript: readonly AgentMessage[]): ToolResultMessage[] => {
	const at = transcript.findLastIndex((message) => message.role === "assistant");
	const assistant = transcript[at];
	if (assistant?.role !== "assistant") return [];
	const answered = new Set(
		transcript
			.slice(at + 1)
			.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])),
	);
	return toolCalls(assistant)
		.filter((call) => !answered.has(call.id))
		.map((call) => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: INTERRUPTED }],
			isError: true,
			timestamp: Date.now(),
		}));
};

/** The assistant message that ends a run, and what the run has to say. */
const closing = (message: AssistantMessage): RunBody[] => {
	const said = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
	return [...(said ? [{ type: "output", text: said } as const] : []), { type: "settled" }];
};

const isFinal = (message: AssistantMessage): boolean =>
	toolCalls(message).length === 0 &&
	(message.stopReason === "stop" || message.stopReason === "length");

/**
 * A harness on pi's agent loop. The session log holds pi's transcript verbatim, one
 * `message` entry per item, so a run resumes from wherever the log ends: a tool call
 * whose result is missing is answered with an error, and the model decides what to do.
 */
export const createPiHarness = (config: PiHarnessConfig): Harness => {
	const render = config.render ?? ((event: InboundEvent) => `${event.actor}: ${event.text}`);
	const tools = config.tools ?? sandboxTools;

	return async (run) => {
		const entries = await run.read();
		const logged = entries.flatMap((item) =>
			item.type === "message" ? [item.message as unknown as AgentMessage] : [],
		);

		const agent = new Agent({
			initialState: {
				systemPrompt: config.systemPrompt,
				model: config.model,
				thinkingLevel: config.thinkingLevel ?? "off",
				tools: tools(run.sandbox),
				messages: logged,
			},
			streamFn: config.streamFn,
			sessionId: run.sessionId,
			...(config.getApiKey ? { getApiKey: config.getApiKey } : {}),
		});

		// On a session's first run pi puts the system prompt at the head of the transcript.
		const seeded =
			agent.state.messages.length > logged.length ? agent.state.messages.slice(0, 1) : [];
		const pending = status(entries).pendingInbound;
		const opening: AgentMessage[] = [
			...seeded,
			...interrupted(logged),
			...pending.map((item) => ({
				role: "user" as const,
				content: render(item.event),
				timestamp: Date.now(),
			})),
		];
		const transcript = [...logged, ...opening];
		const start: RunBody[] = [
			...pending.slice(-1).map((item) => ({ type: "taken" as const, through: item.seq })),
			...opening.map(entry),
		];

		const last = transcript.at(-1);
		if (last?.role !== "user" && last?.role !== "toolResult") {
			// Nothing for the model to answer. Close the run with what the transcript ends on.
			await run.append([
				...start,
				...(last?.role === "assistant" ? closing(last) : [{ type: "settled" } as const]),
			]);
			return;
		}
		if (start.length > 0) await run.append(start);
		agent.state.messages = transcript;

		let failure: unknown;
		agent.subscribe(async (event) => {
			if (event.type !== "message_end" || failure !== undefined) return;
			const message = event.message;
			if (
				message.role === "assistant" &&
				(message.stopReason === "error" || message.stopReason === "aborted")
			) {
				failure = new Error(message.errorMessage ?? `model call ${message.stopReason}`);
				return;
			}
			try {
				const end = message.role === "assistant" && isFinal(message) ? closing(message) : [];
				await run.append([entry(message), ...end]);
			} catch (error) {
				failure = error;
				agent.abort();
			}
		});

		run.signal.throwIfAborted();
		const abort = () => agent.abort();
		run.signal.addEventListener("abort", abort, { once: true });
		try {
			await agent.continue();
		} finally {
			run.signal.removeEventListener("abort", abort);
			// pi-ai keeps per-session provider state in memory. The log is all this harness needs.
			cleanupSessionResources(run.sessionId);
		}
		run.signal.throwIfAborted();
		if (failure !== undefined) throw failure;
	};
};
