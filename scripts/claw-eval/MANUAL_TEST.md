# 用户手动执行：Docker、真实 Pi 接入与重新评测

Docker 操作、环境/接线测试、启动模型评测、查看和复核结果，全部由用户手动执行。Codex 负责修改代码、准备配置及静态检查；未获新的执行指令，不启动容器、Agent 或真实模型。旧结果与来源保留。

下面先走通已经接入的范围，再扩大任务。**当前提供两题沙箱接线试跑和六题 HTTP 小基线；不是完整 300 题入口。** 29 个静态候选还不能当作已接通任务。

| 阶段 | 任务/组/独立重复 | 评测运行条数 | 模型费用估算上限 |
| --- | --- | ---: | ---: |
| 沙箱接线重测 | T100_reverse_decoder、T103_schema_migration；A/B/C 各一次 | 6 | $0.35，含来源和学习；官方程序评分不调用评分模型 |
| HTTP 小基线重测 | 邮件草稿、报销、会议纪要、知识库查询、工单分流、库存；A/B/C 各三次 | 54 | $1.00，含来源、学习/比较、主任务和 Flash 评分 |

两批分别计量、分别保存，不把它们混为同一个三次实验。HTTP 配置仅将库存合成学习字段换成已记录的修正版，其他五题及原预算/评分保留；这是一个新批次，不覆盖原六题成绩。上限为按配置价格预留的估算，不是供应商账单保证；价格基准日期为 2026-11-16。

## 1. 打开 PowerShell，确认路径与版本

先在 Docker Desktop 启动 Linux 引擎。以下变量只影响当前 PowerShell 窗口，不修改系统 PATH。后续步骤在同一窗口依次执行；每个阶段失败时停在该阶段。

```powershell
Set-Location C:\Users\11192\Desktop\pi-main
$ErrorActionPreference = 'Stop'
$env:PYTHONUTF8 = '1'
$repo = (Get-Location).Path
$venvScripts = Join-Path $repo '.artifacts/claw-eval/venv/Scripts'
$py = Join-Path $venvScripts 'python.exe'
$dockerBin = Join-Path $env:LOCALAPPDATA 'Programs/DockerDesktop/resources/bin'
$docker = Join-Path $dockerBin 'docker.exe'
$env:PATH = "$venvScripts;$dockerBin;$env:PATH"

node --version
& $py --version
& $docker version
if ($LASTEXITCODE -ne 0) { throw 'Docker 引擎检查失败，先停在这里。' }
& $docker info --format '{{.OSType}}'

git rev-parse HEAD
git -C .artifacts/claw-eval/upstream rev-parse HEAD
```

预期 Docker OSType 为 `linux`；Pi 提交为 `5d7503d558f4024110d3fbce520e0d091113796e`，Claw-Eval 为 `5680b8b11ff2ee5dd2b07b89086a29a5c5c984d7`。版本不符时先记录实际值，不清理或切换其他会话的工作区。

本机已有 venv 和依赖时直接使用。若需要自己另建干净 Python 环境，可执行下面命令；这不会删除原 venv：

```powershell
python -m venv .artifacts/claw-eval/operator-venv
$venvScripts = Join-Path $repo '.artifacts/claw-eval/operator-venv/Scripts'
$py = Join-Path $venvScripts 'python.exe'
& $py -m pip install -r scripts/claw-eval/requirements-sandbox.txt
if ($LASTEXITCODE -ne 0) { throw 'Python 依赖安装失败。' }
$env:PATH = "$venvScripts;$dockerBin;$env:PATH"
```

若 `node_modules` 不存在，先由你执行 `npm.cmd ci --ignore-scripts`。后续 SDK 构建使用固定模型目录，不在线刷新模型目录。

## 2. 由你检查或构建 Docker 镜像

先使用已存在的基础镜像。Docker Desktop 中保留 `pi-claw-eval:5680b8b`；正式命令会自行创建每条任务的独立容器，无需手动长期运行一个共用容器。

```powershell
& $docker image ls
$imageId = & $docker image inspect pi-claw-eval:5680b8b --format '{{.Id}}'
if ($LASTEXITCODE -ne 0) { throw '基础镜像不存在，按本节下方的构建命令准备。' }
$imageId = $imageId.Trim()
$imageId

# 你亲自验证该镜像能执行 Python；结束后该临时容器自动移除
& $docker run --rm --network none --entrypoint python $imageId --version
if ($LASTEXITCODE -ne 0) { throw '镜像启动验证失败。' }
```

