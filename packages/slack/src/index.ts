import { createHmac, timingSafeEqual } from "node:crypto";
import type { InboundEvent, Publisher } from "@omoi/core";
import * as v from "valibot";

const Payload = v.variant("type", [
	v.object({ type: v.literal("url_verification"), challenge: v.string() }),
	v.object({
		type: v.literal("event_callback"),
		event_id: v.string(),
		team_id: v.string(),
		event: v.looseObject({ type: v.string() }),
	}),
]);

const Mention = v.object({
	type: v.literal("app_mention"),
	user: v.string(),
	text: v.string(),
	channel: v.string(),
	ts: v.string(),
	thread_ts: v.optional(v.string()),
});

const MAX_SKEW_SECONDS = 300;

/** Check Slack's request signature. Old timestamps are refused so a captured request cannot be replayed. */
export const verifySlackSignature = (input: {
	signingSecret: string;
	timestamp: string | null;
	signature: string | null;
	body: string;
	now: number;
}): boolean => {
	const { timestamp, signature } = input;
	if (!timestamp || !signature) return false;
	if (!(Math.abs(input.now / 1_000 - Number(timestamp)) <= MAX_SKEW_SECONDS)) return false;
	const expected = `v0=${createHmac("sha256", input.signingSecret).update(`v0:${timestamp}:${input.body}`).digest("hex")}`;
	const a = Buffer.from(expected);
	const b = Buffer.from(signature);
	return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * The handler for Slack's Events API. A mention of the app becomes an inbound event
 * whose session is the thread it was posted in. Slack gets its 200 only after
 * `ingest` has resolved, so an event that was not recorded is delivered again.
 */
export const createSlackIngress = (config: {
	signingSecret: string;
	ingest: (event: InboundEvent) => Promise<unknown>;
	now?: () => number;
}): ((request: Request) => Promise<Response>) => {
	const now = config.now ?? Date.now;
	return async (request) => {
		const body = await request.text();
		const signed = verifySlackSignature({
			signingSecret: config.signingSecret,
			timestamp: request.headers.get("x-slack-request-timestamp"),
			signature: request.headers.get("x-slack-signature"),
			body,
			now: now(),
		});
		if (!signed) return new Response("bad signature", { status: 401 });

		let json: unknown;
		try {
			json = JSON.parse(body);
		} catch {
			return new Response("bad request", { status: 400 });
		}
		const payload = v.safeParse(Payload, json);
		if (!payload.success) return new Response("ignored");
		if (payload.output.type === "url_verification") return new Response(payload.output.challenge);

		const mention = v.safeParse(Mention, payload.output.event);
		if (!mention.success) return new Response("ignored");
		const { user, text, channel, ts, thread_ts } = mention.output;
		const thread = thread_ts ?? ts;
		await config.ingest({
			id: `slack:${payload.output.event_id}`,
			sessionKey: `slack:${payload.output.team_id}:${channel}:${thread}`,
			actor: user,
			text,
			replyTo: { kind: "slack", channel, thread_ts: thread },
		});
		return new Response("ok");
	};
};

const METADATA_TYPE = "omoi_output";

/**
 * Posts into the thread named by the destination. Slack has no idempotency key, so the
 * key travels in the message metadata and the thread is searched for it before posting.
 * Needs `chat:write`, and the history scope of every kind of channel it replies in.
 */
export const createSlackPublisher = (config: {
	token: string;
	fetch?: typeof fetch;
}): Publisher => {
	const send = config.fetch ?? fetch;

	const call = async (
		method: string,
		body: Record<string, unknown>,
	): Promise<Record<string, unknown>> => {
		const response = await send(`https://slack.com/api/${method}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${config.token}`,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(body),
		});
		if (!response.ok) throw new Error(`slack ${method} failed: HTTP ${response.status}`);
		const result = (await response.json()) as Record<string, unknown>;
		if (result.ok !== true) throw new Error(`slack ${method} failed: ${String(result.error)}`);
		return result;
	};

	const find = async (
		channel: string,
		thread: string,
		key: string,
	): Promise<string | undefined> => {
		let cursor: string | undefined;
		do {
			const page = await call("conversations.replies", {
				channel,
				ts: thread,
				include_all_metadata: true,
				limit: 200,
				...(cursor ? { cursor } : {}),
			});
			const messages = (page.messages ?? []) as {
				ts?: string;
				metadata?: { event_type?: string; event_payload?: { key?: string } };
			}[];
			const match = messages.find(
				(message) =>
					message.metadata?.event_type === METADATA_TYPE &&
					message.metadata.event_payload?.key === key,
			);
			if (match?.ts) return match.ts;
			cursor =
				(page.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
		} while (cursor);
		return undefined;
	};

	return async ({ destination, text, idempotencyKey }) => {
		const { channel, thread_ts: thread } = destination;
		if (typeof channel !== "string" || typeof thread !== "string") {
			throw new Error("a slack destination needs channel and thread_ts");
		}
		const existing = await find(channel, thread, idempotencyKey);
		if (existing) return { ref: existing };
		const posted = await call("chat.postMessage", {
			channel,
			thread_ts: thread,
			text,
			metadata: { event_type: METADATA_TYPE, event_payload: { key: idempotencyKey } },
		});
		return typeof posted.ts === "string" ? { ref: posted.ts } : {};
	};
};
