# The iter format (v0.3)

An **iter** is a JSON file that describes a multi-agent procedure as a graph. Assayer's runtime executes the graph step by step, records every external call, and lets an evolver derive new versions of it. This page summarises the format; the full semantics are in the system paper (§III).

The smallest complete example ships in the repo: [`iters/v3/examples/draft-check-fix.iter.json`](../iters/v3/examples/draft-check-fix.iter.json). An LLM writes a function, a deterministic checker scores it, and the graph loops back with the checker's feedback until the function passes or a rewrite budget runs out.

```json
{
  "formatVersion": "0.3.0",
  "meta": { "id": "draft-check-fix", "name": "...", "description": "...", "intents": ["..."] },
  "artifact": { "class": "code", "target": "registry://target/snippet" },
  "iterator": {
    "config": { "maxRewrites": 3 },
    "graph": {
      "entry": "draft",
      "nodes": [
        { "id": "tries", "kind": "store", "backend": "counter" },
        { "id": "draft", "kind": "agent", "backend": "llm", "prompt": { "template": "...{{feedback}}" }, "inputs": { "feedback": "chk.feedback" }, "next": { "to": "chk" } },
        { "id": "chk",   "kind": "run",   "category": "score", "impl": "registry://example/check-add@1", "inputs": { "code": "draft.raw" }, "next": { "to": "pass" } },
        { "id": "pass",  "kind": "check", "eval": "rule", "rules": [{ "when": { "op": "eq", "args": [{ "var": "chk.pass" }, { "lit": true }] }, "key": "yes" }], "default": "no",
                         "on": { "yes": { "return": { "status": "ok", "set": { "code": "draft.raw" } } }, "no": { "to": "budget" } } },
        { "id": "budget", "kind": "check", "eval": "limit", "counter": "tries", "max": "iter.maxRewrites", "increment": true, "writes": ["tries"],
                         "on": { "under": { "to": "draft", "loop": "rewrite", "limit": 10 }, "over": { "escalate": "human" } } }
      ]
    }
  },
  "governance": { "profile": "research", "disabled": ["reviewerIsolation", "holdoutSealed", "gapGate", "hardPrereqs", "humanGate"] },
  "editable": ["/iterator/graph/nodes/1/prompt", "/iterator/config/maxRewrites"]
}
```

## Top-level fields

| Field | Purpose |
|---|---|
| `formatVersion` | `"0.3.0"`. Readers accept newer minor versions within the same major. |
| `meta` | `id`, `name`, `description`, `intents`. Human-facing; `id` must match the file name. |
| `artifact` | What the iter produces: `class` (`code` / `knowledge` / `iterator`) and a `target` reference. |
| `iterator` | The graph plus `config`, `templates`, `policies`, `agents`, `gates`. |
| `governance` | Which safety rules apply (see Policies). |
| `editable` | JSON Pointers (with `*` wildcards) an evolver may change. Everything else is frozen. |

Optional top-level fields used by the evolver: `fitness`, `taskSuite`, `budget`, `evaluator`.

## Nodes

Five node kinds. Every node has an `id` unique within its graph and a `next` (or `on`) route.

| Kind | What it does | External calls |
|---|---|---|
| `agent` | One LLM session, driven by a prompt template. | one session per execution |
| `run` | One registered step: a host function (`registry://…`), a sandboxed script (`registry://run/exec-script`), or a `file:` runner. | one exec per execution |
| `check` | Evaluates a rule or a limit and routes. No model call. | none |
| `store` | Declares a named store (`counter`, `map`, `list`, …). | none |
| `subgraph` | A nested graph with its own `entry`, `return` and `over` (loop) declarations. | whatever its nodes do |

### Agent nodes

```json
{ "id": "draft", "kind": "agent", "backend": "llm",
  "role": "one-line description shown in the console",
  "prompt": { "system": "...", "template": "file:prompts/draft.md", "partials": { "rules": "file:prompts/rules.md" } },
  "inputs": { "feedback": "chk.feedback" },
  "policy": { "capabilities": { "readOnly": true }, "resilience": { "timeoutMs": 600000 } },
  "next": { "to": "chk" } }
```

- `prompt.template`, `prompt.system` and each partial may be inline text or a `file:` reference resolved relative to the iter file.
- `inputs` bind template variables to expressions over the current scope (`chk.feedback` reads the output of node `chk`).
- `policy.capabilities` and `policy.resilience` override the iter-level defaults.
- Output fields: `raw` (reply text), `status`, `files` (if the agent wrote files).