若镜像不存在，或你明确要重新构建，手动执行：

```powershell
& $docker build -f scripts/claw-eval/Dockerfile.agent -t pi-claw-eval:5680b8b .artifacts/claw-eval/upstream
if ($LASTEXITCODE -ne 0) { throw '官方沙箱镜像构建失败，尚未调用模型。' }
$imageId = (& $docker image inspect pi-claw-eval:5680b8b --format '{{.Id}}').Trim()
```

这是独立评测目录中的构建文件，基础镜像与依赖/工具服务安装部分沿用固定官方 Dockerfile。原官方文件改用 USTC HTTP 源；用户构建时连接其 80 端口失败，故本文件只将 APT 下载源改为 HTTPS，并设置三次下载重试和 30 秒连接/传输超时。默认仍用 DaoCloud 基础镜像及 USTC 软件包源，未修改上游源码、任务或评分。

APT 站点基地址可通过 `--build-arg APT_MIRROR=https://deb.debian.org` 显式切换，源地址不带末尾 `/debian`。每次完整重建可能解析出不同依赖和镜像 ID；后续配置必须填你实际得到的 ID，不更改旧实验镜像记录或复用旧记忆来适应新镜像。这项网络适配不等于改变官方依赖集合或降低评分标准。

## 3. 生成你自己的新配置，接入真实 Pi

代码接入方式如下。**被测 Agent 是主机上的真实 Pi SDK 会话；Docker 运行官方工具服务器。** OpenAI 兼容 API 只负责模型请求，不能替代 Pi Agent 的执行循环。

```text
你启动 sandbox_eval.py
    → Python 控制器启动本仓库 pi-bridge.ts
        → createAgentSession(model, customTools) 创建真实 Pi Agent
        → A：record；B：record + 完整可见学习轨迹；C：record + 原基线 recall
        → Pi 原生 toolCall → JSONL → 官方 SandboxToolDispatcher
            → Docker 内工具服务器 → 结果返回 Pi
    → Pi 退出并保存原生记录
    → 独立评分容器注入隐藏校验脚本 → 官方环境快照及 grader
```

对应文件是 `pi-bridge.ts`、`sandbox_eval.py`、`run.py` 和 `protocol.ts`。你运行下面的准备命令，完成模型/工具环境配置，再由你启动评测入口；无需在 Docker Desktop 新建“Agent”或填写模型端点。

```powershell
# 准备本仓库 SDK 的 dist 输出
npm.cmd run build:offline
if ($LASTEXITCODE -ne 0) { throw 'Pi SDK 构建失败。' }

# 每次完整重测都选择新的准备目录，防止覆盖旧尝试
$batch = 'u-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
$planDir = Join-Path $repo ".artifacts/claw-eval/manual/$batch"
& $py -X utf8 scripts/claw-eval/prepare_manual.py --output $planDir --image-id $imageId
if ($LASTEXITCODE -ne 0) { throw '重测配置准备失败，尚未启动测试。' }
$plan = Get-Content -LiteralPath (Join-Path $planDir 'plan.json') -Raw -Encoding utf8 | ConvertFrom-Json
$plan.sandbox
$plan.httpBaseline
```

准备脚本只生成 `sandbox.json`、`http-baseline.json` 和 `plan.json`，不接触 Docker、密钥或模型。两批预算、任务、模型与新结果目录均可先阅读。旧批结果仍在时，沙箱六条和 HTTP 五十四条全部关联预定旧尝试；库存关联已校准批，其他五题关联原基线，不按成绩选择父记录。新批每题仍重新学习并冻结，不加载旧记忆。

保留当前 `deepseek-flash`。Python 和 Pi 都读取现有 DeepSeek 凭据或 `DEEPSEEK_API_KEY`，无需把密钥写入配置或 Docker。不要把认证文件内容贴到聊天中。

先由你执行两项预检：

