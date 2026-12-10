export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Where a reply goes. `kind` selects the publisher; the rest is that publisher's address. */
export type Destination = { kind: string; [key: string]: Json };

export type InboundEvent = {
	/** Unique per delivery. A second event with the same id is dropped. */
	id: string;
	/** The conversation this belongs to. There is one session per key. */
	sessionKey: string;
	actor: string;
	text: string;
	replyTo: Destination;
};

/** Facts that arrive from outside a run. */
export type ExternalBody =
	| { type: "inbound"; event: InboundEvent }
	/** Data carrying this sensitivity label entered the session. */
	| { type: "label"; label: string; source: string };

/** What a harness writes while it advances a session. */
export type RunBody =
	/** Inbound entries up to and including `through` have been handed to the model. */
	| { type: "taken"; through: number }
	/** One transcript item, in the harness's own format. */
	| { type: "message"; message: Json }
	/** Something the agent wants published. */
	| { type: "output"; text: string }
	/** The run that began with the last `taken` is over. */
	| { type: "settled" };

/** What the runtime writes once it has dealt with an output. */
export type DeliveryBody =
	| { type: "published"; output: number; ref?: string }
	| { type: "withheld"; output: number; reason: string };

export type EntryBody = ExternalBody | RunBody | DeliveryBody;
export type Entry = EntryBody & { seq: number; at: number };
export type EntryOf<T extends Entry["type"]> = Extract<Entry, { type: T }>;

export type Status = {
	/** Seq of the last entry, 0 for an empty log. */
	head: number;
	pendingInbound: EntryOf<"inbound">[];
	/** A run has taken input or written messages and has not settled. */
	running: boolean;
	pendingOutputs: EntryOf<"output">[];
	labels: string[];
};

export const status = (entries: readonly Entry[]): Status => {
	let taken = 0;
	let lastRun = 0;
	let lastSettled = 0;
	const inbound: EntryOf<"inbound">[] = [];
	const outputs = new Map<number, EntryOf<"output">>();
	const labels = new Set<string>();

	for (const entry of entries) {
		switch (entry.type) {
			case "inbound":
				inbound.push(entry);
				break;
			case "label":
				labels.add(entry.label);
				break;
			case "taken":
				taken = Math.max(taken, entry.through);
				lastRun = entry.seq;
				break;
			case "message":
				lastRun = entry.seq;
				break;
			case "output":
				outputs.set(entry.seq, entry);
				break;
			case "settled":
				lastSettled = entry.seq;
				break;
			case "published":
			case "withheld":
				outputs.delete(entry.output);
				break;
		}
	}

	return {
		head: entries.at(-1)?.seq ?? 0,
		pendingInbound: inbound.filter((entry) => entry.seq > taken),
		running: lastRun > lastSettled,
		pendingOutputs: [...outputs.values()],
		labels: [...labels],
	};
};

/** The reply address in force when `seq` was written: that of the latest inbound before it. */
export const destinationAt = (entries: readonly Entry[], seq: number): Destination | undefined =>
	entries.findLast(
		(entry): entry is EntryOf<"inbound"> => entry.type === "inbound" && entry.seq < seq,
	)?.event.replyTo;
