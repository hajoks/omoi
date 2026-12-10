import { createHmac, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

export type Tunnel = {
	/** An exact host name, or `*.example.com` for any subdomain. */
	host: string;
	/** Default 443. */
	port?: number;
	/** Sensitivity of what this host serves. Reported through `onAccess`. */
	label?: string;
};

export type Route = {
	/** Where requests under `/<name>/` go, for example `https://gitlab.example.com`. */
	upstream: string;
	/** Headers the gateway sets on every request, such as `authorization`. The sandbox never sees them. */
	headers?: Record<string, string>;
	/** Allowed methods. Default: all. */
	methods?: readonly string[];
	label?: string;
};

export type EgressPolicy = {
	/** Hosts a sandbox may open a TLS tunnel to. The gateway adds nothing and sees nothing of the traffic. */
	tunnels: readonly Tunnel[];
	/** Upstreams a sandbox reaches as `http://<gateway>/<name>/...`. The gateway adds the credentials. */
	routes: Record<string, Route>;
};

export type Access = {
	sessionId: string;
	/** `host:port` of a tunnel, or `METHOD url` of a routed request. */
	target: string;
	label?: string;
};

export type GatewayConfig = {
	policy: EgressPolicy;
	/** Shared with the control plane, which derives each session's token from it. */
	secret: string;
	/** Awaited before any byte is forwarded. If it rejects, the request is refused. */
	onAccess?: (access: Access) => Promise<void> | void;
	onDeny?: (reason: string, target: string) => void;
};

/** The token a session presents to the gateway. It is worth nothing anywhere else. */
export const sessionToken = (secret: string, sessionId: string): string =>
	createHmac("sha256", secret).update(sessionId).digest("base64url");

const authenticate = (secret: string, header: string | undefined): string | undefined => {
	const [scheme, encoded] = header?.split(" ") ?? [];
	if (scheme?.toLowerCase() !== "basic" || !encoded) return undefined;
	const [sessionId, token] = Buffer.from(encoded, "base64").toString("utf8").split(":");
	if (!sessionId || !token) return undefined;
	const expected = Buffer.from(sessionToken(secret, sessionId));
	const given = Buffer.from(token);
	return expected.length === given.length && timingSafeEqual(expected, given)
		? sessionId
		: undefined;
};

const hostMatches = (pattern: string, host: string): boolean =>
	pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : pattern === host;

/**
 * What a sandbox needs in its environment to use the gateway: the proxy for tunnels, a
 * `OMOI_ROUTE_<NAME>` base URL per route, and git rewrites that send every upstream URL
 * through its route.
 */
export const sandboxEnv = (options: {
	/** How the sandbox reaches the gateway, for example `http://gateway:8080`. */
	gatewayUrl: string;
	secret: string;
	sessionId: string;
	policy: EgressPolicy;
}): Record<string, string> => {
	const url = new URL(options.gatewayUrl);
	url.username = options.sessionId;
	url.password = sessionToken(options.secret, options.sessionId);
	const base = url.href.replace(/\/$/, "");
	const routes = Object.entries(options.policy.routes);
	const env: Record<string, string> = {
		HTTPS_PROXY: base,
		https_proxy: base,
		NO_PROXY: url.hostname,
		no_proxy: url.hostname,
		GIT_CONFIG_COUNT: String(routes.length),
	};
	routes.forEach(([name, route], index) => {
		env[`OMOI_ROUTE_${name.toUpperCase().replaceAll(/[^A-Z0-9]/g, "_")}`] = `${base}/${name}`;
		env[`GIT_CONFIG_KEY_${index}`] = `url.${base}/${name}/.insteadOf`;
		env[`GIT_CONFIG_VALUE_${index}`] = `${route.upstream.replace(/\/$/, "")}/`;
	});
	return env;
};

/**
 * The handlers of an egress gateway. Attach them to an HTTP server:
 *
 *     createServer(gateway.request).on("connect", gateway.connect)
 */
export const createGateway = (config: GatewayConfig) => {
	const { policy, secret } = config;
	const deny = (reason: string, target: string): void => config.onDeny?.(reason, target);

	const connectHandler = (request: IncomingMessage, client: Duplex): void => {
		const target = request.url ?? "";
		const refuse = (status: string, reason: string, extra = ""): void => {
			deny(reason, target);
			client.end(`HTTP/1.1 ${status}\r\n${extra}content-length: 0\r\n\r\n`);
		};
		client.on("error", () => {});

		const sessionId = authenticate(secret, request.headers["proxy-authorization"]);
		if (!sessionId) {
			refuse(
				"407 Proxy Authentication Required",
				"no valid session token",
				'proxy-authenticate: Basic realm="omoi"\r\n',
			);
			return;
		}
		const separator = target.lastIndexOf(":");
		const host = target.slice(0, separator);
		const port = Number(target.slice(separator + 1));
		const tunnel = policy.tunnels.find(
			(rule) => hostMatches(rule.host, host) && (rule.port ?? 443) === port,
		);
		if (!tunnel) {
			refuse("403 Forbidden", "host not allowed");
			return;
		}

		Promise.resolve(
			config.onAccess?.({ sessionId, target, ...(tunnel.label ? { label: tunnel.label } : {}) }),
		).then(
			() => {
				const upstream = connect(port, host, () => {
					client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
					upstream.pipe(client);
					client.pipe(upstream);
				});
				upstream.on("error", () => client.destroy());
				client.on("close", () => upstream.destroy());
			},
			() => refuse("502 Bad Gateway", "access could not be recorded"),
		);
	};

	const requestHandler = (request: IncomingMessage, response: ServerResponse): void => {
		const target = `${request.method} ${request.url}`;
		const refuse = (status: number, reason: string, headers: Record<string, string> = {}): void => {
			deny(reason, target);
			request.resume();
			response.writeHead(status, headers).end(`${reason}\n`);
		};

		const sessionId = authenticate(secret, request.headers.authorization);
		if (!sessionId) {
			refuse(401, "no valid session token", { "www-authenticate": 'Basic realm="omoi"' });
			return;
		}
		const [, name = "", rest = ""] = /^\/([^/?]+)(.*)$/.exec(request.url ?? "") ?? [];
		const route = Object.hasOwn(policy.routes, name) ? policy.routes[name] : undefined;
		if (!route) {
			refuse(403, "no such route");
			return;
		}
		if (route.methods && !route.methods.includes(request.method ?? "")) {
			refuse(403, "method not allowed");
			return;
		}
		const base = new URL(route.upstream);
		const prefix = base.pathname.replace(/\/$/, "");
		const url = new URL(`${base.origin}${prefix}${rest}`);
		// `..` segments are resolved by URL. Refuse anything that climbed out of the route.
		if (
			url.origin !== base.origin ||
			!(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
		) {
			refuse(403, "path escapes the route");
			return;
		}

		// The sandbox's own authorization header is its session token. It stops here.
		const headers: Record<string, string | string[] | undefined> = { ...request.headers };
		delete headers.authorization;
		delete headers["proxy-authorization"];
		delete headers.connection;
		for (const [key, value] of Object.entries(route.headers ?? {}))
			headers[key.toLowerCase()] = value;
		headers.host = url.host;

		const label = route.label ? { label: route.label } : {};
		Promise.resolve(
			config.onAccess?.({ sessionId, target: `${request.method} ${url.href}`, ...label }),
		).then(
			() => {
				const send = url.protocol === "https:" ? httpsRequest : httpRequest;
				const upstream = send(url, { method: request.method, headers }, (answer) => {
					response.writeHead(answer.statusCode ?? 502, answer.headers);
					answer.pipe(response);
				});
				upstream.on("error", () => {
					if (!response.headersSent) response.writeHead(502);
					response.end();
				});
				request.pipe(upstream);
			},
			() => refuse(502, "access could not be recorded"),
		);
	};

	return { request: requestHandler, connect: connectHandler };
};