```powershell
# 核实真实模型 ID；只请求模型列表，不生成模型回答
& $py -X utf8 scripts/claw-eval/run.py preflight --config $plan.sandbox.configuration --output (Join-Path $planDir 'models-preflight.json')
if ($LASTEXITCODE -ne 0) { throw '模型 ID 或认证预检失败。' }

# 核对 Docker SDK、镜像 ID、输入资源与版本；不启动 Agent 或容器
& $py -X utf8 scripts/claw-eval/sandbox_eval.py preflight --config $plan.sandbox.configuration --output (Join-Path $planDir 'sandbox-preflight.json')
if ($LASTEXITCODE -ne 0) { throw '沙箱预检失败。' }
```

然后由你执行接线测试。这些测试中真实 Pi 使用零模型预算，验证工具/来源/预算边界；不会发送生成请求。Docker 集成测试会创建并移除它自己新建的容器和快照。

```powershell
npm.cmd run check
if ($LASTEXITCODE -ne 0) { throw '仓库静态检查失败。' }
node node_modules/typescript/bin/tsc --noEmit -p scripts/claw-eval/tsconfig.json
if ($LASTEXITCODE -ne 0) { throw '适配 TypeScript 检查失败。' }
node --test scripts/claw-eval/protocol.test.ts
if ($LASTEXITCODE -ne 0) { throw '进程协议测试失败。' }
$env:CLAW_EVAL_DOCKER_TESTS = '1'
$env:CLAW_EVAL_TEST_CONFIG = $plan.sandbox.configuration
& $py -X utf8 -m unittest discover -s scripts/claw-eval -p 'test_*.py' -v
if ($LASTEXITCODE -ne 0) { throw '适配器测试失败；先保留输出，不启动付费试跑。' }
```

整个批次运行期间保持代码和配置不变；发生错误后先停在对应阶段，再将简短错误、阶段和结果目录发给 Codex 处理代码。

`CLAW_EVAL_TEST_CONFIG` 让沙箱接线测试读取本次生成的配置和镜像 ID；未指定时使用历史模板。重建镜像后应指定本次配置，避免测试寻找已删除的旧镜像。无模型测试分别检查真实 Pi 会话边界和容器工具执行；完整的模型驱动调用链仍由下一步真实试跑确认。

## 4. 由你启动两题真实模型试跑（会产生费用）

执行前阅读生成的 `sandbox.json`：两题、A/B/C 各一次、整批估算上限 $0.35，包含来源执行与提取/比较。官方两题 grader 不调用评分模型。每个任务/组创建新会话和可变环境，同一批学习来源供 B/C 使用。学习队列收尾后冻结，正式评测不写入记忆。

```powershell
& $py -X utf8 scripts/claw-eval/sandbox_eval.py smoke --config $plan.sandbox.configuration --output $plan.sandbox.runDir
if ($LASTEXITCODE -ne 0) { throw '试跑中止：保留本批目录和费用记录，先查看错误。' }
```

你可在另一个 PowerShell 窗口运行 `docker ps`，或在 Docker Desktop Containers 中观察本次容器。镜像中的基础层共享；新配置会在校验结果和工作目录落盘、容器移除后，删除本次 checkpoint。证据不完整时保留快照并记录原因；旧六个快照不自动清理。

这一步有 Agent 任务失败也要保留，不增加某一组预算或挑选成功结果。它只有一次重复，不能计算 Pass@3 或 Pass^3。

进程退出码为 0 只说明控制器流程结束，结果中仍可能有任务失败或耗尽预算；按下一步查看逐条状态及官方产物评分。

## 5. 由你评分、核对真实工具与记忆（离线，不调用模型）

```powershell
& $py -X utf8 scripts/claw-eval/report_sandbox.py $plan.sandbox.runDir
if ($LASTEXITCODE -ne 0) { throw '产物评分或证据审计失败。' }
Get-Content -LiteralPath (Join-Path $plan.sandbox.runDir 'REPORT.md') -Encoding utf8

$details = Get-Content -LiteralPath (Join-Path $plan.sandbox.runDir 'comparison.json') -Raw -Encoding utf8 | ConvertFrom-Json
$details.rows | Select-Object taskId,group,status,toolDispatches,memoryHits,scopeMatchesLearning,memoryUnchanged,sourcesUnchanged,estimatedUsd | Format-Table -AutoSize
```

