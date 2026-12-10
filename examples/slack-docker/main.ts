import { readFileSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { serve } from "@hono/node-server";
import { clearance, createRuntime, routePublishers } from "@omoi/core";
import { type EgressPolicy, sandboxEnv } from "@omoi/egress";
import { createDockerHands } from "@omoi/hands-docker";
import { createPiHarness } from "@omoi/harness-pi";
import { createSlackIngress, createSlackPublisher } from "@omoi/slack";
import { createSqliteStore } from "@omoi/store-sqlite";
import { Hono } from "hono";

const env = (name: string, fallback?: string): string => {
	const value = process.env[name] ?? fallback;
	if (!value) throw new Error(`${name} is not set`);
	return value;
};

const egressSecret = env("OMOI_EGRESS_SECRET");
// Read without resolving `${NAME}`: the control plane needs the route names, not the credentials.
const policy = JSON.parse(
	readFileSync(env("OMOI_EGRESS_POLICY", "policy.example.json"), "utf8"),
) as EgressPolicy;
const levels = env("OMOI_LEVELS", "public,internal,confidential").split(",");
const channelLevels = JSON.parse(env("OMOI_CHANNEL_LEVELS", "{}")) as Record<string, string>;
const defaultLevel = env("OMOI_DEFAULT_LEVEL", "public");

const models = createModels();
models.setProvider(anthropicProvider());
const modelId = env("OMOI_MODEL", "claude-opus-5-5");
const model = models.getModel("anthropic", modelId);
if (!model) throw new Error(`unknown model ${modelId}`);

const routes = Object.entries(policy.routes)
	.map(
		([name, route]) =>
			`- $OMOI_ROUTE_${name.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")} reaches ${route.upstream}`,
	)
	.join("\n");

const systemPrompt = `You are an agent that people call from a Slack thread. Your last message of a turn is posted to that thread as the reply, so write it for the people there.

You work in a sandbox through the bash, read, write and edit tools. Files under /workspace persist for the whole thread.

The sandbox holds no credentials and reaches the network only through an egress gateway:
- git remotes of the upstreams below work as they are. The gateway adds the credentials.
- For other HTTP calls to those upstreams, use the base URL in the matching environment variable, for example: curl "$OMOI_ROUTE_NAME/path".
${routes}
- Package registries on the allow list are reachable directly. Anything else is refused.`;

const store = createSqliteStore({ path: env("OMOI_DB", "omoi.sqlite") });

const runtime = createRuntime({
	store,
	harness: createPiHarness({
		model,
		streamFn: models.streamSimple.bind(models),
		systemPrompt,
		thinkingLevel: "medium",
	}),
	hands: createDockerHands({
		image: env("OMOI_SANDBOX_IMAGE", "node:26-bookworm"),
		network: env("OMOI_SANDBOX_NETWORK", "omoi-sandbox"),
		env: (sessionId) =>
			sandboxEnv({
				gatewayUrl: env("OMOI_GATEWAY_URL", "http://gateway:8080"),
				secret: egressSecret,
				sessionId,
				policy,
			}),
	}),
	publish: routePublishers({ slack: createSlackPublisher({ token: env("SLACK_BOT_TOKEN") }) }),
	disclosure: clearance({
		levels,
		of: ({ channel }) =>
			(typeof channel === "string" ? channelLevels[channel] : undefined) ?? defaultLevel,
		notice: (blocked) =>
			`I have an answer, but it draws on ${blocked.join(" and ")} data and this channel is not cleared for it. Ask me in a channel that is.`,
	}),
});

const slack = createSlackIngress({
	signingSecret: env("SLACK_SIGNING_SECRET"),
	ingest: runtime.ingest,
});

const app = new Hono();
app.post("/slack/events", (c) => slack(c.req.raw));
app.post("/internal/labels", async (c) => {
	if (c.req.header("authorization") !== `Bearer ${egressSecret}`) return c.text("forbidden", 403);
	const { sessionId, label, source } = await c.req.json<{
		sessionId: string;
		label: string;
		source: string;
	}>();
	await runtime.label(sessionId, label, source);
	return c.text("ok");
});

const port = Number(env("PORT", "3000"));
const server = serve({ fetch: app.fetch, port }, () =>
	console.log(`omoi control plane on :${port}`),
);
runtime.start();

const shutdown = (): void => {
	server.close();
	void runtime.stop().then(() => store.close());
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
