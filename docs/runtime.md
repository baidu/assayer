# Runtime semantics

The runtime executes one iter graph at a time. This page describes what happens during a run: how nodes see the outside world, how runs are recorded and replayed, what makes two runs "equivalent", and how a run can be resumed. It follows the system paper (§IV).

## Small-step execution

A run is a sequence of steps. Each step:

1. Resolves the current node's `inputs` against the current scope (outputs of earlier nodes in the same graph, `iter.*` config values, store reads).
2. Calls the node's backend through a **port** and writes the result into the scope under the node's id.
3. Evaluates the node's route (`next` or `on`) and moves the cursor.

Only one node runs at a time unless an `over` is active (see below). The step count, the frame stack and the store snapshots are saved after every step, so a crash loses at most one step.

## Ports

A node never touches the host directly. The engine gives it a context with five ports:

| Port | Used for |
|---|---|
| `llm` | single model calls (agent nodes, judges) |
| `session` | coding-agent sessions (edit files, run commands inside the sandbox) |
| `exec` | commands, containers, probes, `file:` runners, `exec-script` nodes |
| `random` | seeded draws; also records the completion order of `over` items |
| `clock` | wall-clock and budget queries |

Everything that leaves the process goes through a port. That is what makes replay possible.

## Tape and replay

In **live** mode every port call is forwarded to the host backend and appended to a tape as `{path, port, seq, request, response}`, where `path` is the full node path (for example `T1/T3/S(C)/produce`) and `seq` counts calls to that port at that path.

In **replay** mode the tape is the only backend: the recorded response is returned and the incoming request is compared with the recorded one. The tape reports three kinds of divergence:

- `request-mismatch` — same path, port and seq, different request
- `dist-mismatch` — a different candidate was selected
- `unconsumed` — a recorded response was never requested

Nondeterminism is confined by construction: an `agent` node's result is its *parsed* output, a random draw's result is the *drawn decision* (not the generator state), and `check` nodes read only variables and stores.

## Conditional equivalence

Two implementations (for example a hand-written pipeline and the iter that replaces it) are equivalent when, for the same scripted external inputs, they produce the same sequence of port calls and the same return value. The repo ships a differential harness (`shared/src/testing/iterEquiv`) that runs both sides against the same scripted backends and reports the first divergence. The same harness drives mutation tests: change one pointer in the iter, run both versions, and assert that the first divergence is at the changed node.

## Conventions that make equivalence possible

Three rules keep the graph honest:

1. **Step boundaries are external calls.** A node ends when its port call returns. No hidden model calls inside host functions unless they go through a named agent definition (see [iter-format.md](iter-format.md#named-definitions)).
2. **Stores are the only mutable state.** Nodes do not share memory; they write to declared `store` nodes and read them back by name.
3. **Back edges are declared.** Every loop in the graph is an explicit `loop` route with a `limit`. Undeclared cycles fail validation.

## Resilience

The runtime provides the stability mechanisms that agent projects otherwise re-implement per system:

- **Execution:** model chains with cross-family fallback, model rotation, failure classification (`infra` vs `code`), same-model and next-model retries, per-model and total quotas, liveness detection, per-call timeouts.
- **Flow:** per-scope and global budgets, back-edge limits, scoped stores, bounded-concurrency `over` with explicit joins, partial-failure statuses, `onExhausted`, human escalation.

These are configured through `iterator.policies` and overridden per node. A run that exhausts its budget routes to `escalate: "human"` instead of failing silently.

## Run state and resume

The run state is written after every step: frame stack (path, cursor, variables, back-edge ledger), store snapshots, port sequences, `over` progress and the step count. Resuming restores it and re-enters subgraphs by path; only unfinished `over` items run, and recorded inputs are reused rather than re-requested. Containers and workspaces are caches rebuilt from the stores by idempotent `materialize` nodes.

The same state serves three consumers: the console (where the run is now), engine-level resume after a crash, and the evolver's diagnosis. Engine resume continues at the next node unchanged.

## Sandboxed execution

Coding-agent sessions and `exec-script` nodes run in an isolated sandbox:

- A separate mount namespace hides host paths not listed in `EVO_AGENT_KEEP`; `EVO_AGENT_HIDE` removes secrets.
- Network is cut (`EVO_NO_NET=1`) unless a node's policy explicitly opens it.
- The LLM gateway credential is passed to the agent process, never into the sandbox filesystem.
- Docker calls go through a broker socket (`EVO_DOCKER_BROKER_ON=1`) so the sandbox can start sibling containers without holding the host socket.

## Editability

An evolver may change only what `editable` lists. The derivation check runs before a derived iter is executed and rejects:

- changes outside `editable`
- changes to frozen regions (`formatVersion`, `meta/`, `fitness`, `taskSuite`, `budget`, evaluation rules)
- weakened limits (a `max` that grows, a back-edge `limit` that grows, a hard prerequisite that stops pointing at a check node)

This is what lets an experiment open one component class (prompts, or gate rules, or graph structure) and freeze the rest.
