import type { DeliveryBody, Entry, ExternalBody, InboundEvent, RunBody } from "./log.ts";

/**
 * The right to write to one session. `token` is a fencing token: it grows with every
 * acquisition, and a write carrying an older one is rejected.
 */
export type Lease = { sessionId: string; token: number };

/**
 * The only durable state: one append-only log per session, plus who may write to it.
 *
 * Every method is atomic. A lease that has run past its ttl stays valid until another
 * holder acquires the session; from then on its writes fail with a lease-lost error.
 */
export type Store = {
	/** Append an inbound event, creating its session on first contact. Null when `event.id` was already seen. */
	ingest: (event: InboundEvent) => Promise<{ sessionId: string } | null>;
	/** Append a fact that needs no lease. */
	record: (sessionId: string, body: Exclude<ExternalBody, { type: "inbound" }>) => Promise<void>;
	read: (sessionId: string) => Promise<Entry[]>;

	/** Null while another holder's lease is live. */
	acquire: (sessionId: string, ttlMs: number) => Promise<Lease | null>;
	/** False once the lease has been lost. */
	renew: (lease: Lease, ttlMs: number) => Promise<boolean>;
	release: (lease: Lease) => Promise<void>;

	/** Append all of `bodies` or none. */
	append: (lease: Lease, bodies: readonly (RunBody | DeliveryBody)[]) => Promise<Entry[]>;
	/** Mark the log handled up to `head`. False when entries were appended after `head`. */
	markIdle: (lease: Lease, head: number) => Promise<boolean>;
	/** Sessions with unhandled entries and no live lease. */
	due: (limit: number) => Promise<string[]>;
};

const LEASE_LOST = "OMOI_LEASE_LOST";

export const leaseLost = (sessionId: string): Error =>
	Object.assign(new Error(`lease lost for session ${sessionId}`), { code: LEASE_LOST });

export const isLeaseLost = (error: unknown): boolean =>
	error instanceof Error && (error as { code?: unknown }).code === LEASE_LOST;
