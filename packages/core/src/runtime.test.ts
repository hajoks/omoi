import { describe, expect, it } from "vite-plus/test";
import { clearance } from "./disclosure.ts";
import { status } from "./log.ts";
import { createMemoryStore } from "./memory-store.ts";
import type { Hands, Harness, Publisher, PublishRequest } from "./ports.ts";
import { createRuntime, type RuntimeConfig } from "./runtime.ts";
import { createProcess, inbound } from "./testing.ts";

/** Replies with the text of everything it was sent. */
const echo: Harness = async (run) => {
	const pending = status(await run.read()).pendingInbound;
	const last = pending.at(-1);
	if (!last) return;
	await run.append([
		{ type: "taken", through: last.seq },
		{ type: "output", text: pending.map((entry) => entry.event.text).join("+") },
		{ type: "settled" },
	]);
};

/** Everything that outlives a process. */
const createWorld = () => {
	const clock = { at: 1_000 };
	const store = createMemoryStore({ now: () => clock.at });
	const posts = new Map<string, PublishRequest>();
	const publish: Publisher = async (request) => {
		if (!posts.has(request.idempotencyKey)) posts.set(request.idempotencyKey, request);
		return { ref: request.idempotencyKey };
	};
	const parked: string[] = [];
	const hands: Hands = {
		provision: async () => ({ exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }),
		park: async (sessionId) => void parked.push(sessionId),
	};
	const texts = () => [...posts.values()].map((post) => post.text);
	const runtime = (overrides: Partial<RuntimeConfig> = {}) =>
		createRuntime({
			store,
			harness: echo,
			hands,
			publish,
			now: () => clock.at,
			onError: () => {},
			...overrides,
		});
	return { clock, store, publish, hands, parked, posts, texts, runtime };
};

