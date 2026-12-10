import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { type Entry, type EntryBody, type Lease, leaseLost, type Store } from "@omoi/core";

const schema = `
CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	key TEXT NOT NULL UNIQUE,
	head INTEGER NOT NULL DEFAULT 0,
	idle_through INTEGER NOT NULL DEFAULT 0,
	token INTEGER NOT NULL DEFAULT 0,
	leased_until INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS sessions_due ON sessions (leased_until) WHERE head > idle_through;
CREATE TABLE IF NOT EXISTS entries (
	session_id TEXT NOT NULL REFERENCES sessions (id),
	seq INTEGER NOT NULL,
	at INTEGER NOT NULL,
	body TEXT NOT NULL,
	PRIMARY KEY (session_id, seq)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
`;

export type SqliteStore = Store & { close(): void };

/** A store in one SQLite file. Several processes on the same host may share the file. */
export const createSqliteStore = (options: { path: string; now?: () => number }): SqliteStore => {
	const now = options.now ?? Date.now;
	const db = new DatabaseSync(options.path);
	db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	db.exec(schema);

	const sql = {
		seen: db.prepare("INSERT INTO events (id) VALUES (?) ON CONFLICT DO NOTHING"),
		sessionByKey: db.prepare("SELECT id FROM sessions WHERE key = ?"),
		createSession: db.prepare("INSERT INTO sessions (id, key) VALUES (?, ?)"),
		session: db.prepare("SELECT head, token, leased_until FROM sessions WHERE id = ?"),
		setHead: db.prepare("UPDATE sessions SET head = ? WHERE id = ?"),
		insert: db.prepare("INSERT INTO entries (session_id, seq, at, body) VALUES (?, ?, ?, ?)"),
		read: db.prepare("SELECT seq, at, body FROM entries WHERE session_id = ? ORDER BY seq"),
		lease: db.prepare(
			"UPDATE sessions SET token = token + 1, leased_until = ? WHERE id = ? AND leased_until <= ?",
		),
		renew: db.prepare("UPDATE sessions SET leased_until = ? WHERE id = ? AND token = ?"),
		release: db.prepare("UPDATE sessions SET leased_until = 0 WHERE id = ? AND token = ?"),
		markIdle: db.prepare("UPDATE sessions SET idle_through = ? WHERE id = ? AND head = ?"),
		due: db.prepare(
			"SELECT id FROM sessions WHERE head > idle_through AND leased_until <= ? ORDER BY id LIMIT ?",
		),
	};

	const transaction = <T>(body: () => T): T => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = body();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	};

	const session = (sessionId: string): { head: number; token: number } => {
		const row = sql.session.get(sessionId);
		if (!row) throw new Error(`unknown session ${sessionId}`);
		return { head: Number(row.head), token: Number(row.token) };
	};

	const held = (lease: Lease): { head: number } => {
		const row = session(lease.sessionId);
		if (row.token !== lease.token) throw leaseLost(lease.sessionId);
		return row;
	};

	const push = (sessionId: string, head: number, bodies: readonly EntryBody[]): Entry[] => {
		const at = now();
		const added = bodies.map((body, index) => {
			const seq = head + index + 1;
			sql.insert.run(sessionId, seq, at, JSON.stringify(body));
			return { ...body, seq, at };
		});
		sql.setHead.run(head + bodies.length, sessionId);
		return added;
	};

	return {
		async ingest(event) {
			return transaction(() => {
				if (sql.seen.run(event.id).changes === 0) return null;
				let sessionId = sql.sessionByKey.get(event.sessionKey)?.id as string | undefined;
				if (!sessionId) {
					sessionId = randomUUID();
					sql.createSession.run(sessionId, event.sessionKey);
				}
				push(sessionId, session(sessionId).head, [{ type: "inbound", event }]);
				return { sessionId };
			});
		},

		async record(sessionId, body) {
			transaction(() => push(sessionId, session(sessionId).head, [body]));
		},

		async read(sessionId) {
			session(sessionId);
			return sql.read.all(sessionId).map((row) => ({
				...(JSON.parse(row.body as string) as EntryBody),
				seq: Number(row.seq),
				at: Number(row.at),
			}));
		},

		async acquire(sessionId, ttlMs) {
			return transaction(() => {
				const at = now();
				if (sql.lease.run(at + ttlMs, sessionId, at).changes === 0) {
					session(sessionId);
					return null;
				}
				return { sessionId, token: session(sessionId).token };
			});
		},

		async renew(lease, ttlMs) {
			return sql.renew.run(now() + ttlMs, lease.sessionId, lease.token).changes > 0;
		},

		async release(lease) {
			sql.release.run(lease.sessionId, lease.token);
		},

		async append(lease, bodies) {
			return transaction(() => push(lease.sessionId, held(lease).head, bodies));
		},

		async markIdle(lease, head) {
			return transaction(() => {
				held(lease);
				return sql.markIdle.run(head, lease.sessionId, head).changes > 0;
			});
		},

		async due(limit) {
			return sql.due.all(now(), limit).map((row) => row.id as string);
		},

		close: () => db.close(),
	};
};
