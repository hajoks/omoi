#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { type Access, createGateway, type EgressPolicy } from "./index.ts";

const env = (name: string): string => {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
};

// `${NAME}` in the policy file stands for an environment variable, so the file itself holds no secrets.
const policy = JSON.parse(
	readFileSync(env("OMOI_EGRESS_POLICY"), "utf8").replaceAll(/\$\{(\w+)\}/g, (_, name: string) =>
		JSON.stringify(env(name)).slice(1, -1),
	),
) as EgressPolicy;
const secret = env("OMOI_EGRESS_SECRET");
const controlUrl = env("OMOI_CONTROL_URL");
const port = Number(process.env.PORT ?? 8080);

const log = (record: Record<string, unknown>): void =>
	console.log(JSON.stringify({ at: new Date().toISOString(), ...record }));

/** Tell the control plane that labelled data is about to reach a session. */
const onAccess = async (access: Access): Promise<void> => {
	log({ event: "access", ...access });
	if (!access.label) return;
	const response = await fetch(`${controlUrl}/internal/labels`, {
		method: "POST",
		headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
		body: JSON.stringify({
			sessionId: access.sessionId,
			label: access.label,
			source: access.target,
		}),
	});
	if (!response.ok) throw new Error(`control plane answered ${response.status}`);
};

const gateway = createGateway({
	policy,
	secret,
	onAccess,
	onDeny: (reason, target) => log({ event: "deny", reason, target }),
});

createServer(gateway.request)
	.on("connect", gateway.connect)
	.listen(port, () => log({ event: "listening", port }));
