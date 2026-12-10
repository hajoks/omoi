import { destinationAt, type Entry, type EntryOf, type InboundEvent, status } from "./log.ts";
import type { Disclosure, Hands, Harness, Publisher, Run, Sandbox } from "./ports.ts";
import { isLeaseLost, type Lease, leaseLost, type Store } from "./store.ts";

export type RuntimeConfig = {
	store: Store;
	harness: Harness;
	hands: Hands;
	publish: Publisher;
	/** Allows everything when omitted. */
	disclosure?: Disclosure;
	/** How long a dead runtime keeps a session before another may take it over. */
	leaseTtlMs?: number;
	sweepIntervalMs?: number;
	/** Failures in a row on one step before the runtime gives up on that step. */
	maxFailures?: number;
	/** Delay before the first retry. It doubles with each further failure. */
	retryBaseMs?: number;
	/** Published when a run is given up on. */
	failureText?: string;
	now?: () => number;
	onError?: (error: unknown, sessionId?: string) => void;
};

export type Runtime = {
	/** Record an inbound event and start working on its session. False when the event was a duplicate. */
	ingest: (event: InboundEvent) => Promise<boolean>;
	/** Record that data carrying `label` entered the session. */
	label: (sessionId: string, label: string, source: string) => Promise<void>;
	/** Work on one session until nothing is left to do, or until it fails. Never rejects. */
	wake: (sessionId: string) => Promise<void>;
	/** Wake every session that has unhandled entries and no live holder. */
	sweep: () => Promise<void>;
	/** Resolves once no session is being worked on. */
	settle: () => Promise<void>;
	start: () => void;
	/** Abort the work in progress. Sessions resume on the next start. */
	stop: () => Promise<void>;
};

