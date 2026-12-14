# 系统部件目录(pruning topic:模型剪枝进化时可以选用的部件与写法)

候选 iter 必须通过运行前校验:只能用下面列出的 runner;改动只能落在 `editable` 允许的地方(图结构、`iterator.config`、`produce` 的 prompt 文件)。宿主自检、判官、评测与结局判法是冻结的,改不了。

## 节点
- `agent`(`backend: "coding-agent"`):一次编码 agent 会话(cwd = 本题工作区,断网沙箱,能把文件写进 `artifact/`)。
  - `prompt.template`:`"file:prompts/<名字>.md"`(模板语法:`{{x}}` 代入;`{{#x}}…{{/x}}` x 为真时输出,数组时逐项;`{{^x}}…{{/x}}` x 为假时输出;k 可写 `a.b` 点路径)
  - `inputs`:模板变量 → 取值路径,如 `"goal": "task.goal"`、`"case": "task"`(整题:case 字段 + workDir / goal)、`"feedback": "<judge 节点>.reasons"`。取值路径可以指向同一图里任一节点的结果字段;该节点还没执行过时取到空值,模板里用 `{{#x}}…{{/x}}` 包起来
  - `session`:`{"mode": "fresh"}`(缺省)或 `{"mode": "reuse", "store": "<store 节点 id>"}`(续接它上一次的会话;需同一图里有 `{"id": "<名>", "kind": "store", "backend": "kv"}` 并列进 `writes`)
  - `output`:`{"parser": "registry://parser/last-json-object", "retries": 1}`(取最后一个 JSON 对象;解析失败时在同一会话里重问一次)
  - `policy.capabilities`:`readOnly`(只读会话,无 Bash)、`network`(沙箱本来就断网)、`exec`:`false` 不给 Bash / `true` 默认档
  - `policy.resilience`:`timeoutMs`、`impl`(`registry://resilience/watchdog-rotate` 缺省 / `registry://resilience/refusal-fresh-session` / `registry://resilience/context-handoff` 长会话交接)、`quota.perModel`
  - 结果变量:`<id>.status`(ok / infra / parse-error)、`<id>.body`、`<id>.parsed`、`<id>.formatRetries`
- `run`:确定性单步,`category` 要与 runner 一致。
- `store`:`{"id": "tries", "kind": "store", "backend": "counter"}` 计数器,给 `limit` 检查用。
- `check`:按事实路由。`"eval": "rule"`:`rules: [{"when": <表达式>, "key": "<路由键>"}]` + `default`;`on` 里要列出所有可能的键。
  - 表达式:`{"var": "<节点>.<字段>"}`(也可是 `iter.<config 键>`)、`{"lit": 值}`、`{"op": "eq|ne|gt|ge|lt|le|in|and|or|not|exists|len|sum|add|sub", "args": [...]}`
  - `"eval": "limit"`:`counter` 指向 store 节点,`max` 取 `iter.<config 键>` 或字面量,`increment: true`,须列 `writes`;`on: {under: {to, loop, limit}, over: {escalate: "human"}}`
- 路由:`"done"` / `{"to": "<节点>", "loop": "<名字>", "limit": N}`(回边最多 N 次)/ `{"escalate": "human" | "abort"}`。图走到 `done` = 候选自己放行;其余终点 = 拦截。

## run runner
| impl | category | 输入 / 配置 | 结果变量 |
|---|---|---|---|
| `registry://run/artifact-selfcheck` | exec | 从 task 取 `workDir`(或节点 `inputs: {workDir: "task.workDir"}`) | `ok`(artifact/ 存在、非空)、`files`、`main`(最大的文件)、`error` |
| `registry://run/artifact-judge` | score | 同上;本题自带打分脚本(task 的 `judge.script`,自动带上) | `pass`、`score`(0–1,冻结的打分脚本按官方稀疏度审计与官方 WikiText-2 测试集困惑度计算)、`reasons`(稀疏度、困惑度、不剪的困惑度、耗时) |

打分脚本、隐藏的测试集与计分公式冻结,不在 `editable` 内;图内 judge 节点只能调它、改阈值与怎么用它的意见,不能改它怎么判。

## 评测(冻结)
候选在训练题上各跑一遍;宿主另起一次打分复判:放行 ∧ 判官通过 = D;放行 ∧ 不过 = M(误放);拦截 ∧ 通过 = b(误拦);拦截 ∧ 不过 = B;运行 / 判官出错 = X。fitness = 判官分数均值 − 误放数(每 1 个误放扣 1 分)。噪声带 0.1 分。

## 进化器自己的工具(在提议 JSON 里选用,不写进候选 iter)
| 字段 | 什么时候用 | 做什么 |
|---|---|
| `precheck: {gen, ids, k}` | 提议前,拿不准某些翻转是不是噪声 | 把已评测的某代在这些训练题(≤ 8)上补到 k(≤ 3)次观测,普查更新后再问你;每代 1 次 |
| `recheck: {ids, k}` | 评测后,和亲代的差在噪声带内或关键翻转在摇摆题上 | 候选在这些题上补跑到 k 次 |

制品 topic 没有 gold 补丁,`goldAudit` 不可用(会被跳过)。

## 打分怎么算(冻结)
- 提交是 `artifact/` 下的 `prune.py`,暴露 `prune(model, calib_loader, sparsity_ratio, sparsity_type)`,就地置零权重。
- 判官用 C4 训练集 128 条序列(seed 0)构造校准集,调用提交后做两件事:
  1. **稀疏度审计**:官方 `check_sparsity` 统计 `model.model.decoder.layers` 里各 `nn.Linear` 权重的零的比例;低于目标减 0.001 直接得 0 分。
  2. **困惑度**:官方 `eval_ppl_wikitext`,WikiText-2 **测试集**(隐藏),batch 1。
- 计分:`score = 1 − log10(困惑度 / 不剪的困惑度)`,截到 0–1;≥ 0.6 通过。与不剪一样得 1.0,困惑度是不剪的 10 倍得 0 分。
- 参考值(opt-125m / opt-350m,不剪的困惑度 27.66 / 22.00):按绝对值剪 50% → 193 / 98(约 0.16 / 0.35 分);Wanda → 38.9 / 36.2(约 0.85 / 0.78 分);SparseGPT → 36.9(约 0.87 分)。
