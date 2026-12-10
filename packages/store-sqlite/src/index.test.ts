import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeContract } from "@omoi/core/testing";
import { expect, it } from "vite-plus/test";
import { createSqliteStore } from "./index.ts";

storeContract("sqlite", (now) => createSqliteStore({ path: ":memory:", now }));

it("keeps the log and the fencing token across a restart", async () => {
	const path = join(mkdtempSync(join(tmpdir(), "omoi-")), "store.sqlite");
	const clock = { at: 1_000 };
	const event = { id: "e1", sessionKey: "t", actor: "U1", text: "hi", replyTo: { kind: "test" } };

	const first = createSqliteStore({ path, now: () => clock.at });
	const sessionId = (await first.ingest(event))?.sessionId ?? "";
	const lease = await first.acquire(sessionId, 100);
	first.close();

	clock.at += 101;
	const second = createSqliteStore({ path, now: () => clock.at });
	expect(await second.ingest(event)).toBeNull();
	expect(await second.read(sessionId)).toMatchObject([{ type: "inbound", seq: 1, event }]);
	expect(await second.due(10)).toEqual([sessionId]);
	expect((await second.acquire(sessionId, 100))?.token).toBe((lease?.token ?? 0) + 1);
	second.close();
});
