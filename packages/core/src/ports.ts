import type { Destination, Entry, RunBody } from "./log.ts";

export type ExecRequest = {
	/** A shell command line. */
	command: string;
	stdin?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
};

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

/** A place where the agent's commands run. It holds no credentials and reaches the network only through the egress gateway. */
export type Sandbox = {
	exec: (request: ExecRequest) => Promise<ExecResult>;
};

export type Hands = {
	/** Create the session's sandbox, or attach to the one it already has. */
	provision: (sessionId: string) => Promise<Sandbox>;
	/** Give back the compute and keep the workspace, so a later `provision` picks it up again. */
	park: (sessionId: string) => Promise<void>;
};

/** One session as a harness sees it. */
export type Run = {
	sessionId: string;
	read: () => Promise<Entry[]>;
	/** Append all of `bodies` or none. Rejects once another runtime has taken the session over. */
	append: (bodies: readonly RunBody[]) => Promise<Entry[]>;
	/** The session's sandbox, provisioned on first use. */
	sandbox: () => Promise<Sandbox>;
	signal: AbortSignal;
};

/**
 * The agent loop. It keeps nothing between calls: everything it knows comes from `run.read()`.
 *
 * A call takes the pending inbound entries (`taken`), writes each transcript item as it
 * is produced (`message`), and ends the run by appending `settled`, together with an
 * `output` when there is something to say. It may be killed at any point and called
 * again, so each append has to leave a log it can resume from.
 */
export type Harness = (run: Run) => Promise<void>;

export type PublishRequest = {
	destination: Destination;
	text: string;
	/** The same key always names the same message. A publisher must not deliver it twice. */
	idempotencyKey: string;
};

export type Publisher = (request: PublishRequest) => Promise<{ ref?: string }>;

export type Verdict =
	| { allow: true }
	/** `notice`, if given, is published in place of the output. It must be safe for the destination. */
	| { allow: false; reason: string; notice?: string };

/** Decides whether an output may go to a destination, given the labels of everything the session has read. */
export type Disclosure = (request: {
	text: string;
	destination: Destination;
	labels: readonly string[];
}) => Verdict | Promise<Verdict>;
