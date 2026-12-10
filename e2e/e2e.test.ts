import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { clearance, createMemoryStore, createRuntime, type PublishRequest } from "@omoi/core";
import { inbound } from "@omoi/core/testing";
import { type EgressPolicy, sandboxEnv, sessionToken } from "@omoi/egress";
import { createDockerHands } from "@omoi/hands-docker";
import { createPiHarness } from "@omoi/harness-pi";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 39213;
const SECRET = "e2e-egress-secret";
const CREDENTIAL = "smoke-secret";
const NETWORK = "omoi-e2e-sandbox";
const POLICY = "e2e/policy.json";
const COMPOSE = "examples/slack-docker/compose.yaml";

// The whole path with a scripted model in place of a real one: a real gateway container,
// real sandbox containers on an internal network, and this process as the control plane.
// Needs Docker and pulls images, so it runs only when asked: OMOI_DOCKER_TESTS=1 pnpm test
describe.runIf(process.env.OMOI_DOCKER_TESTS === "1")("end to end", () => {
	const compose = (...args: string[]): void => {
		execFileSync("docker", ["compose", "--project-name", "omoi-e2e", "--file", COMPOSE, ...args], {
			cwd: root,
			stdio: "pipe",
			env: {
				...process.env,
				OMOI_EGRESS_SECRET: SECRET,
				// The compose file resolves the policy from its own directory.
				OMOI_EGRESS_POLICY: `../../${POLICY}`,
				OMOI_SANDBOX_NETWORK: NETWORK,
				PORT: String(PORT),
				GITHUB_TOKEN: CREDENTIAL,
				GITHUB_BASIC_AUTH: "unused",
			},
		});
	};

	const policy = JSON.parse(readFileSync(join(root, POLICY), "utf8")) as EgressPolicy;
	const store = createMemoryStore();
	const posts: PublishRequest[] = [];

	// One bash call that tries everything, then a reply that repeats what came back.
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const command = [
		'wget -q -O - "$OMOI_ROUTE_ECHO/whoami"',
		`echo; echo "credentials in env: $(env | grep -c ${CREDENTIAL})"`,
		"wget -q -T 3 -O - http://example.com >/dev/null 2>&1 || echo no-direct-route",
	].join("; ");

	const hands = createDockerHands({
		image: "alpine:3.22",
		network: NETWORK,
		env: (sessionId) =>
			sandboxEnv({ gatewayUrl: "http://gateway:8080", secret: SECRET, sessionId, policy }),
	});
	const sessions: string[] = [];

	const runtime = createRuntime({
		store,
		harness: createPiHarness({
			model: faux.getModel(),
			systemPrompt: "e2e",
			streamFn: (model, context, options) => {
				const result = context.messages.find((message) => message.role === "toolResult");
				faux.setResponses([
					result
						? fauxAssistantMessage(fauxText(JSON.stringify(result.content)))
						: fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
				]);
				return models.streamSimple(model, context, options);
			},
		}),
		hands,
		publish: async (request) => {
			posts.push(request);
			return {};
		},
		disclosure: clearance({
			levels: ["public", "internal"],
			of: (destination) => (destination.thread === "cleared" ? "internal" : "public"),
			notice: (blocked) => `withheld: ${blocked.join(",")}`,
		}),
		onError: (error) => console.error(error),
	});

	// Stands in for both the upstream service and the control plane's label endpoint.
	const server = createServer((request, response) => {
		if (request.url?.startsWith("/echo/")) {
			response.end(JSON.stringify({ path: request.url, headers: request.headers }));
			return;
		}
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			const { sessionId, label, source } = JSON.parse(body) as {
				sessionId: string;
				label: string;
				source: string;
			};
			const authorized = request.headers.authorization === `Bearer ${SECRET}`;
			(authorized
				? runtime.label(sessionId, label, source)
				: Promise.reject(new Error("forbidden"))
			).then(
				() => response.end("ok"),
				() => response.writeHead(500).end(),
			);
		});
	});

	beforeAll(async () => {
		await new Promise<void>((resolve) => server.listen(PORT, "0.0.0.0", resolve));
		compose("up", "--detach", "--wait", "gateway");
	}, 300_000);
	afterAll(async () => {
		server.close();
		for (const sessionId of sessions) await hands.destroy(sessionId);
		compose("down", "--timeout", "1");
	}, 60_000);

	it(
		"gives the sandbox the upstream but not the credential, and holds labelled data back",
		{ timeout: 180_000 },
		async () => {
			const cleared = (await store.ingest(inbound("e1", "go", "cleared")))?.sessionId ?? "";
			const open = (await store.ingest(inbound("e2", "go", "open")))?.sessionId ?? "";
			// One at a time: the scripted model has a single response queue.
			sessions.push(cleared, open);
			await runtime.wake(cleared);
			await runtime.wake(open);

			const reply = posts.find((post) => post.destination.thread === "cleared")?.text ?? "";
			// The upstream saw the gateway's credential and nothing of the session's own token.
			expect(reply).toContain(`Bearer ${CREDENTIAL}`);
			expect(reply).toContain("/echo/whoami");
			expect(reply).not.toContain(sessionToken(SECRET, cleared));
			// The sandbox has neither the credential nor a route that bypasses the gateway.
			expect(reply).toContain("credentials in env: 0");
			expect(reply).toContain("no-direct-route");

			// The gateway told the control plane what the session read, before the session saw it.
			const log = await store.read(cleared);
			const types = log.map((entry) => entry.type);
			expect(log).toContainEqual(expect.objectContaining({ type: "label", label: "internal" }));
			expect(types.indexOf("label")).toBeLessThan(types.lastIndexOf("message"));

			// The same answer is not posted where the destination is not cleared for it.
			expect(posts.find((post) => post.destination.thread === "open")?.text).toBe(
				"withheld: internal",
			);
			expect((await store.read(open)).at(-1)).toMatchObject({ type: "withheld" });
		},
	);
});
