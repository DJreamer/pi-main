# 文本文件沙箱接线试跑

本轮验证此前 HTTP 子集之外的能力，不是扩大后的正式效果实验。固定两题：`T100_reverse_decoder`（编码产物）和 `T103_schema_migration`（SQLite 迁移脚本），A/B/C 各一次，共六次评测、两次独立合成学习。与此前六任务、每组三次的结果分别报告，不合并成功率，不计算本轮 Pass@3 或 Pass^3。

## 固定条件

- Pi 仍为 `5d7503d558f4024110d3fbce520e0d091113796e`，不改核心策略。
- Claw-Eval 的任务、公共文件、隐藏校验脚本、grader 均来自 `5680b8b11ff2ee5dd2b07b89086a29a5c5c984d7`，上游工作区保持干净。
- 真实 Pi 主执行、学习提取/比较均使用 `deepseek-flash`。这两题的官方 grader 读取程序校验结果，不调用评分模型；Flash 评分配置保留，最多允许零次评分 API 请求。无模拟用户、重新观测或外部业务服务。
- 官方 `Dockerfile.agent` 构建 Linux 镜像；本机 Engine `29.9.3`，Docker SDK `7.2.0`。镜像 ID 固定为 `sha256:9b8435eb7d30152d4f43a95c8f1e0242548c4c0f179e3c7160f6fd46ec36e377`。
- 基础镜像实际解析为 `docker.m.daocloud.io/python:3.11-slim@sha256:07d4824036af339fa1b6ef769cc99d9c10a141769538b52b3b597c84f7a7b535`。官方 Dockerfile 的软件依赖使用范围约束，因此仅重新构建同一源码不能保证得到相同环境；本轮按不可变镜像 ID 运行，另存镜像内 `pip freeze`。
- 每次运行独立容器、会话、agentDir 和工作目录；2 GiB 内存、2 CPU，端口仅绑定宿主 `127.0.0.1`，无宿主挂载、Docker socket 或宿主代理/凭据环境变量。
- 三组均为 30 轮、每请求 2048 输出 token、累计 16384 输出 token、输入 UTF-8 150000 字节、600 秒；temperature=0、thinking disabled。超过预设限制保留失败，不裁切 B 的完整可见历史。
- 包含获取来源、学习提取/比较、正式运行和评分的整批目录价估算上限 $0.35；发送请求前预留，未知用量不记为免费。无自动重试或择优重跑。

## 接线与隐藏评分隔离

文件工具必须进入 Linux 容器；本轮绝不使用官方 dispatcher 的宿主本地执行回退。六个工具声明直接取官方 `get_sandbox_tools(enable_browser=False, enable_media=False)`：Bash、Read、Write、Edit、Glob、Grep。工具调用仍由真实 Pi Agent 生成和执行，Python 只转发到官方 sandbox dispatcher/server。

```text
加载官方任务 → 白名单 prompt/工具/预算 → 真实 Pi Agent
    原生工具参数 → 官方 SandboxToolDispatcher → 独立容器
    容器结果 → Pi 继续运行 → 保存原生会话
Pi 进程退出 → 核对隐藏脚本不存在 → 停止执行容器全部进程
    保存 workspace-agent.tar → 提交完整文件系统快照
    从快照启动独立评分容器 → 此时才注入 sandbox_grader_files
    官方 _collect_env_snapshot → 原版 grader.grade(env_snapshot=...)
    原版 compute_task_score / is_pass → 保存分数与全部原件
```

完整文件系统快照保留 `/workspace` 以外的安装状态；仅复制工作目录可能丢失 Agent 安装的依赖。执行容器在隐藏脚本注入前已停止，不把残留后台进程带入评分。仅适用于当前文件产物任务；需要持续后台服务的任务尚不能按这个方式宣称支持。

后续运行的 `sandbox.checkpointRetention` 明确设为 `delete-after-evidence`：先保存官方校验结果与评分后的工作目录，移除本次两个容器，再只删除本次新建的 checkpoint 镜像。失败导致证据不完整时保留快照并记录原因；清理失败作为基础设施错误记录。不会扫描或删除旧批镜像，不使用全局 prune，也不删除基础镜像。需要保留完整容器状态的独立实验可显式选择 `keep`。旧批实际配置、代码归档和六个镜像不修改；原批复现以其归档源码为准。

```text
官方校验结果与工作目录落盘 → 移除本次容器 → 删除本次临时镜像
原生会话、记忆来源、工具记录、产物与 env-snapshot 继续保留
```

删除临时镜像后仍可使用原始 env-snapshot 离线重算官方分数；不能再从该镜像恢复完整容器。未来大文件产物仍会占用磁盘，自动清理镜像并不代表全部实验文件零增长。

相对官方默认流程的差异包括：由真实 Pi 替换默认 AgentLoop、只开放六个文本工具、使用停止后的文件系统快照另启评分容器、显式预算和禁止自动重试。任务提示、输入文件、校验脚本、官方维度/合成分数/阈值不改。浏览器和多模态未开放；Read 若返回图片则明确记录能力不支持，不静默丢弃图片。

## 学习与冻结

学习输入是新建的天文目录 JSON/CSV，任务是用 Python 标准库读取、列出对象和观察工具接口。它与正式编码、迁移任务及其数据不同；不复制正式输入、参考方案、rubric、隐藏脚本或评分命令。这里只验证同镜像、同六工具下的迁移接线，不能据此声称实现严格的官方任务族泛化。

B 使用该来源的全部可见原生用户/助手/工具轨迹；C 使用原基线提取和检索。学习队列完全收尾才冻结。C 不注册学习入口，不用 `/evolution off`；每次前后核对记忆和来源 SHA-256。容器删除后，原生来源、容器输入/产物和来源绝对路径仍保存在宿主实验目录。