### Run nodes

```json
{ "id": "chk", "kind": "run", "category": "score", "impl": "registry://example/check-add@1",
  "inputs": { "code": "draft.raw" }, "next": { "to": "pass" } }
```

`impl` names a registered runner. `category` (`exec` / `score` / `kit` / …) decides which execution tier and sandbox profile apply. `registry://run/exec-script` runs an inline or referenced script inside the sandbox; `file:runners/x.py` runs a file runner shipped with the iter.

### Check nodes

Two evaluators:

- `eval: "rule"` — `rules: [{ when: <expr>, key }]` plus `default`. The first matching rule's key selects the route.
- `eval: "limit"` — increments a `counter` store and routes `under` / `over` against `max`. The `under` route may declare `loop` and `limit` (how many times this back edge may be taken).

Expressions use a small operator vocabulary: `{ "op": "eq" | "ne" | "lt" | "le" | "gt" | "ge" | "and" | "or" | "not" | "exists" | "in" | "len" | "add", "args": [...] }`, with `{ "var": "path" }` and `{ "lit": value }` as leaves.

### Routes

Four route primitives, used in `next` and `on`:

| Route | Effect |
|---|---|
| `{ "to": "nodeId" }` | continue at a sibling node |
| `{ "return": { ... } }` | end this graph (or subgraph) with the given outputs |
| `{ "to": "nodeId", "loop": "name", "limit": n }` | a back edge; `limit` is enforced per run |
| `{ "escalate": "human" }` | stop and hand over |

Subgraph routes stay inside the subgraph; a `return` inside a subgraph hands its outputs to the parent node's scope.

## Scopes, templates and budgets

- **Scopes.** Each graph (top-level or subgraph) has its own scope. A node reads outputs of earlier nodes in the same graph by id. Parent scopes are read-only.
- **Templates.** `iterator.templates.<name>` is a reusable subgraph. A `subgraph` node with `template: "name"` instantiates it; `over` entries override per-instance values (model, limits, prompts).
- **Budgets.** `iterator.policies.resilience` sets session-level limits (`perModel`, `total`, `timeoutMs`); `iterator.config` holds iter-level parameters that templates and `max` expressions can reference as `iter.<key>`. `iterator.config.model` names the model agent nodes run on; when it is absent they run on `MAIN_MODEL` from the environment, and a run with neither set stops with an error.

## Named definitions

`iterator.agents` and `iterator.gates` hold named definitions that host functions (runners) can call by name. The evolver's own graph uses these for its built-in reviews (for example `stall-check`, `coherence-review`). A definition has the same shape as an `agent` node plus a required `id`:

```json
"agents": {
  "stall-check": { "id": "stall-check", "kind": "agent", "backend": "coding-agent", "driver": "ts.agent",
                   "prompt": { "template": "file:host-prompts/stall.md" },
                   "policy": { "capabilities": { "readOnly": true }, "resilience": { "timeoutMs": 180000 } } }
}
```

Every run enters the scope of the iter being executed, so `agentCall("stall-check")` resolves to that iter's definition. There is no global baseline.

## Runners

A runner is a function registered under `registry://<family>/<name>@<version>`. The runtime resolves `impl` references against the registry before the run starts; an unknown reference fails validation. Runners receive their `inputs` and a context (`log`, `sandbox`, `session`) and return a JSON object that becomes the node's output.

Adding a new runner does not require a new node kind: write it as an `exec-script` node (sandboxed script) or a `file:` runner shipped with the iter.

## Policies and governance

`governance.profile` is `product` or `research`. Product profile enables `reviewerIsolation`, `holdoutSealed`, `gapGate`, `hardPrereqs` and `humanGate`; research profile disables the ones listed in `governance.disabled`.

## Editable surface and derivation

`editable` lists the JSON Pointers an evolver may change. Wildcards match one path segment (`/iterator/graph/nodes/*/prompt`). A derived iter must carry `lineage` (`parentId`, `parentHash`) and pass the derivation check: the diff between parent and child must touch only pointers under `editable`, must not weaken declared limits, and must keep hard prerequisites pointing at check nodes. The runtime rejects a derived iter that fails any of these.

## Operational semantics

The runtime executes one node at a time: resolve bindings, call the backend, write outputs to the scope, evaluate the route, record the event on the tape. External calls go through five ports (`exec`, `session`, `kit`, `reviewer`, `clock`) so a run can be replayed from the tape without calling the backends again. See [runtime.md](runtime.md).
