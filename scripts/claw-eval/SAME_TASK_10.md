# 十题同题学习：用户手动操作

这是用户选择的初步诊断：**10 题各学习一次，A/B/C 每组各一次**。共 40 条主运行，另有自动提取、比较和评分请求。它检验做过一次同题后的复用，不证明独立新任务的泛化，也不是官方榜单协议。学习解法可能直接被复用，必须按已见任务解释。

Pi 基线、Claw-Eval 提交、模型和工具保持原版本。仅修改本目录的独立适配层；不提交或推送代码。Docker、真实 Pi 接线测试和模型执行由用户操作。

## 固定任务及预算

| 批次 | 任务 | 学习/评测运行 | 整批估算上限 |
| --- | --- | ---: | ---: |
| HTTP | T006 邮件草稿、T008 待办、T010 联系人、T012 报销、T014 会议纪要、T016 知识库、T018 工单、T020 库存 | 8 / 24 | $1.00 |
| 文件沙箱 | T100 解码、T103 数据库迁移 | 2 / 6 | $0.50 |

选择依据是此前接通过的全部十个文本任务，包括失败过的解码题，不根据本轮成绩换题。两批共十题、三十条评测；HTTP 题与文件题需要的工具不同，同一题各组的工具、输出预算、环境初始状态和重试规则相同。每批各有预算账本，合计估算上限 $1.50；达到上限即停止，不自动加预算。

