import { createServer, type IncomingHttpHeaders, request, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	type Access,
	createGateway,
	type EgressPolicy,
	sandboxEnv,
	sessionToken,
} from "./index.ts";

const SECRET = "test-secret";
const SESSION = "5c2f6f0e-0000-4000-8000-000000000001";
const basic = (sessionId = SESSION, token = sessionToken(SECRET, sessionId)) =>
	`Basic ${Buffer.from(`${sessionId}:${token}`).toString("base64")}`;

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

const listen = (server: Server | ReturnType<typeof createTcpServer>): Promise<number> =>
	new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			closers.push(() => server.close());
			resolve((server.address() as AddressInfo).port);
		});
	});

/** An upstream that reports what it received. */
const startUpstream = async () => {
	const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[] = [];
	const port = await listen(
		createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
				res.writeHead(200, { "content-type": "text/plain" }).end("upstream says hi");
			});
		}),
	);
	return { port, seen };
};

const startGateway = async (
	policy: EgressPolicy,
	onAccess?: (access: Access) => Promise<void> | void,
) => {
	const denied: string[] = [];
	const gateway = createGateway({
		policy,
		secret: SECRET,
		onDeny: (reason) => denied.push(reason),
		...(onAccess ? { onAccess } : {}),
	});
	const port = await listen(createServer(gateway.request).on("connect", gateway.connect));
	return { port, denied };
};

const call = (
	port: number,
	path: string,
	options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> =>
	new Promise((resolve, reject) => {
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method: options.method ?? "GET",
				headers: options.headers ?? {},
			},
			(res) => {
				let body = "";
				res.on("data", (chunk) => (body += chunk));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});

/** Send a CONNECT and return the status line, plus the first bytes that come through the tunnel. */
const tunnel = (
	port: number,
	target: string,
	authorization?: string,
): Promise<{ status: number; data: string }> =>
	new Promise((resolve, reject) => {
		const req = request({
			host: "127.0.0.1",
			port,
			method: "CONNECT",
			path: target,
			headers: authorization ? { "proxy-authorization": authorization } : {},
		});
		req.on("error", reject);
		req.on("connect", (res, socket) => {
			if (res.statusCode !== 200) {
				socket.destroy();
				resolve({ status: res.statusCode ?? 0, data: "" });
				return;
			}
			socket.once("data", (chunk: Buffer) => {
				socket.destroy();
				resolve({ status: 200, data: chunk.toString() });
			});
			socket.write("ping");
		});
		req.end();
	});

describe("routes", () => {
	it("adds the route's credentials and drops the session token", async () => {
		const upstream = await startUpstream();
		const gateway = await startGateway({
			tunnels: [],
			routes: {
				api: {
					upstream: `http://127.0.0.1:${upstream.port}/v4`,
					headers: { Authorization: "Bearer real-token" },
				},
			},
		});

		const answer = await call(gateway.port, "/api/projects?page=2", {
			method: "POST",
			headers: { authorization: basic(), "x-custom": "kept" },
			body: "payload",
		});

		expect(answer).toMatchObject({ status: 200, body: "upstream says hi" });
		expect(upstream.seen).toHaveLength(1);
		expect(upstream.seen[0]).toMatchObject({
			method: "POST",
			url: "/v4/projects?page=2",
			body: "payload",
		});
		expect(upstream.seen[0]?.headers).toMatchObject({
			authorization: "Bearer real-token",
			"x-custom": "kept",
			host: `127.0.0.1:${upstream.port}`,
		});
		expect(JSON.stringify(upstream.seen[0]?.headers)).not.toContain(sessionToken(SECRET, SESSION));
	});

	it("sends no authorization header when the route has none", async () => {
		const upstream = await startUpstream();
		const gateway = await startGateway({
			tunnels: [],
			routes: { open: { upstream: `http://127.0.0.1:${upstream.port}` } },
		});
		await call(gateway.port, "/open/x", { headers: { authorization: basic() } });
		expect(upstream.seen[0]?.headers.authorization).toBeUndefined();
	});

	it("asks for the session token and refuses a wrong one", async () => {
		const upstream = await startUpstream();
		const gateway = await startGateway({
			tunnels: [],
			routes: { api: { upstream: `http://127.0.0.1:${upstream.port}` } },
		});

		const anonymous = await call(gateway.port, "/api/x");
		expect(anonymous.status).toBe(401);
		expect(anonymous.headers["www-authenticate"]).toContain("Basic");

		const forged = await call(gateway.port, "/api/x", {
			headers: { authorization: basic(SESSION, "nope") },
		});
		expect(forged.status).toBe(401);

		const other = "another-session";
		const swapped = await call(gateway.port, "/api/x", {
			headers: { authorization: basic(other, sessionToken(SECRET, SESSION)) },
		});
		expect(swapped.status).toBe(401);
		expect(upstream.seen).toEqual([]);
	});

	it("refuses unknown routes, disallowed methods and paths that leave the route", async () => {
		const upstream = await startUpstream();
		const gateway = await startGateway({
			tunnels: [],
			routes: { api: { upstream: `http://127.0.0.1:${upstream.port}/v4`, methods: ["GET"] } },
		});
		const headers = { authorization: basic() };

		expect((await call(gateway.port, "/other/x", { headers })).status).toBe(403);
		expect((await call(gateway.port, "/constructor/x", { headers })).status).toBe(403);
		expect((await call(gateway.port, "/api/x", { headers, method: "DELETE" })).status).toBe(403);
		expect((await call(gateway.port, "/api/../admin", { headers })).status).toBe(403);
		expect((await call(gateway.port, "/api/%2e%2e/admin", { headers })).status).toBe(403);
		expect(upstream.seen).toEqual([]);
		expect(gateway.denied).toEqual([
			"no such route",
			"no such route",
			"method not allowed",
			"path escapes the route",
			"path escapes the route",
		]);
	});

	it("records a labelled access before it forwards anything", async () => {
		const upstream = await startUpstream();
		const order: string[] = [];
		const gateway = await startGateway(
			{
				tunnels: [],
				routes: { api: { upstream: `http://127.0.0.1:${upstream.port}`, label: "internal" } },
			},
			async (access) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				order.push(`recorded ${access.sessionId} ${access.label} seen=${upstream.seen.length}`);
			},
		);
		await call(gateway.port, "/api/x", { headers: { authorization: basic() } });
		expect(order).toEqual([`recorded ${SESSION} internal seen=0`]);
		expect(upstream.seen).toHaveLength(1);
	});

	it("refuses the request when the access cannot be recorded", async () => {
		const upstream = await startUpstream();
		const gateway = await startGateway(
			{ tunnels: [], routes: { api: { upstream: `http://127.0.0.1:${upstream.port}` } } },
			() => Promise.reject(new Error("control plane is down")),
		);
		expect(
			(await call(gateway.port, "/api/x", { headers: { authorization: basic() } })).status,
		).toBe(502);
		expect(upstream.seen).toEqual([]);
	});
});

