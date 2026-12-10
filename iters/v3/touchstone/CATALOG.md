# 系统部件目录(进化时可以选用的部件与写法)

候选 iter 必须通过运行前校验:只能用下面列出的 runner、执行档、稳定性实现;改动只能落在候选 iter 自己 `editable` 列出的地方(code 种子:solve 模板、skills、agents / gates / templates、config;制品种子:图里所有节点、config、agents / gates / templates、prompts 目录下任意文件,含新建 `file:` runner)。外壳(probe / audit)、治理、评测、budget 是冻结的;`gate` 节点(hardPrereqs)必须保留。

## 节点
- `agent`(`backend: "coding-agent"`):一次编码 agent 会话。`role` 一律写 `"modify"`(校验只接受这个值,独立复核 / 验收节点也是);新开会话不写 `session` 字段。
  - `prompt.template`:`"file:prompts/<名字>.md"`(模板语法:`{{x}}` 代入;`{{#x}}…{{/x}}` x 为真时输出;`{{^x}}…{{/x}}` x 为假时输出)
  - `inputs`:模板变量 → 取值路径,如 `"problem": "task.problem"`、`"note": "<某节点>.body"`、`"upstream": "<upstream-notes 节点>.block"`。取值路径可以指向同一图里任一节点的结果字段(如 `<id>.parsed.<字段>`、`<id>.body`);该节点还没执行过时取到空值,模板里用 `{{#x}}…{{/x}}` 包起来
  - `session`:`{"mode": "fresh"}`(缺省,每次进入都新开会话)或 `{"mode": "reuse", "store": "<store 节点 id>"}`(同一节点再次进入时续接它上一次的会话);reuse 需要同一图里有 `{"id": "<名>", "kind": "store", "backend": "kv"}` 节点,并把它列进该 agent 节点的 `writes`
  - `output`:`{"parser": "registry://parser/last-json-object", "retries": 1}`(取最后一个 JSON 对象;解析失败时在同一会话里重问一次)
  - `policy.capabilities`:`readOnly`(只读会话,无 Bash)、`network`(false = 禁联网工具;沙箱本来就断网)、`exec`:`false` 不给 Bash / `true` 默认档 / `{"allow": ["sandbox-docker"]}`
  - `policy.resilience`:`timeoutMs`(单次会话超时;不写时用宿主缺省,实际生效值与来源见每代 SUMMARY 开头的「生效配置」)、`impl`(`registry://resilience/watchdog-rotate` 缺省 / `registry://resilience/refusal-fresh-session` 拒答时开新会话换模型 / `registry://resilience/context-handoff` 上下文快满时先让 agent 把交接笔记写进工作目录 `.evo_notes/handoff.md`、再开新会话接续,配 `liveness.killOn: ["context>80%"]` 设阈值(缺省 80%:要赶在底座自动压缩之前把笔记写完),适合长会话节点)、`quota.perModel`
  - 结果变量:`<id>.status`(ok / infra / parse-error)、`<id>.body`(最终回复)、`<id>.parsed`(解析出的 JSON)、`<id>.formatRetries`、`<id>.failure`(status 为 infra 时的失败大类:channel / env / timeout)、`<id>.timedOut`(会话是否被时限结束;有最终回复时也可能为 true)
- `run`:确定性单步,`category` 要与 runner 一致,配置写在 `config`。
- `check`:按事实路由。`"eval": "rule"`:`rules: [{"when": <表达式>, "key": "<路由键>"}]` + `default`;`on` 里要列出所有可能的键。
  - 表达式:`{"var": "<节点>.<字段>"}`、`{"lit": 值}`、`{"op": "eq|ne|gt|ge|lt|le|in|and|or|not|exists|len|sum|add|sub", "args": [...]}`
- 路由:`"done"` / `"return"`(字符串写法;solve 模板里放出补丁用 `"pass": "return"`,不能写成 `{"to": "return"}`,边不能跨层)、`{"to": "<节点>", "loop": "<名字>", "limit": N}`(回边最多走 N 次,用完整道题结束为未放出)、`{"escalate": "abort"}`

## 执行档(`capabilities.exec.allow`)
- `shell`:沙箱内完整 Bash
- `sandbox-docker`:Bash 可以跑 `evo-docker`(在 base / 候选容器里验证用)和一组只读 / 工作区内的命令:`ls cat grep find head tail wc pwd mkdir cp mv`,`git diff / status / log / show`。沙箱在文件系统层只放回本题工作区与 scratch 目录,所以这些命令读不到任何别的跑、gold / 反例补丁或测试补丁。`Read / Edit / Write` 可读写工作区与 scratch(`.evo_scratch` 里写的目录)