export const createRuntime = (config: RuntimeConfig): Runtime => {
	const { store, harness, hands, publish } = config;
	const disclosure: Disclosure = config.disclosure ?? (() => ({ allow: true }));
	const leaseTtlMs = config.leaseTtlMs ?? 30_000;
	const sweepIntervalMs = config.sweepIntervalMs ?? 5_000;
	const maxFailures = config.maxFailures ?? 5;
	const retryBaseMs = config.retryBaseMs ?? 2_000;
	const failureText = config.failureText ?? "Sorry, I could not finish this request.";
	const now = config.now ?? Date.now;
	const onError = config.onError ?? ((error) => console.error(error));

	const retries = new Map<string, { failures: number; notBefore: number }>();
	const inFlight = new Map<string, { done: Promise<void>; abort: AbortController }>();
	/** Sessions woken while already in flight here. They get one more pass. */
	const again = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let stopping = false;

	const deliver = async (
		lease: Lease,
		entries: readonly Entry[],
		output: EntryOf<"output">,
		labels: readonly string[],
	): Promise<void> => {
		const destination = destinationAt(entries, output.seq);
		if (!destination) {
			await store.append(lease, [
				{ type: "withheld", output: output.seq, reason: "no destination" },
			]);
			return;
		}
		const key = `${lease.sessionId}:${output.seq}`;
		const verdict = await disclosure({ text: output.text, destination, labels });
		if (verdict.allow) {
			const { ref } = await publish({ destination, text: output.text, idempotencyKey: key });
			await store.append(lease, [
				{ type: "published", output: output.seq, ...(ref === undefined ? {} : { ref }) },
			]);
			return;
		}
		if (verdict.notice !== undefined) {
			await publish({ destination, text: verdict.notice, idempotencyKey: `${key}:notice` });
		}
		await store.append(lease, [{ type: "withheld", output: output.seq, reason: verdict.reason }]);
	};

	const drive = async (lease: Lease, run: Run): Promise<void> => {
		let harnessRanAt = -1;
		for (;;) {
			const entries = await store.read(lease.sessionId);
			const current = status(entries);
			if (current.pendingInbound.length > 0 || current.running) {
				if (current.head === harnessRanAt)
					throw new Error("harness returned without writing anything");
				harnessRanAt = current.head;
				await harness(run);
				continue;
			}
			const [output] = current.pendingOutputs;
			if (output) {
				await deliver(lease, entries, output, current.labels);
				continue;
			}
			if (await store.markIdle(lease, current.head)) return;
		}
	};

	/** Close whatever step keeps failing, so the session can move on. */
	const giveUp = async (lease: Lease): Promise<void> => {
		const current = status(await store.read(lease.sessionId));
		const lastInbound = current.pendingInbound.at(-1);
		if (lastInbound || current.running) {
			await store.append(lease, [
				...(lastInbound ? [{ type: "taken", through: lastInbound.seq } as const] : []),
				{ type: "output", text: failureText },
				{ type: "settled" },
			]);
			return;
		}
		const [output] = current.pendingOutputs;
		if (output) {
			await store.append(lease, [
				{ type: "withheld", output: output.seq, reason: "delivery failed" },
			]);
		}
	};

	const work = async (sessionId: string, abort: AbortController): Promise<void> => {
		let lease: Lease | null = null;
		let lost = false;
		let provisioned = false;
		let sandbox: Promise<Sandbox> | undefined;
		let beat: ReturnType<typeof setInterval> | undefined;
		try {
			lease = await store.acquire(sessionId, leaseTtlMs);
			if (!lease) return;
			const held = lease;
			beat = setInterval(() => {
				store.renew(held, leaseTtlMs).then(
					(alive) => {
						if (!alive) abort.abort(leaseLost(sessionId));
					},
					// A failed renewal is retried on the next beat. The ttl is the backstop.
					() => {},
				);
			}, leaseTtlMs / 3);

			const run: Run = {
				sessionId,
				read: () => store.read(sessionId),
				append: (bodies) => store.append(held, bodies),
				sandbox: () => {
					provisioned = true;
					const pending = (sandbox ??= hands.provision(sessionId));
					pending.catch(() => {
						if (sandbox === pending) sandbox = undefined;
					});
					return pending;
				},
				signal: abort.signal,
			};

			try {
				await drive(held, run);
				retries.delete(sessionId);
			} catch (error) {
				if (isLeaseLost(error) || abort.signal.aborted) {
					lost = isLeaseLost(error) || isLeaseLost(abort.signal.reason);
					return;
				}
				onError(error, sessionId);
				const failures = (retries.get(sessionId)?.failures ?? 0) + 1;
				if (failures < maxFailures) {
					retries.set(sessionId, {
						failures,
						notBefore: now() + retryBaseMs * 2 ** (failures - 1),
					});
					return;
				}
				retries.delete(sessionId);
				await giveUp(held);
				again.add(sessionId);
			}
		} catch (error) {
			lost = isLeaseLost(error);
			if (!lost) onError(error, sessionId);
		} finally {
			clearInterval(beat);
			// Once the lease is lost the sandbox belongs to whoever took the session over.
			if (provisioned && !lost)
				await hands.park(sessionId).catch((error) => onError(error, sessionId));
			if (lease) await store.release(lease).catch(() => {});
		}
	};

	const wake = (sessionId: string): Promise<void> => {
		const running = inFlight.get(sessionId);
		if (running) {
			again.add(sessionId);
			return running.done;
		}
		const abort = new AbortController();
		const done = work(sessionId, abort).finally(() => {
			inFlight.delete(sessionId);
			if (again.delete(sessionId) && !stopping) void wake(sessionId);
		});
		inFlight.set(sessionId, { done, abort });
		return done;
	};

	const sweep = async (): Promise<void> => {
		const at = now();
		const due = await store.due(100);
		await Promise.all(due.filter((id) => (retries.get(id)?.notBefore ?? 0) <= at).map(wake));
	};

	const settle = async (): Promise<void> => {
		while (inFlight.size > 0)
			await Promise.all([...inFlight.values()].map((flight) => flight.done));
	};

	return {
		async ingest(event) {
			const accepted = await store.ingest(event);
			if (!accepted) return false;
			void wake(accepted.sessionId);
			return true;
		},
		label: (sessionId, label, source) => store.record(sessionId, { type: "label", label, source }),
		wake,
		sweep,
		settle,
		start() {
			stopping = false;
			const tick = () => void sweep().catch((error) => onError(error));
			timer = setInterval(tick, sweepIntervalMs);
			tick();
		},
		async stop() {
			stopping = true;
			clearInterval(timer);
			for (const flight of inFlight.values()) flight.abort.abort(new Error("runtime stopped"));
			await settle();
		},
	};
};
