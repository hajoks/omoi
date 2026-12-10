import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDockerHands } from "./index.ts";

// Needs a Docker daemon and pulls an image, so it runs only when asked: OMOI_DOCKER_TESTS=1 pnpm test
describe.runIf(process.env.OMOI_DOCKER_TESTS === "1")("docker hands", () => {
	const network = `omoi-test-${randomUUID().slice(0, 8)}`;
	const sessionId = randomUUID();
	const docker = (...args: string[]): string =>
		execFileSync("docker", args, { encoding: "utf8" }).trim();
	const hands = createDockerHands({
		image: "alpine:3.22",
		network,
		env: () => ({ GREETING: "hello" }),
	});

	beforeAll(() => void docker("network", "create", "--internal", network));
	afterAll(async () => {
		await hands.destroy(sessionId);
		docker("network", "rm", network);
	});

	it(
		"runs commands, keeps the workspace across a park, and has no way out",
		{ timeout: 120_000 },
		async () => {
			const sandbox = await hands.provision(sessionId);

			expect(await sandbox.exec({ command: 'echo "$GREETING from $(pwd)"' })).toEqual({
				exitCode: 0,
				stdout: "hello from /workspace\n",
				stderr: "",
			});
			expect(await sandbox.exec({ command: "cat > note.txt", stdin: "it's kept\n" })).toMatchObject(
				{ exitCode: 0 },
			);
			expect(await sandbox.exec({ command: "echo oops >&2; exit 3" })).toEqual({
				exitCode: 3,
				stdout: "",
				stderr: "oops\n",
			});

			const slow = await sandbox.exec({ command: "sleep 30", timeoutMs: 1_000 });
			expect(slow.exitCode).toBe(137);
			expect(slow.stderr).toContain("killed after 1s");

			// The network is internal: nothing outside it resolves or answers.
			const out = await sandbox.exec({
				command: "wget -q -T 3 -O - http://example.com",
				timeoutMs: 10_000,
			});
			expect(out.exitCode).not.toBe(0);

			// Provisioning again attaches to the running container.
			await (await hands.provision(sessionId)).exec({ command: "touch /tmp/same-container" });
			expect((await sandbox.exec({ command: "ls /tmp" })).stdout).toContain("same-container");

			await hands.park(sessionId);
			await hands.park(sessionId);
			const again = await hands.provision(sessionId);
			expect((await again.exec({ command: "cat note.txt" })).stdout).toBe("it's kept\n");
			expect((await again.exec({ command: "ls /tmp" })).stdout).not.toContain("same-container");
		},
	);
});