## 受控 docker
agent 碰 docker 只能经 `evo-docker`(子命令白名单;run / build 强制断网;资源名自动加本题前缀;绑定挂载只许 scratch)。本题 base 镜像名在工作区 `.evo_base_image`(一行)。**能用的写法**(gen-1 真实会话验证过):`evo-docker run --rm --entrypoint sh <镜像名字面值> -c '<命令>'`;要挂载时 `-v <工作区 .evo_scratch 文件里写的路径>:/work -w /work`(只允许挂 scratch;文件可以先用 Write 写进 scratch 再这样挂进容器)。`-v "$PWD":/work`、`$(cat …)` 展开之类会被挂载规则拒绝,路径要写字面值。

## run runner
| impl | category | 配置 / 输入 | 结果变量 |
|---|---|---|---|
| `registry://run/exec-script` | exec | `config.script`(sh 脚本)、`config.timeoutMs` | 在隔离容器里跑(镜像 = 本题 base,断网,工作区只读挂 `/work`,cwd `/work`);标准输出最后一行若是 `{"facts":{...}}`,其中各键成为结果变量;另有 `exitCode`、`conclusion`(其余输出) |
| `registry://run/workspace-diff` | exec | — | `changed`(去掉 `.evo_*` 后改动的已跟踪文件数)、`files`、`nonEmpty`、`bytes` |
| `registry://run/seed-gate` | exec | — | `verdict`:补丁非空 → `pass` |
| `registry://run/verify-verdict` | exec | — | `verdict`:工作区根目录 `.evo_verify_verdict` 以 pass 开头 → `pass`,否则 `fail` |
| `registry://run/upstream-notes` | operator | `config.from`:节点 id 列表;`inputs` 里同名键取这些节点的结果 | `block`:按顺序列出各节点最近一次结论的文本段(没跑过的跳过),给 prompt 的 `{{#upstream}}` 段用 |

## 判分规则(评测环境,冻结)
正式评测用 SWE-bench 官方 harness 判分,顺序是:
1. 在 base 上打放出的补丁(去掉 `.evo_*` 等工具文件);
2. 官方测试补丁涉及的测试文件先复原到 base,再打上官方测试补丁——补丁对这些文件的改动会被覆盖,不计分;
3. 补丁改了的其他测试文件保留,会影响 PASS_TO_PASS 的结果;
4. 跑 FAIL_TO_PASS 与 PASS_TO_PASS,全过才算 resolved。
所以改测试不被禁止;流程内部怎么对待仓库已有测试(能不能改、门禁拿哪些测试判),是可以进化的选择。

## 进化器自己的工具(在提议 JSON 里选用,不写进候选 iter)
| 字段 | 什么时候用 | 做什么 |
|---|---|---|
| `precheck: {gen, ids, k}` | 提议前,拿不准某些翻转是不是噪声;或噪声带内要用效率取舍、而"效果一样"的结论主要建立在单跑(k=1)/摇摆观测上 | 把已评测的某代在这些训练题(≤ 8)上补到 k(≤ 3)次观测,普查更新后再问你;每代 1 次。平局复核时 ids 选不稳定并集(双方 swing 题 ∪ 两者第一次结局不同的题)中影响最大的题 |
| (自动,不用选)`badAudit` | 候选改了门禁结构(节点增删 / check 规则 / 门禁类 run 节点) | 全量评测前,进化器自动拿亲代误放题(≤ 6)的已知错误补丁当产出过一遍候选的门(不判分),报告在 `evidence/_badaudit/`;**第 1 轮里第一个放出出现就带着已出的结果回来**(放出的题快、被拦的题慢,等慢题不改变"要不要修正"),仍在跑的题结果稍后补写进档案;下一次提议要写 `badAuditResponse: {decision: fixed 或 accept, reason}`。只改 prompt 不触发 |
| `goldAudit: {ids, tests?}` | 改动收紧了判据或加了门禁 | 全量评测前用候选在这些训练题(≤ 6)上以 gold 模式跑一遍(gold 补丁的源码部分当作产出,不判分),报告哪些被拦;有误拦可以改一次。`tests`:`keep`(缺省,测试文件保留流程里的改动)/ `base`(测试文件保持 base)/ `gold`(打上维护者的测试更新,只作诊断) |
| `recheck: {ids, k}` | 评测后,和亲代的差在噪声带内或关键翻转在摇摆题上 | 候选在这些题上补跑到 k 次 |
