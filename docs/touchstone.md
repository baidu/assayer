# Touchstone: the evolution loop

Touchstone is Assayer's evolver. It is itself an iter (`iters/v3/touchstone/resumer.iter.json`) whose graph runs one generation after another: a proposer agent edits a copy of the parent iter, deterministic gates check the edit, the host evaluates the candidate on the training split, and the result is archived. At the end of the run a fixed selection rule picks the final generation. This page summarises the loop; the full description is in the Touchstone paper (§III).

## One generation

The evolver's `generation` template has one `agent` node (the proposer) and nineteen deterministic `run` / `check` nodes. In order:

| Phase | What happens |
|---|---|
| **read** | The host builds the proposer's workspace: a candidate directory copied from a parent (the proposer may choose which), read-only copies of every archived generation with its evaluation record, per-case evidence, a census of all generations, the archive summary, the topic's catalog of permitted parts, and the proposer's own notes from earlier generations. |
| **propose** | The proposer edits the candidate iter in place and ends with a structured summary: what was changed, where, and why. |
| **precheck** | Deterministic gates run on the proposal (below). A proposal that fails a gate is sent back to the proposer with the reason, up to the gate's budget. |
| **derive** | The candidate is validated as a derived iter: `lineage` must be present, the parent hash must match, the diff must lie inside `editable`, and the derivation check must pass. |
| **evaluate** | The host runs the candidate on every training case (and the validation split if one exists). Outcomes are collected per case. |
| **admit** | The generation's fitness is computed from the paired outcomes; the result is written to the archive and the proposer's notes are updated. |

A run is `maxGens` generations. The proposer never sees the test split.

## Census and noise band

Evaluation is stochastic, so Touchstone handles noise before comparing anything. For every training case the host assembles the outcomes of all runs of all generations into a matrix and classifies the case:

- **stable-delivered** — every observation is a delivery
- **stable-failed** — every observation is the same non-delivery outcome
- **swing** — outcomes differ across observations
- **unknown** — observed once

Comparisons are paired per case: two generations are compared on the cases both have run, and the difference is compared with a **noise band** fixed by the fitness form (one case for repository repair, 0.1 score for artifacts). A difference inside the band is a tie, not a win; a tie triggers more observation (a recheck) or the tie-break in final selection.

Fitness forms:

| Topic kind | Fitness |
|---|---|
| `code` (repository repair) | `D − M − max(0, 7 − D)` where `D` = delivered, `M` = misreleased (delivered but wrong) |
| `artifact` | `mean(score) − penalty × M` |

## Gates between proposal and evaluation

All gates are deterministic functions of the candidate and the archive; none calls a model.

| Gate | Checks | Budget |
|---|---|---|
| **lint** | the proposal does not instantiate a training case (hard-coded ids, copied test patches) | 1 |
| **materialize** | every referenced runner, execution tier and prompt file exists | 1 |
| **propose-ok** | the proposal summary is well-formed and lists the changed pointers | 1 |
| **gold audit** | (topics with reference solutions) run the parent's gate on the gold patch; if the parent mis-releases, the candidate must fix the gate | 1 |
| **bad-case audit** | (topics with reference solutions) run the candidate's gate on the parent's mis-released patches; the candidate must not release them | 1 |

A gate that exhausts its budget rejects the generation; the rejection is archived as a non-evaluated entry.

## The proposer

The proposer is a coding-agent session with read access to the workspace and write access only to the candidate directory. Its prompt is in `iters/v3/touchstone/prompts/`; the catalog of permitted parts is `iters/v3/touchstone/CATALOG.md` (for the evolver) and `iters/v3/<topic>/…/CATALOG.md` (for the topic). The catalog lists the runners, execution tiers, resilience implementations and template syntax a proposal may use. Anything outside the catalog fails `materialize`.

The proposer's model is set per run (`resumerModel`). It may read earlier generations and its own notes, which is how proposals improve across a run without a separate memory.

## Final selection

The rule is fixed before the run starts; the proposer has no vote.

1. Take the two generations with the highest mean fitness.
2. Top up both on the union of their swing cases and the cases whose first-run outcomes differ, to `k = 3` observations each.
3. If a validation split exists and the two differ on it by at least the noise band, the validation result decides.
4. Otherwise compare fitness; if still tied, compare misrelease count, then token cost, then the lighter diff (fewer changed pointers).

The selected generation is written as `final` in `progress.json` together with `step` and `decidedBy`.

## Running an evolution

The entry point is `packages/orchestrator-cli/src/iter/v3/touchstone/runTouchstone.ts`, which takes a JSON spec:

```json
{
  "runId": "my-run",
  "root": "/path/to/out/_evo_my-run",
  "harness": "/path/to/harness",
  "seedIter": "iters/v3/seed/seed-min.iter.json",
  "touchstoneIter": "iters/v3/touchstone/resumer.iter.json",
  "topic": "seed",
  "dataset": "/path/to/cases.jsonl",
  "suite": { "name": "train16", "idsFile": "iters/v3/seed/splits/train16_ids.txt", "sha256": "…" },
  "val": { "idsFile": "iters/v3/seed/splits/val12_ids.txt", "sha256": "…" },
  "conc": 8, "maxGens": 10, "lock": "/path/to/out/.lock",
  "resumerModel": "<model>",
  "mustHide": ["/path/to/test-split"]
}
```

- `harness` is the directory that provides `scripts/batch.sh` (one case per invocation) and `out/` for results. For the `seed` topic it wraps a SWE-bench-style evaluation; for `artifact` topics the host runs cases itself and `harness` is not needed.
- `mustHide` lists host paths the proposer must not read (the test split, reference patches).
- `progress.json` in `root` is updated after every phase; the console reads it.

Artifacts in `root`:

```
gens/gen-<n>/iter/        the candidate iter of each generation (with referenced files)
gens/gen-<n>/entry.json   proposal, gate results, status
gens/gen-<n>/eval.json    per-case outcomes and fitness
final.json                final selection record
progress.json             run progress
```

## Topics

A topic adapts the loop to a kind of artifact. It is a directory `iters/v3/topics/<name>/` with a `topic.json`:

| Field | Meaning |
|---|---|
| `kind` | `code` (evaluation by an external harness) or `artifact` (host runs the case, judge scores the output) |
| `caseIdField` | which field of a dataset row identifies the case |
| `caseSchema` | the inputs a case needs (`path`, `string`, `json`) |
| `judge` | `llm` (rubric + reference, k votes) or `script` (dataset-provided checker) |
| `fitness` | `swe` or `score` |
| `lintWords` | extra words the lint gate treats as instantiation |
| `seed` | the seed iter for this topic |
| `resumerHints` | topic notes given to the proposer |

Shipped topics: `seed` (repository repair), `artifact` (slide briefs), `image` (image editing), `imagesr` (super-resolution, LLM judge), `srmetric` (super-resolution, PSNR / SSIM script judge), `pptedit` / `pptfix` / `deckedit` (presentation editing and repair), `pruning` (pruning pretrained language models, script judge). Datasets are described in [datasets.md](datasets.md).

## Evolution extensibility

Because the evolver is an iter, its own prompts, gates and selection rule can in principle be put under an `editable` surface and evolved by an outer loop. The current evolver ships with `editable: []`; the evaluation rules and suite boundaries must stay outside any `editable` surface to avoid Goodhart effects. This is specified in the paper as a future experiment and not yet run.