作用域沿用原基线项目、服务和工具指纹校验，并在独立 serviceId 中加入不可变镜像 ID。学习和评测使用同一镜像与同一六工具。不会修改旧快照或跳过作用域保护来获得命中。零提取、拒绝候选和零回注照常保留。

## Windows 命令

从仓库根执行；Docker CLI 安装目录加入当前进程 PATH，供它找到凭据辅助程序，不修改系统 PATH。已有本机 venv 使用了现有 Python 依赖；新环境按固定文件安装。

```powershell
$env:PYTHONUTF8 = '1'
$dockerBin = 'C:\Users\11192\AppData\Local\Programs\DockerDesktop\resources\bin'
$env:PATH = $dockerBin + ';' + $env:PATH

# 本机已有；新环境才需要执行
python -m venv .artifacts/claw-eval/venv
& .artifacts/claw-eval/venv/Scripts/python.exe -m pip install -r scripts/claw-eval/requirements-sandbox.txt

# 按固定上游 Dockerfile 构建；原文件默认用 DaoCloud 镜像
& "$dockerBin\docker.exe" build -f .artifacts/claw-eval/upstream/Dockerfile.agent -t pi-claw-eval:5680b8b .artifacts/claw-eval/upstream
& "$dockerBin\docker.exe" image inspect pi-claw-eval:5680b8b --format '{{.Id}}'

# 配置必须指定上面实际得到的不可变镜像 ID。不同 ID 属于不同环境实验，另存新配置和结果。
& .artifacts/claw-eval/venv/Scripts/python.exe scripts/claw-eval/sandbox_eval.py preflight --output .artifacts/claw-eval/my-sandbox-preflight.json

# 所有这些检查不使用付费模型
$env:CLAW_EVAL_DOCKER_TESTS = '1'
& .artifacts/claw-eval/venv/Scripts/python.exe -X utf8 -m unittest discover -s scripts/claw-eval -p test_sandbox.py -v
python -X utf8 -m unittest discover -s scripts/claw-eval -p test_runner.py -v
npm run check

# 真实模型：每次使用新目录，禁止覆盖已有尝试
& .artifacts/claw-eval/venv/Scripts/python.exe -X utf8 scripts/claw-eval/sandbox_eval.py smoke --output .artifacts/claw-eval/runs/my-sandbox-pilot
# --resume 仅继续未开始项；不重放已有失败或结果不明的请求

# 离线官方产物评分和审计；包括耗尽轮数的产物，不重跑 Agent
python -X utf8 scripts/claw-eval/report_sandbox.py .artifacts/claw-eval/runs/my-sandbox-pilot
```

先前 Docker Hub OAuth 连接失败、改用官方默认 DaoCloud 后成功，属于镜像下载基础设施问题，发生在模型试跑前，无模型费用。两次构建未修改上游 Dockerfile。

## 证据

除通用原生会话、真实请求、账本和冻结来源清单，每次还保存：

| 文件 | 内容 |
| --- | --- |
| `sandbox-runtime.json` | 镜像/执行与评分容器 ID、隐藏文件缺失检查、停止及注入时间、产物哈希 |
| `workspace-agent.tar` | Agent 停止后、隐藏脚本注入前的原始工作目录 |
| `workspace-graded.tar` | 官方校验后的工作目录；仅用于宿主评分证据，不进入后续学习 |
| `env-snapshot.json` | 官方收集器返回的原始校验命令结果，原样传给 grader |
| `versions.json`、`adapter-used.zip` | 首次付费请求前归档的实际代码、配置、镜像和运行时版本 |

官方任务维度、复合得分和阈值属于官方指标；回注条目、冻结一致性、容器隔离、全阶段部署成本和人工产物核对属于本项目补充指标。本轮只做能力接线验收；通过后再固定扩大任务清单、三次独立重复和预算，不直接启动全量任务。

## 已完成结果及测量问题

原件位于 `.artifacts/claw-eval/runs/sandbox-pilot-20261116-01/`。T100 的 A/B/C 都耗尽 30 次模型请求，官方最终产物得分分别为 0.200、0.256、0.256，均未通过；T103 得分 1.000、0.976、1.000，均通过。含两次来源与学习提取的估算 $0.094510644，153 次模型请求，评分 API 零次，无未知用量。

C 在 T100 实际回注了 Python 3.11.18 与 Bash 返回字段两条事实，T103 没有回注。已有材料只证明真实引用进入请求；A/B 同样使用 Python，不能证明这些事实改变了关键工具参数或带来收益。

发现并保留两个测量细节：

1. 原通用控制器会在 Agent 耗尽预算时跳过 grader。本轮对所有六条已保留产物统一离线调用官方 grader，不重跑模型，不覆盖原 `results.json` 中三条 `agent_limit_failure` 和空分数，另存 `official-final-artifact-scores.json`。这是补充产物评分，执行完成状态仍单独报告。
2. T103 的 A/B/C 分别有 2/1/2 次 Write 参数因 2048 输出上限而截断，被原生 Pi 明确拒绝执行，随后 Agent 自行修正。五次原生错误全部保留，不伪造对应 HTTP 执行。审计只接受与 `stopReason=length` 及 Pi 原文完全一致的此类拒绝，其他缺失分发仍失败。官方 robustness 依据分发事件，未把这些原生拒绝计成 HTTP 错误；报告另列该限制，不改官方公式。

T100 的控制器预算拦截会产生一条不收费的助手错误消息，官方 `efficiency_turns` 因而显示 31，但实际发送的是 30 次 API 请求；次数以真实请求和账本为准。没有提高预算或择优重跑。结果只能支持接线验收，下一批正式基线仍须固定任务和独立重复方案。
