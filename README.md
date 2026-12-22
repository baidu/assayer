# Assayer

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Assayer on arXiv: 2612.28472](https://img.shields.io/badge/arXiv-2612.28472-b31b1b.svg)](https://arxiv.org/abs/2612.28472)

**Assayer** is a runtime for evolving multi-agent systems. A procedure — a code-repair pipeline, a prompt optimizer, a slide editor — is written as a graph in the **iter** format. The runtime executes the graph step by step, records every external call, and lets an evolver derive new versions of it. The evolver, **Touchstone**, is itself an iter: the thing that modifies the system is a component of the system it modifies.

![Overview: a parent iter, the evolver iter that derives it, and the derived iter, all run by one runtime](docs/figures/overview.png)

> The [Assayer paper](https://arxiv.org/abs/2612.28472) describes the iter format and runtime. The Touchstone paper describes the evolution algorithm. See [Citation](#citation) for both BibTeX entries.

## What is in the box

| Part | Where | Docs |
|---|---|---|
| **iter format** — five node kinds, four route primitives, an `editable` surface, lineage and derivation checks | `packages/shared/src/iter/v3/` | [docs/iter-format.md](docs/iter-format.md) |
| **Runtime** — small-step execution, five ports, tape and replay, sandboxed execution, resume | `packages/shared/src/iter/v3/` | [docs/runtime.md](docs/runtime.md) |
| **Touchstone** — the evolution loop: proposer, deterministic gates, census and noise band, final selection | `packages/orchestrator-cli/src/iter/v3/touchstone/`, `iters/v3/touchstone/` | [docs/touchstone.md](docs/touchstone.md) |
| **Topics** — adapters for repository repair, image super-resolution, image editing, slide editing and repair | `iters/v3/topics/` | [docs/datasets.md](docs/datasets.md) |
| **Console** — web UI for projects, iter runs and evolution progress | `packages/report-console/`, `packages/console-web/` | |

## Key features

- **Self-applicable format.** Prompts, gate rules, policies, configuration and executable leaves are separate, individually addressable components. The evolver is written in the same format as what it evolves.
- **Selective editability.** Every iter declares an `editable` surface. Open one component class and freeze the rest; a derived iter that changes anything else is rejected before it runs.
- **Replayable runs.** All external calls go through five ports and are recorded on a tape. A run can be replayed and diffed against another implementation of the same procedure.
- **Noise-aware selection.** Outcomes are paired per case and compared against a noise band; a tie triggers more observation, not a win.
- **Objective-agnostic.** Topics plug in a dataset schema, a judge and a fitness form. Script-judged and LLM-judged topics share the same loop.

## Console

The web console is where you talk to the analysis agent, follow runs, and configure evolutions.

| | |
|---|---|
| ![Home: projects and chats](docs/figures/console-home.png) | ![Chat with the analysis agent](docs/figures/console-chat.png) |
| Home: projects and chats | Chat with the analysis agent |
| ![Run artifacts and file preview](docs/figures/console-files.png) | ![Evolver results](docs/figures/console-evolver.png) |
| Run artifacts and file preview | Evolution results: final pick and why it was chosen |
| ![Per-generation process and diff](docs/figures/console-evolver-process.png) | ![Artifact preview](docs/figures/console-artifact-preview.png) |
| Per-generation process and diff | Artifact preview |

![Starting an evolution](docs/figures/demo-evolution-start.gif)

*Starting an evolution from the chat: type the request, load the evolver, check the configuration and follow the run.* An [MP4 version](docs/figures/demo-evolution-start.mp4) is available.

![After an evolution](docs/figures/demo-evolution-result.gif)

*After an evolution: the final pick and why it was chosen, the results of every generation next to the seed, the deck it produced, the process and the configuration.* An [MP4 version](docs/figures/demo-evolution-result.mp4) is available.

![Task walkthrough](docs/figures/demo-task-flow.gif)

*Following one repair task: the task card, the chat with the analysis agent, and the run, progress, files and diff tabs.* An [MP4 version](docs/figures/demo-task-flow.mp4) is available.

The evolver iter itself is a graph; the strip above the chat expands into it: [iter workflow](docs/figures/console-iter-graph.png).

## Quick start

Requirements: Node ≥ 20, pnpm 8, Docker (for sandboxed coding-agent sessions), and an OpenAI-compatible LLM gateway. A coding agent CLI (`codex` or `claude-code`) must be on `PATH`.

```bash
git clone https://github.com/baidu/assayer.git
cd assayer
pnpm install
pnpm build

cp .env.example .env
# edit .env: ONEAPI_BASE_URL, ONEAPI_API_KEY, MAIN_MODEL

# list the iters shipped with the repo
npx tsx packages/orchestrator-cli/src/cli.ts iter list

# start the console (http://127.0.0.1:8610)
pnpm build:web
pnpm console
```

### Check the installation

```bash
pnpm test     # unit tests; no gateway, Docker or dataset needed
pnpm lint
```

### A minimal iter

[`iters/v3/examples/draft-check-fix.iter.json`](iters/v3/examples/draft-check-fix.iter.json) is the smallest complete iter: an agent node drafts a function, a deterministic checker scores it, and the graph loops back with the checker's feedback until the draft passes or the rewrite budget runs out. Its test registers the one checker the iter needs, runs the graph against a scripted model, then replays the recorded tape and compares the two traces:

```bash
pnpm vitest run packages/shared/src/iter/v3/example.test.ts
```

[`packages/shared/src/iter/v3/example.test.ts`](packages/shared/src/iter/v3/example.test.ts) is about 50 lines and shows the whole embedding API: `validateV3Iter`, `registerRun`, `runGraph3`. The format is described in [docs/iter-format.md](docs/iter-format.md).

### Run a seed iter on one repository

The `seed` topic repairs a repository at a given commit: an agent writes a patch, a gate checks it, and the harness decides whether it resolves the issue.

```bash
npx tsx packages/orchestrator-cli/src/iter/v3/seed/runSeed.ts \
  <out-dir> <repo-dir>
```

### Run an evolution

Prepare a dataset (see [docs/datasets.md](docs/datasets.md)), write a spec, and start the evolver:

```bash
npx tsx packages/orchestrator-cli/src/iter/v3/touchstone/runTouchstone.ts spec.json
```

The spec format and the artifacts written to `root` are described in [docs/touchstone.md](docs/touchstone.md#running-an-evolution).

## Topics and datasets

No dataset files ship with this repository. Each topic has a preparation script that turns the original dataset into a `cases.jsonl`.

| Topic | Task | Dataset | Judge |
|---|---|---|---|
| `seed` | repository repair | SWE-bench Verified | harness |
| `imagesr` | 4× real-world super-resolution | DRealSR | LLM + reference |
| `srmetric` | 4× real-world super-resolution | DRealSR | script (PSNR / SSIM) |
| `pruning` | pruning a pretrained language model to a target sparsity | OPT models + WikiText-2 | script (perplexity + sparsity audit) |
| `image` | image editing | small in-repo set | LLM |
| `artifact` | generic artifact production | any `cases.jsonl` | LLM |
| `pptedit` | slide editing by instruction | PPTArena | LLM + reference |
| `pptfix` | slide layout-defect repair | PPTBench V3 | script |
| `deckedit` | slide editing by instruction | DECKEDIT-BENCH | LLM (two axes) |

## GEPA and DGM as iters

`iters/v3/gepa.iter.json` and `iters/v3/dgm.iter.json` express two published optimizers as iter graphs: the control flow lives in the graph, and each step calls the original implementation through a bridge process (`scripts/iter/gepa/bridge.py`, `scripts/iter/dgm/bridge.py`). The upstream projects are not vendored. To run these iters, check out [GEPA](https://github.com/gepa-ai/gepa) at `third_party/gepa` and [DGM](https://github.com/jennyzzt/dgm) at `third_party/dgm` (or point `EVO_DGM_ROOT` at it). Attribution and licenses are in [NOTICE](NOTICE).

## Evolution results

Results from the Touchstone paper will be added here once the final runs are complete.

## Repository layout

```
packages/
  shared/                 iter format, runtime, sandbox, coding-agent adapters
  orchestrator-cli/       CLI, Touchstone, topics, seed runner
  report-console/         console backend
  console-web/            console frontend
iters/v3/
  touchstone/             the evolver iter + its prompts and catalog
  seed/                   seed iters (seed-min, evolved gen-4 / gen-9) + train/val/test split ids
  topics/<name>/          topic adapters
  <topic>-seed/           seed iters for artifact topics
  gepa/, dgm/             GEPA and DGM expressed as iters (file: runners)
  examples/               a minimal hand-written iter
scripts/data/             dataset preparation scripts
docs/                     format, runtime, evolver, datasets
```

## Citation

Please cite the paper that describes the part of Assayer you use.

**The format and the runtime (this repository)**

Jiawen Song, Yinxia Hong, and Zhengxin Luo. *Assayer: A Self-Applicable Graph Format for Evolving Multi-Agent Systems*. [arXiv:2612.28472](https://arxiv.org/abs/2612.28472), 2026.

**The evolution algorithm**

Jiawen Song, Yinxia Hong, and Zhengxin Luo. *Touchstone: An Objective-Agnostic Evolution Algorithm for Multi-Agent Systems Expressed as Graphs*. arXiv preprint, 2026.

```bibtex
@misc{assayer2026,
  title         = {Assayer: A Self-Applicable Graph Format for Evolving Multi-Agent Systems},
  author        = {Song, Jiawen and Hong, Yinxia and Luo, Zhengxin},
  year          = {2026},
  eprint        = {2612.28472},
  archivePrefix = {arXiv},
  primaryClass  = {cs.SE},
  url           = {https://arxiv.org/abs/2612.28472}
}

@misc{touchstone2026,
  title         = {Touchstone: An Objective-Agnostic Evolution Algorithm for Multi-Agent Systems Expressed as Graphs},
  author        = {Song, Jiawen and Hong, Yinxia and Luo, Zhengxin},
  year          = {2026},
  howpublished  = {arXiv preprint}
}
```

## License

Apache-2.0. See [LICENSE](LICENSE). Third-party attributions are in [NOTICE](NOTICE).

## Contributors

Jiawen Song, Yinxia Hong, Zhengxin Luo, Rui He, Lili Zhang