describe("tunnels", () => {
	const startEcho = () =>
		listen(
			createTcpServer((socket) =>
				socket.on("data", (chunk) => socket.write(`echo:${chunk.toString()}`)),
			),
		);

	it("opens a tunnel to an allowed host and port", async () => {
		const echo = await startEcho();
		const seen: Access[] = [];
		const gateway = await startGateway(
			{ tunnels: [{ host: "127.0.0.1", port: echo, label: "public" }], routes: {} },
			(access) => void seen.push(access),
		);
		expect(await tunnel(gateway.port, `127.0.0.1:${echo}`, basic())).toEqual({
			status: 200,
			data: "echo:ping",
		});
		expect(seen).toEqual([{ sessionId: SESSION, target: `127.0.0.1:${echo}`, label: "public" }]);
	});

	it("refuses other hosts, other ports and callers without a token", async () => {
		const echo = await startEcho();
		const gateway = await startGateway({
			tunnels: [{ host: "127.0.0.1", port: echo }],
			routes: {},
		});
		expect((await tunnel(gateway.port, `localhost:${echo}`, basic())).status).toBe(403);
		expect((await tunnel(gateway.port, "127.0.0.1:1", basic())).status).toBe(403);
		expect((await tunnel(gateway.port, `127.0.0.1:${echo}`)).status).toBe(407);
		expect((await tunnel(gateway.port, `127.0.0.1:${echo}`, basic(SESSION, "nope"))).status).toBe(
			407,
		);
	});
});

describe("sandboxEnv", () => {
	it("points the proxy, the routes and git at the gateway with the session's token", () => {
		const env = sandboxEnv({
			gatewayUrl: "http://gateway:8080",
			secret: SECRET,
			sessionId: SESSION,
			policy: {
				tunnels: [],
				routes: { "gitlab-api": { upstream: "https://gitlab.example.com/api/v4/" } },
			},
		});
		const base = `http://${SESSION}:${sessionToken(SECRET, SESSION)}@gateway:8080`;
		expect(env).toEqual({
			HTTPS_PROXY: base,
			https_proxy: base,
			NO_PROXY: "gateway",
			no_proxy: "gateway",
			GIT_CONFIG_COUNT: "1",
			OMOI_ROUTE_GITLAB_API: `${base}/gitlab-api`,
			GIT_CONFIG_KEY_0: `url.${base}/gitlab-api/.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://gitlab.example.com/api/v4/",
		});
	});
});