describe("runtime", () => {
	it("publishes one reply per event and leaves the session idle", async () => {
		const world = createWorld();
		const runtime = world.runtime();

		expect(await runtime.ingest(inbound("e1", "hi"))).toBe(true);
		expect(await runtime.ingest(inbound("e1", "hi"))).toBe(false);
		await runtime.settle();

		expect(world.texts()).toEqual(["hi"]);
		expect(await world.store.due(10)).toEqual([]);
		expect(world.parked).toEqual([]);
	});

	it("handles an event that arrives while its session is being worked on", async () => {
		const world = createWorld();
		let open = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const runtime = world.runtime({
			harness: async (run) => {
				await gate;
				await echo(run);
			},
		});

		await runtime.ingest(inbound("e1", "a"));
		// e2 lands after the harness has started but before it reads the log.
		await runtime.ingest(inbound("e2", "b"));
		open();
		await runtime.settle();
		expect(world.texts()).toEqual(["a+b"]);

		await runtime.ingest(inbound("e3", "c"));
		await runtime.settle();
		expect(world.texts()).toEqual(["a+b", "c"]);
	});

	it("retries a failed run after a growing delay", async () => {
		const world = createWorld();
		let attempts = 0;
		const runtime = world.runtime({
			retryBaseMs: 1_000,
			harness: async (run) => {
				attempts += 1;
				if (attempts <= 2) throw new Error("model unavailable");
				await echo(run);
			},
		});

		await runtime.ingest(inbound("e1", "hi"));
		await runtime.settle();
		await runtime.sweep();
		expect(attempts).toBe(1);

		world.clock.at += 1_000;
		await runtime.sweep();
		expect(attempts).toBe(2);

		world.clock.at += 1_999;
		await runtime.sweep();
		expect(attempts).toBe(2);

		world.clock.at += 1;
		await runtime.sweep();
		expect(world.texts()).toEqual(["hi"]);
	});

	it("gives up on a run that keeps failing and says so", async () => {
		const world = createWorld();
		const runtime = world.runtime({
			maxFailures: 2,
			retryBaseMs: 1,
			failureText: "failed",
			harness: async (run) => {
				await run.append([{ type: "taken", through: 1 }]);
				throw new Error("boom");
			},
		});

		await runtime.ingest(inbound("e1"));
		await runtime.settle();
		world.clock.at += 1;
		await runtime.sweep();
		await runtime.settle();

		expect(world.texts()).toEqual(["failed"]);
		expect(await world.store.due(10)).toEqual([]);
	});

	it("gives up on an output it cannot deliver", async () => {
		const world = createWorld();
		const runtime = world.runtime({
			maxFailures: 1,
			publish: async () => {
				throw new Error("slack is down");
			},
		});

		const sessionId = (await world.store.ingest(inbound("e1")))?.sessionId ?? "";
		await runtime.wake(sessionId);
		await runtime.settle();

		expect((await world.store.read(sessionId)).at(-1)).toMatchObject({
			type: "withheld",
			reason: "delivery failed",
		});
		expect(await world.store.due(10)).toEqual([]);
	});

	it("withholds an output the destination is not cleared for", async () => {
		const world = createWorld();
		const runtime = world.runtime({
			disclosure: clearance({
				levels: ["public", "internal"],
				of: (destination) => (destination.thread === "private" ? "internal" : "public"),
				notice: (blocked) => `withheld: ${blocked.join(",")}`,
			}),
		});

		const open = (await world.store.ingest(inbound("e1", "secret", "open")))?.sessionId ?? "";
		const closed = (await world.store.ingest(inbound("e2", "secret", "private")))?.sessionId ?? "";
		await runtime.label(open, "internal", "gitlab");
		await runtime.label(closed, "internal", "gitlab");
		await Promise.all([runtime.wake(open), runtime.wake(closed)]);

		expect(world.texts().toSorted()).toEqual(["secret", "withheld: internal"]);
		expect((await world.store.read(open)).at(-1)).toMatchObject({ type: "withheld" });
		expect((await world.store.read(closed)).at(-1)).toMatchObject({ type: "published" });
	});

	it("blocks a label it does not know", async () => {
		const policy = clearance({ levels: ["public", "internal"], of: () => "internal" });
		const destination = { kind: "test" };
		expect(await policy({ text: "", destination, labels: ["internal"] })).toEqual({ allow: true });
		expect(await policy({ text: "", destination, labels: ["mystery"] })).toMatchObject({
			allow: false,
		});
	});

	it("parks the sandbox only when the run used it", async () => {
		const world = createWorld();
		const runtime = world.runtime({
			harness: async (run) => {
				await (await run.sandbox()).exec({ command: "true" });
				await echo(run);
			},
		});
		const sessionId = (await world.store.ingest(inbound("e1")))?.sessionId ?? "";
		await runtime.wake(sessionId);
		expect(world.parked).toEqual([sessionId]);
	});

	it("lets a second runtime take over a session whose holder stalled", async () => {
		const world = createWorld();
		let open = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const stalled = world.runtime({
			leaseTtlMs: 10_000,
			harness: async (run) => {
				await gate;
				await echo(run);
			},
		});
		const healthy = world.runtime({ leaseTtlMs: 10_000 });

		const sessionId = (await world.store.ingest(inbound("e1", "hi")))?.sessionId ?? "";
		const stalledWake = stalled.wake(sessionId);
		await healthy.sweep();
		expect(world.texts()).toEqual([]);

		world.clock.at += 10_001;
		await healthy.sweep();
		expect(world.texts()).toEqual(["hi"]);

		// The stalled runtime wakes up holding a lease that is no longer its own.
		const settledLog = await world.store.read(sessionId);
		open();
		await stalledWake;
		expect(world.texts()).toEqual(["hi"]);
		expect(world.parked).toEqual([]);
		expect(await world.store.read(sessionId)).toEqual(settledLog);
	});

	it("publishes exactly once wherever the process dies", async () => {
		const clean = createWorld();
		const reference = createProcess();
		const first = clean.runtime({
			store: reference.guard(clean.store),
			publish: reference.guardFn(clean.publish),
		});
		await first.ingest(inbound("e1", "hi"));
		await first.settle();
		const steps = reference.calls();
		expect(steps).toBeGreaterThan(5);

		for (let budget = 0; budget <= steps; budget++) {
			const world = createWorld();
			const dying = createProcess(budget);
			const before = world.runtime({
				store: dying.guard(world.store),
				publish: dying.guardFn(world.publish),
			});
			await before.ingest(inbound("e1", "hi")).catch(() => {});
			await before.settle();

			// The sender redelivers, the dead holder's lease runs out, and a new process starts.
			world.clock.at += 30_001;
			const after = world.runtime();
			await after.ingest(inbound("e1", "hi"));
			await after.sweep();
			await after.settle();

			expect(world.texts(), `died after ${budget} calls`).toEqual(["hi"]);
			expect(await world.store.due(10), `died after ${budget} calls`).toEqual([]);
		}
	});
});
