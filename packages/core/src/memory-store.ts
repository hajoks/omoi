import { randomUUID } from "node:crypto";
import type { Entry, EntryBody } from "./log.ts";
import { type Lease, leaseLost, type Store } from "./store.ts";

type Session = {
	entries: Entry[];
	idleThrough: number;
	token: number;
	/** 0 when nobody holds the lease. */
	leasedUntil: number;
};

/** A store that lives in process memory. For tests, and as the reference for what a store must do. */
export const createMemoryStore = (options: { now?: () => number } = {}): Store => {
	const now = options.now ?? Date.now;
	const sessions = new Map<string, Session>();
	const idsByKey = new Map<string, string>();
	const seenEvents = new Set<string>();

	const session = (sessionId: string): Session => {
		const found = sessions.get(sessionId);
		if (!found) throw new Error(`unknown session ${sessionId}`);
		return found;
	};

	const held = (lease: Lease): Session => {
		const found = session(lease.sessionId);
		if (found.token !== lease.token) throw leaseLost(lease.sessionId);
		return found;
	};

	const push = (target: Session, bodies: readonly EntryBody[]): Entry[] => {
		const at = now();
		const added = bodies.map((body, index) => ({
			...structuredClone(body),
			seq: target.entries.length + index + 1,
			at,
		}));
		target.entries.push(...added);
		return structuredClone(added);
	};

	return {
		async ingest(event) {
			if (seenEvents.has(event.id)) return null;
			seenEvents.add(event.id);
			let sessionId = idsByKey.get(event.sessionKey);
			if (!sessionId) {
				sessionId = randomUUID();
				idsByKey.set(event.sessionKey, sessionId);
				sessions.set(sessionId, { entries: [], idleThrough: 0, token: 0, leasedUntil: 0 });
			}
			push(session(sessionId), [{ type: "inbound", event }]);
			return { sessionId };
		},

		async record(sessionId, body) {
			push(session(sessionId), [body]);
		},

		async read(sessionId) {
			return structuredClone(session(sessionId).entries);
		},

		async acquire(sessionId, ttlMs) {
			const target = session(sessionId);
			if (target.leasedUntil > now()) return null;
			target.token += 1;
			target.leasedUntil = now() + ttlMs;
			return { sessionId, token: target.token };
		},

		async renew(lease, ttlMs) {
			const target = session(lease.sessionId);
			if (target.token !== lease.token) return false;
			target.leasedUntil = now() + ttlMs;
			return true;
		},

		async release(lease) {
			const target = session(lease.sessionId);
			if (target.token === lease.token) target.leasedUntil = 0;
		},

		async append(lease, bodies) {
			return push(held(lease), bodies);
		},

		async markIdle(lease, head) {
			const target = held(lease);
			if (target.entries.length !== head) return false;
			target.idleThrough = head;
			return true;
		},

		async due(limit) {
			const at = now();
			return [...sessions]
				.filter(([, s]) => s.entries.length > s.idleThrough && s.leasedUntil <= at)
				.slice(0, limit)
				.map(([sessionId]) => sessionId);
		},
	};
};