评分脚本对所有保留最终产物统一离线调用原版 grader，包括耗尽预算的轨迹；不重跑 Agent，不覆盖原执行失败状态。`official-final-artifact-scores.json` 保存这项补充评分。真正调用模型的记录仍以 `provider-requests.jsonl`、原生会话和账本为准。

逐项复核路径：

| 要核对的问题 | 查看文件 |
| --- | --- |
| 是否运行真实 Pi、用了哪个模型 | 每次的 `pi-result.json` 中 `model`、`sessionFile`；`sessions/*.jsonl` |
| Pi 实际执行哪些工具和参数 | 原生会话的 toolCall/toolResult，以及 `claw-trace.jsonl` 的 tool_dispatch |
| 工具执行是否进入当前容器 | `sandbox-runtime.json` 的 actorUrl/容器 ID，对照 dispatch 的 endpoint_url |
| C 检索哪些观察/知识版本 | `comparison.json` 中 C 行的 memories；原生 evolution-fact-retrieval 条目 |
| 引用是否真正传给模型 | `provider-requests.jsonl` 中对应正文；审计的 inActualRequest |
| 引用是否改变工具参数或产物 | 对照 A/B/C 的实际参数、`workspace-agent.tar`、最终产物；参数相符不能单独证明因果 |
| 隐藏校验是否后注入 | `sandbox-runtime.json` 的缺失检查、停止/注入时序；`sandbox-audit.json` |
| 官方如何评分 | `env-snapshot.json` → 固定任务 grader → 官方维度和合成分数 |
| 是否漏算学习费用 | `cost-ledger.json` 和报告的四阶段成本、B/C 含来源/提取的方案估算 |

零回注也是有效记录，不为提高命中修改作用域。离线演示、正常进程退出或镜像成功启动都不等于自进化有收益。

## 6. 接线核对完成后，由你决定启动六题 HTTP 小基线（会产生费用）

这是六题、A/B/C 各三次，共 54 条，估算上限 $1，使用 Flash 评分。它由官方本地 HTTP 模拟服务提供工具，不使用 Docker 文件沙箱；仍由同一个真实 Pi SDK 主循环执行。与两题沙箱结果分开报告。

每次重复使用独立会话和可变环境，三次共享该任务同一份冻结学习来源；本批不估计学习过程本身的随机性。

```powershell
& $py -X utf8 scripts/claw-eval/run.py evaluate --config $plan.httpBaseline.configuration --output $plan.httpBaseline.runDir
if ($LASTEXITCODE -ne 0) { throw 'HTTP 基线中止；保留全部记录，不自动重跑。' }
& $py -X utf8 scripts/claw-eval/report.py $plan.httpBaseline.runDir
if ($LASTEXITCODE -ne 0) { throw 'HTTP 报告未完成。' }
& $py -X utf8 scripts/claw-eval/audit.py $plan.httpBaseline.runDir
if ($LASTEXITCODE -ne 0) { throw 'HTTP 严格审计未通过，请核对未评分/基础设施失败记录。' }
```

只在每题三次都完成时报告三次指标；Pass@3 是至少一次通过，严格观察 Pass^3 是三次全部通过，上游 `(c/n)^3` 概率估计另列。HTTP 严格审计要求轨迹已评分；出现执行/评分失败时保留这些失败，不删掉后再算成功率。报告也记录 Flash 同模型评分及同接口合成学习的限制。

## 7. 中断或重新执行

- 已经开始的目录不覆盖。完整重测时再次运行 `prepare_manual.py`，选择新准备目录，整批保留；不用删除旧快照或来源来“重置”。
- `--resume` 只继续同一配置下尚未开始的项目；不重放已有、失败或结果不明的请求。学习阶段中断且来源不完整时，不能自动继续冻结，先保留原件排查。
- 示例：`& $py -X utf8 scripts/claw-eval/sandbox_eval.py smoke --resume --config $plan.sandbox.configuration --output $plan.sandbox.runDir`。配置、目录与原批一致才适用。
- 官方任务、评分和核心策略保持原样；后续调优另起代码/配置版本。当前入口尚不覆盖多模态、模拟用户、多服务及全部 300 题，不能直接把清单中的 task_id 填进去就声称完成接入。

如果 PowerShell 窗口关闭，重新执行第 1 步变量设置，然后用实际准备目录重建 `$planDir`、`$plan` 即可；不要因此重跑已完成的付费命令。
