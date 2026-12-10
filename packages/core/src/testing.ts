import { describe, expect, it } from "vite-plus/test";
import type { InboundEvent } from "./log.ts";
import { isLeaseLost, type Store } from "./store.ts";

/**
 * A stand-in for one OS process, for crash tests. Wrap everything through which the
 * process touches the outside world. Once `budget` calls have gone through, every
 * further call rejects without doing anything, which is what the world sees when the
 * process dies between two calls.
 */
export const createProcess = (budget = Number.POSITIVE_INFINITY) => {
	let calls = 0;
	const step = (): void => {
		calls += 1;
		if (calls > budget) throw new Error("process is dead");
	};
	const guard = <T extends object>(target: T): T =>
		new Proxy(target, {
			get(inner, key, receiver) {
				const value: unknown = Reflect.get(inner, key, receiver);
				if (typeof value !== "function") return value;
				return async (...args: unknown[]) => {
					step();
					return (value as (...a: unknown[]) => unknown).apply(inner, args);
				};
			},
		});
	const guardFn =
		<A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
		async (...args: A): Promise<R> => {
			step();
			return fn(...args);
		};
	return { guard, guardFn, calls: () => calls, dead: () => calls > budget };
};

export const inbound = (id: string, text = "hello", sessionKey = "thread-1"): InboundEvent => ({
	id,
	sessionKey,
	actor: "U1",
	text,
	replyTo: { kind: "test", thread: sessionKey },
});

/** The behaviour every store has to have. Call it from a test file. */
export const storeContract = (
	name: string,
	make: (now: () => number) => Store | Promise<Store>,
): void => {
	describe(`${name} store`, () => {
		const setup = async () => {
			const clock = { at: 1_000 };
			const store = await make(() => clock.at);
			const first = await store.ingest(inbound("e1"));
			if (!first) throw new Error("first ingest was dropped");
			return { clock, store, sessionId: first.sessionId };
		};

		it("drops an event it has already seen", async () => {
			const { store, sessionId } = await setup();
			expect(await store.ingest(inbound("e1"))).toBeNull();
			expect(await store.read(sessionId)).toHaveLength(1);
		});

		it("keeps one session per key and numbers its entries from 1", async () => {
			const { store, sessionId } = await setup();
			expect(await store.ingest(inbound("e2"))).toEqual({ sessionId });
			const other = await store.ingest(inbound("e3", "hi", "thread-2"));
			expect(other?.sessionId).not.toBe(sessionId);
			const entries = await store.read(sessionId);
			expect(entries.map((entry) => entry.seq)).toEqual([1, 2]);
			expect(entries[0]).toMatchObject({ type: "inbound", event: inbound("e1"), at: 1_000 });
		});

		it("gives the lease to one holder at a time", async () => {
			const { clock, store, sessionId } = await setup();
			const lease = await store.acquire(sessionId, 100);
			expect(lease).not.toBeNull();
			expect(await store.acquire(sessionId, 100)).toBeNull();
			clock.at += 101;
			const next = await store.acquire(sessionId, 100);
			expect(next?.token).toBeGreaterThan(lease?.token ?? 0);
		});

		it("lets a released lease be taken at once", async () => {
			const { store, sessionId } = await setup();
			const lease = await store.acquire(sessionId, 100);
			if (!lease) throw new Error("no lease");
			await store.release(lease);
			expect(await store.acquire(sessionId, 100)).not.toBeNull();
		});

		it("extends a lease on renewal", async () => {
			const { clock, store, sessionId } = await setup();
			const lease = await store.acquire(sessionId, 100);
			if (!lease) throw new Error("no lease");
			clock.at += 90;
			expect(await store.renew(lease, 100)).toBe(true);
			clock.at += 90;
			expect(await store.acquire(sessionId, 100)).toBeNull();
		});

		it("rejects writes from a lease that was taken over", async () => {
			const { clock, store, sessionId } = await setup();
			const stale = await store.acquire(sessionId, 100);
			if (!stale) throw new Error("no lease");
			clock.at += 101;
			const fresh = await store.acquire(sessionId, 100);
			if (!fresh) throw new Error("no lease");

			const failure = await store
				.append(stale, [{ type: "settled" }])
				.catch((error: unknown) => error);
			expect(isLeaseLost(failure)).toBe(true);
			expect(isLeaseLost(await store.markIdle(stale, 1).catch((error: unknown) => error))).toBe(
				true,
			);
			expect(await store.renew(stale, 100)).toBe(false);

			// A late release from the old holder must not free the new holder's lease.
			await store.release(stale);
			expect(await store.acquire(sessionId, 100)).toBeNull();
			expect(await store.append(fresh, [{ type: "settled" }])).toHaveLength(1);
		});

		it("still accepts writes from an expired lease that nobody took over", async () => {
			const { clock, store, sessionId } = await setup();
			const lease = await store.acquire(sessionId, 100);
			if (!lease) throw new Error("no lease");
			clock.at += 500;
			expect(await store.append(lease, [{ type: "settled" }])).toHaveLength(1);
		});

		it("appends several entries as one", async () => {
			const { store, sessionId } = await setup();
			const lease = await store.acquire(sessionId, 100);
			if (!lease) throw new Error("no lease");
			const added = await store.append(lease, [
				{ type: "taken", through: 1 },
				{ type: "message", message: { role: "user", content: ["x", null, 1.5, true] } },
				{ type: "output", text: "hi" },
				{ type: "settled" },
			]);
			expect(added.map((entry) => entry.seq)).toEqual([2, 3, 4, 5]);
			expect(await store.read(sessionId)).toHaveLength(5);
			expect((await store.read(sessionId))[2]).toMatchObject({
				type: "message",
				message: { role: "user", content: ["x", null, 1.5, true] },
			});
		});

		it("records labels without a lease", async () => {
			const { store, sessionId } = await setup();
			await store.acquire(sessionId, 100);
			await store.record(sessionId, { type: "label", label: "internal", source: "gitlab" });
			expect((await store.read(sessionId)).at(-1)).toMatchObject({
				type: "label",
				label: "internal",
				seq: 2,
			});
		});

		it("reports a session as due until it is marked idle at its head", async () => {
			const { clock, store, sessionId } = await setup();
			expect(await store.due(10)).toEqual([sessionId]);

			const lease = await store.acquire(sessionId, 100);
			if (!lease) throw new Error("no lease");
			expect(await store.due(10)).toEqual([]);

			await store.ingest(inbound("e2"));
			expect(await store.markIdle(lease, 1)).toBe(false);
			expect(await store.markIdle(lease, 2)).toBe(true);
			await store.release(lease);
			expect(await store.due(10)).toEqual([]);

			await store.ingest(inbound("e3"));
			expect(await store.due(10)).toEqual([sessionId]);

			// A holder that died keeps the session until its lease runs out.
			await store.acquire(sessionId, 100);
			expect(await store.due(10)).toEqual([]);
			clock.at += 101;
			expect(await store.due(10)).toEqual([sessionId]);
		});
	});
};
