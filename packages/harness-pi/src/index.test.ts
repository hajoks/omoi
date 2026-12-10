import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createMemoryStore,
	createRuntime,
	type Entry,
	type Hands,
	type Publisher,
	type RuntimeConfig,
	status,
} from "@omoi/core";
import { createProcess, inbound } from "@omoi/core/testing";
import { describe, expect, it } from "vite-plus/test";
import { createPiHarness, INTERRUPTED } from "./index.ts";

const STEPS = ["echo one > a", "echo two > b"];

/**
 * A model that is a function of its transcript, so that a restarted process gets the
 * same answers. It runs STEPS in order, repeats a step whose result came back as an
 * error, and then says "done".
 */
const scripted = (context: TranscriptContext) => {
	const succeeded = context.messages.filter(
		(message) => message.role === "toolResult" && !message.isError,
	).length;
	const step = STEPS[succeeded];
	return step === undefined
		? fauxAssistantMessage(fauxText("done"))
		: fauxAssistantMessage(fauxToolCall("bash", { command: step }), { stopReason: "toolUse" });
};

const createWorld = () => {
	const clock = { at: 1_000 };
	const store = createMemoryStore({ now: () => clock.at });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	let respond = scripted;
	const streamFn: StreamFn = (model, context, options) => {
		faux.setResponses([respond(context)]);
		return models.streamSimple(model, context, options);
	};

	const posts = new Map<string, string>();
	const publish: Publisher = async (request) => {
		if (!posts.has(request.idempotencyKey)) posts.set(request.idempotencyKey, request.text);
		return {};
	};
	const commands: string[] = [];
	const sandbox = {
		exec: async ({ command }: { command: string }) => {
			commands.push(command);
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	};

	const runtime = (process = createProcess(), overrides: Partial<RuntimeConfig> = {}) => {
		const guarded = process.guard(sandbox);
		const hands: Hands = { provision: async () => guarded, park: async () => {} };
		return createRuntime({
			store: process.guard(store),
			harness: createPiHarness({
				model: faux.getModel(),
				streamFn,
				systemPrompt: "You are a test agent.",
			}),
			hands,
			publish: process.guardFn(publish),
			now: () => clock.at,
			onError: () => {},
			...overrides,
		});
	};

	return {
		clock,
		store,
		commands,
		runtime,
		texts: () => [...posts.values()],
		setModel: (next: typeof scripted) => {
			respond = next;
		},
	};
};

const transcript = (entries: readonly Entry[]): AgentMessage[] =>
	entries.flatMap((entry) =>
		entry.type === "message" ? [entry.message as unknown as AgentMessage] : [],
	);

/** Every tool call is followed by exactly one result, before the next assistant message. */
const expectWellFormed = (messages: readonly AgentMessage[], hint: string): void => {
	let open: string[] = [];
	for (const message of messages) {
		if (message.role === "toolResult") {
			expect(open, hint).toContain(message.toolCallId);
			open = open.filter((id) => id !== message.toolCallId);
			continue;
		}
		expect(open, hint).toEqual([]);
		if (message.role === "assistant") {
			open = message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
		}
	}
	expect(open, hint).toEqual([]);
};

describe("pi harness", () => {
	it("writes the whole transcript to the log and publishes the final text", async () => {
		const world = createWorld();
		const runtime = world.runtime();
		const sessionId = (await world.store.ingest(inbound("e1", "go")))?.sessionId ?? "";
		await runtime.wake(sessionId);

		const entries = await world.store.read(sessionId);
		expect(entries.map((entry) => entry.type)).toEqual([
			"inbound",
			"taken",
			"message", // system
			"message", // user
			"message", // assistant: bash
			"message", // tool result
			"message", // assistant: bash
			"message", // tool result
			"message", // assistant: done
			"output",
			"settled",
			"published",
		]);
		expect(transcript(entries).map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(transcript(entries)[1]).toMatchObject({ role: "user", content: "U1: go" });
		expect(world.commands).toEqual(STEPS);
		expect(world.texts()).toEqual(["done"]);
	});

	it("continues the same transcript when the conversation goes on", async () => {
		const world = createWorld();
		const runtime = world.runtime();
		const sessionId = (await world.store.ingest(inbound("e1", "go")))?.sessionId ?? "";
		await runtime.wake(sessionId);
		await world.store.ingest(inbound("e2", "again"));
		await runtime.wake(sessionId);

		const messages = transcript(await world.store.read(sessionId));
		expect(messages.filter((message) => message.role === "system")).toHaveLength(1);
		expect(messages.slice(-2).map((message) => message.role)).toEqual(["user", "assistant"]);
		expect(world.texts()).toEqual(["done", "done"]);
	});

	it("leaves a failed model call out of the log and lets the runtime retry", async () => {
		const world = createWorld();
		world.setModel(() =>
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
		);
		const errors: unknown[] = [];
		const runtime = world.runtime(createProcess(), {
			onError: (error) => errors.push(error),
			retryBaseMs: 10,
		});
		const sessionId = (await world.store.ingest(inbound("e1", "go")))?.sessionId ?? "";
		await runtime.wake(sessionId);

		expect(errors).toMatchObject([{ message: "overloaded" }]);
		expect(transcript(await world.store.read(sessionId)).map((message) => message.role)).toEqual([
			"system",
			"user",
		]);
		expect(status(await world.store.read(sessionId)).running).toBe(true);

		world.setModel(scripted);
		world.clock.at += 10;
		await runtime.sweep();
		expect(world.texts()).toEqual(["done"]);
	});

	it("resumes wherever the process dies, publishing once", async () => {
		const clean = createWorld();
		const reference = createProcess();
		const first = clean.runtime(reference);
		await first.ingest(inbound("e1", "go"));
		await first.settle();
		const steps = reference.calls();
		expect(clean.texts()).toEqual(["done"]);
		expect(steps).toBeGreaterThan(15);

		let interruptions = 0;
		for (let budget = 0; budget <= steps; budget++) {
			const hint = `died after ${budget} of ${steps} calls`;
			const world = createWorld();
			const dying = world.runtime(createProcess(budget));
			await dying.ingest(inbound("e1", "go")).catch(() => {});
			await dying.settle();

			// The sender redelivers, the dead holder's lease runs out, and a new process starts.
			world.clock.at += 30_001;
			const next = world.runtime();
			await next.ingest(inbound("e1", "go"));
			await next.sweep();
			await next.settle();

			const sessionId = (await world.store.due(10))[0];
			expect(sessionId, hint).toBeUndefined();
			expect(world.texts(), hint).toEqual(["done"]);

			// A step runs once, or twice when the process died between running it and recording the result.
			for (const step of STEPS) {
				const runs = world.commands.filter((command) => command === step).length;
				expect(runs, hint).toBeGreaterThanOrEqual(1);
				expect(runs, hint).toBeLessThanOrEqual(2);
			}
			expect(world.commands.length, hint).toBeLessThanOrEqual(STEPS.length + 1);

			const entries = await world.store.read(
				(await world.store.ingest(inbound("probe")))?.sessionId ?? "",
			);
			const messages = transcript(entries);
			expectWellFormed(messages, hint);
			interruptions += messages.filter(
				(message) =>
					message.role === "toolResult" && JSON.stringify(message.content).includes(INTERRUPTED),
			).length;
		}
		// Some of those deaths must have landed between a tool call and its result.
		expect(interruptions).toBeGreaterThan(0);
	});
});
