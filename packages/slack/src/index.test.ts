import { createHmac } from "node:crypto";
import type { InboundEvent } from "@omoi/core";
import { describe, expect, it } from "vite-plus/test";
import { createSlackIngress, createSlackPublisher } from "./index.ts";

const SECRET = "signing-secret";
const NOW = 1_700_000_000_000;

const signed = (payload: unknown, options: { secret?: string; at?: number } = {}): Request => {
	const body = JSON.stringify(payload);
	const timestamp = String(Math.floor((options.at ?? NOW) / 1_000));
	const signature = `v0=${createHmac("sha256", options.secret ?? SECRET)
		.update(`v0:${timestamp}:${body}`)
		.digest("hex")}`;
	return new Request("https://omoi.example/slack/events", {
		method: "POST",
		headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
		body,
	});
};

const mention = (event: Record<string, unknown> = {}) => ({
	type: "event_callback",
	event_id: "Ev1",
	team_id: "T1",
	event: {
		type: "app_mention",
		user: "U1",
		text: "<@UBOT> hello",
		channel: "C1",
		ts: "100.1",
		...event,
	},
});

const setup = () => {
	const events: InboundEvent[] = [];
	const ingress = createSlackIngress({
		signingSecret: SECRET,
		ingest: async (event) => void events.push(event),
		now: () => NOW,
	});
	return { events, ingress };
};

describe("slack ingress", () => {
	it("answers the url verification challenge", async () => {
		const { ingress } = setup();
		const response = await ingress(signed({ type: "url_verification", challenge: "abc" }));
		expect(await response.text()).toBe("abc");
	});

	it("turns a mention into an inbound event for its thread", async () => {
		const { events, ingress } = setup();
		expect((await ingress(signed(mention()))).status).toBe(200);
		expect((await ingress(signed(mention({ ts: "100.2", thread_ts: "100.1" })))).status).toBe(200);
		expect(events).toEqual([
			{
				id: "slack:Ev1",
				sessionKey: "slack:T1:C1:100.1",
				actor: "U1",
				text: "<@UBOT> hello",
				replyTo: { kind: "slack", channel: "C1", thread_ts: "100.1" },
			},
			expect.objectContaining({ sessionKey: "slack:T1:C1:100.1" }),
		]);
	});

	it("refuses a wrong signature and a stale timestamp", async () => {
		const { events, ingress } = setup();
		expect((await ingress(signed(mention(), { secret: "other" }))).status).toBe(401);
		expect((await ingress(signed(mention(), { at: NOW - 301_000 }))).status).toBe(401);
		expect(
			(await ingress(new Request("https://omoi.example/", { method: "POST", body: "{}" }))).status,
		).toBe(401);
		expect(events).toEqual([]);
	});

	it("acknowledges events it has no use for", async () => {
		const { events, ingress } = setup();
		expect((await ingress(signed(mention({ type: "message" })))).status).toBe(200);
		expect((await ingress(signed({ type: "something_else" }))).status).toBe(200);
		expect(events).toEqual([]);
	});

	it("does not acknowledge an event it failed to record", async () => {
		const ingress = createSlackIngress({
			signingSecret: SECRET,
			ingest: () => Promise.reject(new Error("store is down")),
			now: () => NOW,
		});
		await expect(ingress(signed(mention()))).rejects.toThrow("store is down");
	});
});

describe("slack publisher", () => {
	/** A Slack with one thread in it. */
	const fakeSlack = () => {
		const thread: { ts: string; text: string; metadata?: unknown }[] = [
			{ ts: "100.1", text: "<@UBOT> hello" },
		];
		const calls: string[] = [];
		const send: typeof fetch = async (input, init) => {
			const method =
				new URL(input instanceof Request ? input.url : input).pathname.split("/").at(-1) ?? "";
			calls.push(method);
			const body = JSON.parse(init?.body as string) as Record<string, unknown>;
			if (method === "conversations.replies") {
				const start = Number(body.cursor ?? 0);
				const next = start + 1 < thread.length ? String(start + 1) : "";
				return Response.json({
					ok: true,
					messages: thread.slice(start, start + 1),
					response_metadata: { next_cursor: next },
				});
			}
			if (body.channel !== "C1") return Response.json({ ok: false, error: "channel_not_found" });
			const ts = `200.${thread.length}`;
			thread.push({ ts, text: String(body.text), metadata: body.metadata });
			return Response.json({ ok: true, ts });
		};
		return { thread, calls, send };
	};
	const destination = { kind: "slack", channel: "C1", thread_ts: "100.1" };

	it("posts into the thread and does not post the same key twice", async () => {
		const slack = fakeSlack();
		const publish = createSlackPublisher({ token: "xoxb-test", fetch: slack.send });

		const first = await publish({ destination, text: "done", idempotencyKey: "s1:9" });
		const again = await publish({ destination, text: "done", idempotencyKey: "s1:9" });
		const other = await publish({ destination, text: "more", idempotencyKey: "s1:12" });

		expect(first).toEqual({ ref: "200.1" });
		expect(again).toEqual({ ref: "200.1" });
		expect(other).toEqual({ ref: "200.2" });
		expect(slack.thread.map((message) => message.text)).toEqual(["<@UBOT> hello", "done", "more"]);
	});

	it("fails on a Slack error so that the runtime retries", async () => {
		const slack = fakeSlack();
		const publish = createSlackPublisher({ token: "xoxb-test", fetch: slack.send });
		await expect(
			publish({ destination: { ...destination, channel: "C404" }, text: "x", idempotencyKey: "k" }),
		).rejects.toThrow("channel_not_found");
		await expect(
			publish({ destination: { kind: "slack" }, text: "x", idempotencyKey: "k" }),
		).rejects.toThrow("needs channel and thread_ts");
	});
});
