# omoi

A thin library for running agents in the cloud: an event comes in, an agent loop works
on it in a sandbox, and the answer goes back out. omoi is the part between those
pieces. It keeps the work durable, keeps credentials away from the agent, and decides
what may be posted where. The pieces themselves are adapters you choose.

> Early. The first vertical slice works end to end: Slack in, pi as the agent loop,
> Docker sandboxes, an egress gateway, Slack out. See [Status](#status) for what has
> and has not been exercised.

## How it fits together

```
 Slack, ... ──▶ ingress ──▶ session log ◀──▶ harness (agent loop) ──▶ model
                               ▲   │               │
                    labels     │   │ outputs       │ exec
                               │   ▼               ▼
                 egress gateway   disclosure ──▶ publisher ──▶ Slack, ...
                       ▲
                       └────────── sandbox (no credentials, no other way out)
```

- **Session log.** One append-only log per conversation, and the only durable state.
  Everything else can be killed and started again.
- **Harness.** The agent loop. It runs outside the sandbox and holds no state: it reads
  the log, continues from wherever it ends, and writes each step back before the next.
- **Hands.** The sandbox the agent's commands run in. Provisioned on the first tool
  call, parked when the run ends, with the workspace kept.
- **Egress gateway.** A separate process and the sandbox's only route to the network.
  It lets through an allow list of hosts, adds credentials to the upstreams you
  configure, and tells the control plane what each session read.
- **Disclosure.** Upstreams carry sensitivity labels. A session picks up the label of
  everything it reads, and an output is published only where the destination is
  cleared for all of them.

## Packages

| Package              | What it is                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `@omoi/core`         | The ports, the session log, and the runtime that drives a session. No dependencies.                                                        |
| `@omoi/store-sqlite` | Session store on `node:sqlite`.                                                                                                            |
| `@omoi/harness-pi`   | Agent loop on [pi](https://github.com/earendil-works/pi)'s `pi-agent-core`, with bash, read, write and edit tools that run in the sandbox. |
| `@omoi/hands-docker` | One container per session, workspace on a named volume.                                                                                    |
| `@omoi/egress`       | The gateway (`omoi-gateway`), its policy format, and the sandbox environment that points at it.                                            |
| `@omoi/slack`        | Events API ingress and a thread publisher.                                                                                                 |

[`examples/slack-docker`](examples/slack-docker) wires all of them into a Slack agent
in about a hundred lines.

## What it guarantees

- **An event is handled once.** Deliveries are deduplicated by id, and Slack is
  acknowledged only after the event is in the log.
- **A run survives its process.** A runtime holds a lease on the session it works on.
  If it dies, the lease runs out and any runtime resumes the session from the log. A
  runtime that was only stalled cannot write once another has taken over.
- **A tool call is never silently repeated.** If the process dies between starting a
  tool call and recording its result, the model is told the call was interrupted and
  decides for itself whether to repeat it.
- **An output is published once**, given a publisher that honours the idempotency key.
  The Slack publisher does so by carrying the key in message metadata.
- **The sandbox holds no credentials.** It has a per-session token that is good only
  at the gateway. Credentials are added there, and the token is removed before a
  request leaves.
- **Labels are recorded before the data arrives.** The gateway reports a labelled
  access and waits for the control plane to record it before forwarding anything. If
  it cannot be recorded, the request is refused.

What it does not do: it cannot make an arbitrary shell command idempotent, and it
labels by upstream, not by what a response contains.

## Try the example

Needs Node 26, pnpm and Docker.

```sh
pnpm install
cd examples/slack-docker
cp .env.example .env     # fill it in
pnpm gateway             # the gateway and the sandbox network, in Docker
pnpm start               # the control plane, on the host
```

Point a Slack app's Events API at `https://<your host>/slack/events`, subscribe it to
`app_mention`, and give it `chat:write` plus the history scope of the channels it
replies in. `policy.example.json` is the egress policy: which hosts are reachable,
which upstreams get credentials, and how sensitive each one is.

## Develop

```sh
pnpm check                       # format, lint, types
pnpm test                        # fast tests only
OMOI_DOCKER_TESTS=1 pnpm test    # also the tests that start containers
```

The durability tests kill the process at every point where it touches the outside
world and check that a fresh one finishes the job. `@omoi/core/testing` has the
helpers, and `storeContract` is the suite a new store has to pass.

Conventions:

- `packages/` holds what is published, `examples/` shows how to assemble it, `e2e/`
  tests the assembled whole against real containers.
- No classes. Types and functions: a port is a type, an adapter is a function that
  returns one.
- Packages export their TypeScript source and run on Node's type stripping. They are
  not published yet; publishing needs a build step.

## Status

Exercised by tests: the runtime, both stores, the pi harness with pi's scripted
provider, the gateway, and, against a real Docker daemon, sandboxes and the whole path
from event to reply.

Not yet exercised: the real Slack and model APIs.

Not built yet: other ingresses (GitLab, GitHub), other hands (Kubernetes, AgentCore),
context compaction, steering a run that is already in progress, and cleaning up the
workspaces of finished sessions (`destroy` exists on the Docker hands, nothing calls
it).

## License

MIT