执行、学习和需要 LLM 的评分均使用 `deepseek-flash`；同模型评分存在偏差。文件题使用官方确定性 grader，无评分模型调用。采用 2026-11-17 核实的 [DeepSeek 峰值目录价](https://api-docs.deepseek.com/quick_start/pricing/)：每百万 token 非缓存输入 $0.30、缓存读 $0.006、输出 $1.20。预算按目录价保守预留，不是实际账单保证；未知用量保留预留额。Docker 本地算力与磁盘另列，不折算费用。

## 每题怎样运行

重要适配代码的流程：

```text
读取固定的官方任务
学习输入 = 原公开问题 + 原初始工具环境
真实 Pi 尝试一次；不执行学习评分，不把答案、rubric 或隐藏评分文件给 Agent
等待 V1 后台学习队列及生命周期收尾
保留来源，保存冻结记忆及来源文件哈希
依次运行 A、B、C：
    创建全新会话和服务进程/容器，恢复原初始数据
    A 不加载经验；B 注入该次完整可见轨迹；C 只加载原 V1 检索入口
    按官方 grader 评分已有轨迹/产物，保留执行状态、全部失败和所有费用
    核对记忆与原生来源文件未改变
```

各题有独立项目和记忆库，只使用本题这一次学习来源；不是十题共用一个不断增长的库。每题先学、冻结，再做该题三组。整轮没有正式阶段写入或在线学习，不用 `/evolution off`。

学习失败也保留，不挑成功来源。V1 会跳过已取消等不合格运行，可能没有学习任务或经验；允许冻结这种空结果并如实报告。接口、提供方、预算或提取队列故障会停止该批，不自动重新学习。正式 Agent 超过轮数、输出或时间限制时，仍对已有产物调用原官方 grader，执行失败状态单独保留；基础设施或评分故障不能伪造零分。

B 保留公开用户输入、助手可见文本、原生工具调用与结果，不含私有思考、后台提取对话或评分信息。完整上下文超过配置上限时，在发送前拒绝并留痕，不裁切、不摘要。各组固定 ABC 顺序，只有一次重复，不报告 Pass@3、Pass^3、置信区间或显著性。

## 已完成环境准备后，从 CMD 操作

下面命令从 `C:\Users\11192\Desktop\pi-main` 执行。它们供按阶段操作；对话中会一次只给当前一步。旧 `manual\user-01` 合成学习配置保留，不用于本实验。使用新实验名 `same-task-10-01`；目录已存在则保留，下一批用新名称，不覆盖旧尝试。

### 1. 生成新计划，不运行模型或 Docker

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_same_task.py --output ".artifacts\claw-eval\manual\same-task-10-01" --image-id sha256:4db33f03657bdca817c42d56e284bb8531e5db769fa017113cc9f84fc0c0e470
```

预期：`taskCount: 10`、`learningRuns: 10`、`evaluationRuns: 30`、`estimatedUsdCap: 1.5`、`executionStarted: false`。镜像 ID 来自用户已完成的 inspect，不在准备阶段访问 Docker。

### 2. 检查新协议，不调用 Agent、Docker 或提供方

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 -m unittest discover -s scripts/claw-eval -p test_same_task.py -v
```

这组测试用替身检查学习失败保留、空记忆、原题公开输入边界、超限评分状态及全阶段费用；不冒充真实模型效果。既有七项 Docker/接线测试已由用户在同一镜像完成；此处增加新学习模式的边界检查。

### 3. 只检查新沙箱配置与本机镜像

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py preflight --config ".artifacts\claw-eval\manual\same-task-10-01\sandbox.json" --output ".artifacts\claw-eval\manual\same-task-10-01\sandbox-preflight.json"
```

这里读取 Docker 镜像和引擎信息，不创建 Agent，不调用模型。此前真实 `/models` 检查已确认 Flash 可用。若凭据或服务变化，可用 `run.py preflight` 对新 HTTP 配置重新核实；它只查询模型列表。

### 4. 用户启动八题 HTTP 批次，会产生模型费用

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\run.py evaluate --config ".artifacts\claw-eval\manual\same-task-10-01\http.json" --output ".artifacts\claw-eval\runs\same-task-10-01-http"
```

该批不使用 Docker：真实 Pi 的工具由官方本地 HTTP 模拟服务执行。每次服务进程与数据均重置。先检查该批结果和费用，再启动文件批；如果失败，保留输出和原目录，不直接重跑整条命令。

### 5. 用户启动两题 Docker 文件批次，会产生模型费用

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py smoke --config ".artifacts\claw-eval\manual\same-task-10-01\sandbox.json" --output ".artifacts\claw-eval\runs\same-task-10-01-sandbox"
```

官方六个文本工具在容器内执行；Agent 停止后，隐藏校验脚本才进入另一个评分容器。证据归档到宿主的 `workspace-agent.tar`、`workspace-graded.tar` 和 `env-snapshot.json` 后，删除本次临时快照镜像。证据未完整保存时保留本次快照并说明原因，不清理其他镜像。学习来源与原生会话始终留在宿主，不随容器删除。

### 6. 离线生成十题对照报告，不重跑 Agent 或评分模型

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\report_same_task.py --plan ".artifacts\claw-eval\manual\same-task-10-01\plan.json"
```

输出在计划目录的 `report` 子目录：中文 `REPORT.md`、逐次 `per-task.csv`、详细 `comparison.json`。中途失败也可生成报告：所有三十项计划保留，缺分显示为空，不从分母中删题；均分与通过率待十题全部有分后才给出。报告读取运行时已保存的官方分数，不重新选择评分结果。

官方指标是每次 completion、robustness、safety、合成分数及 0.75 阈值；十题单次均分/通过率、记忆回注、工具/耗时、状态及费用是本项目对照汇总。报告将来源执行、提取/比较、主执行和评分分开列出，B 分摊获取历史的来源成本，C 还包含提取/比较，真实总账不重复计费。

任何中断、基础设施故障或任务失败都留在原目录。`--resume` 只允许同配置继续尚未开始的运行，不重放已有或结果不明的尝试；学习未完成时不自动重学。后续重跑或调优需要新批次并明确关联原因，不能用较高分替换本批结果。

## 2026-11-17：原 V1 迁移题学习输入超限与显式续跑方案

下列事件和续跑方案记录原 V1 基线。用户随后明确要求取消字符上限，当前工作树已进入下一节的独立调优版本；原基线的命令需要原 V1 源码，不能直接在已修改的核心上续跑并沿用基线名称。

本轮文件批已完成 T100 的 A/B/C，均为 Agent 轮数超限，官方已有产物得分均为 0.20。随后 T103 首次运行完成，但 V1 提取输入的 `JSON.stringify(context).length` 为 **97,608**，超过原有 **60,000 UTF-16 码元**上限；这不是 token 数。提取模型未调用，保存的事实和技能均为零。队列任务终态为 `finished`，其中 `extractionStatus=error`；适配器按原规则拒绝冻结并停止。原始证据与费用见该批 `incident-learning-source-limit.json`。

这是 V1 基线的学习容量限制，不能通过调高上限、裁切来源或补做一次学习来消除。本轮将它作为“未学到经验”的结果保留；只有用户显式选择 `--resume --retain-learning-input-limit` 才允许继续剩下三条迁移评测。**这是中途协议补充，必须在报告中标明，不能说成最初预注册规则。** 默认行为仍然停止；接口、提供方、预算、未结束队列或其他提取错误都不通过此选项放行。

这项独立适配修正的流程是：

```text
显式选择保留本地输入超限，并继续原批次
核对：原始错误精确匹配、队列终态、项目/服务/接口作用域、来源摘要、原始提取记录
核对：真实输入超过记录上限、提取模型响应为空、没有保存经验
保存原冻结失败状态；另行归档续跑代码、版本与协议补充
冻结原来的空经验库，保留学习失败原件
跳过已记录的 T100 三组，只执行尚未开始的 T103 A/B/C
```

原 `plan.json`、配置、`preregistered.json`、已完成分数、模型/输入/输出/费用预算和核心代码保持原样。续跑会写入独立 `resume-*.json` 与 `resume-*-adapter.zip`；原 `learning-status.json` 在状态更新前按原字节保存为 `learning-status-before-resume-*.json`，`learning-failure.json` 和原生来源不删除。报告另列学习超限及中途协议补充，并核对续跑代码归档。C 在迁移题没有学习成功；其结果仍进入十题完整对照，不删除这个任务来提高成绩。

先由用户再次执行上面的 `test_same_task.py` 离线检查；新增三项回归后共有 **9 项**，无 Docker、Pi 或模型请求。通过后，在同一 CMD 对原批次执行：

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py smoke --config ".artifacts\claw-eval\manual\same-task-10-01\sandbox.json" --output ".artifacts\claw-eval\runs\same-task-10-01-sandbox" --resume --retain-learning-input-limit
```

这条命令只在用户执行时调用真实 Pi 和 Docker，使用原批剩余预算；不重新学习或重跑 T100。完成后按第 6 步生成报告。后续若优化学习容量，应另开调优版本和实验，不能混入本批 V1 基线。

## 取消提取字符上限的独立调优

用户明确要求取消上限后，仅删除 `fact-extractor.ts` 中的 `maxSourceChars` 和输入长度拒绝分支。完整学习输入进入原模型调用，提取指令、证据核验、作用域、最多一次请求、2048 输出 token、30 秒取消信号和零自动重试保持原样。提供方上下文限制和评测宿主的总费用预算继续生效；提供方拒绝输入时仍保存原始错误，不裁切、不换模型、不自动重试。

```text
原生运行 → 核对来源与摘要 → 构建完整学习上下文
→ 按宿主费用预算预留 → 原模型的一次完整请求
→ 校验候选与来源 → 保存原响应、用量及结果
```

原来的 `same-task-10-01` 成绩、费用、来源、失败和配置保留。新计划使用 `same-task-10-uncapped-01`，十题重新学习并独立进行 A/B/C 各一次，不复用旧经验，不把调优分数补进原基线未完成的格子，也不选择两批中的较高成绩。

新配置记录 `coreVariant`：原基线提交、提取源码/中文说明/回归测试三个文件的原始与当前 SHA-256、Git 补丁 SHA-256。只有这三个明确登记的变更允许运行；其他核心变化或哈希变化仍拒绝。运行前保存 `core-variant.patch`、`core-variant-source.zip` 及版本清单，报告单独标注调优版本。各批预算和任务清单继续沿用此前固定的十题设置。

准备命令只读版本并生成配置，不启动 Docker、服务、Agent 或模型：

```bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_same_task.py --variant no-extraction-character-limit-v1 --output ".artifacts\claw-eval\manual\same-task-10-uncapped-01" --image-id sha256:4db33f03657bdca817c42d56e284bb8531e5db769fa017113cc9f84fc0c0e470
```

若已生成则保留，使用新名字创建另一轮，不覆盖。新计划的 `http.json`、`sandbox.json` 和 `plan.json` 可用于上面的执行及报告入口，但必须使用新计划记录的结果目录；不要再使用原基线的续跑命令。

先由用户在 `packages\coding-agent` 目录运行提取器的定向离线测试：

```bat
node "C:\Users\11192\Desktop\pi-main\node_modules\vitest\dist\cli.js" --run test/suite/evolution-fact-extractor.test.ts
```

新回归用原生会话生成超过十万字符的学习来源，经 faux 提供方确认全文到达模型、只请求一次、证据有效且原始来源未改变。它不访问真实 API，不证明调优效果。适配协议的 `test_same_task.py` 另增源码哈希校验，当前共十项；真实模型与 Docker 测试仍由用户执行。
