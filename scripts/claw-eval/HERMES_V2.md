# Hermes 式 V2 的手动评测

本说明面向 Windows CMD。真实测试由用户操作，代码方在对话中逐步指导。
先完成离线测试，再试跑一题；试跑通过以后才准备正式十题，不一开始运行全量任务。

## 协议

Pi 仍为真实 Agent。主任务使用 deepseek-flash，官方 HTTP 任务需要的 LLM grader 也使用 Flash；两个文件任务使用原确定性 grader。
同模型评分存在偏差，报告明确标注。本子集不使用模拟用户、向量模型或重新观测服务。
官方任务、grader、公式不变；额外经验只读工具与新的学习流程是本项目协议差异，不是官方榜单运行。

A/B/C 都获得四个同声明的经验查询工具。A 无历史，B 获得完整公开学习轨迹，C 获得 skill 与 memory 冻结快照。
学习复盘不进入 B 的历史。C 没有管理工具和学习队列。主任务输出、重试及超时规则三组一致。
每题使用独立项目和全新环境；十题不跨题共享或合并技能。

新建计划会绑定全部新增及修改源码的 SHA-256，包括 Git 未跟踪文件。源码改变后需要新计划，不能覆盖旧配置或放宽校验。
V1 原始记录、取消提取输入字符上限的批次、V2 试跑与正式十题分别保留，不挑选有利重跑。

## 第一步：离线测试

先执行 C:\Users\11192\Desktop\pi-main\.pi\lib\evolution-v2\README.md 中的指定测试和 SDK 示例。
它们使用 faux 响应，不访问付费模型；通过只说明功能链路正确，不证明收益。

静态检查命令如下，均不运行模型：

~~~bat
cd /d "C:\Users\11192\Desktop\pi-main"
npm run check
node node_modules\typescript\bin\tsc --noEmit -p scripts\claw-eval\tsconfig.json
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 -m py_compile scripts\claw-eval\run.py scripts\claw-eval\prepare_v2.py scripts\claw-eval\report_v2.py scripts\claw-eval\variant_v2.py scripts\claw-eval\test_v2.py
~~~

## 第二步：准备联系人题

prepare_v2 只读取代码与官方任务、生成配置和哈希，不启动 Docker、服务或 Agent，不读取凭据，不发模型请求。
默认记录的镜像 ID 是之前用户构建的 sha256:4db33f03657bdca817c42d56e284bb8531e5db769fa017113cc9f84fc0c0e470；联系人试跑不使用 Docker。
每次用新目录名，下面只是首次示例：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_v2.py --stage pilot --output ".artifacts\claw-eval\manual\hermes-v2-contact-01"
~~~

预注册为一次学习、三次正式运行，整个试跑估算预算上限 0.20 美元。
后台复盘至多 16 次请求、300 秒，每次至多输出 4,096 token。总费用不足会在发送请求前停止，不自动加钱。

## 第三步：确认模型和启动试跑

preflight 使用现有 DeepSeek 凭据查询真实模型 ID，不打印密钥，不调用聊天模型。

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\run.py preflight --config ".artifacts\claw-eval\manual\hermes-v2-contact-01\http.json" --output ".artifacts\claw-eval\manual\hermes-v2-contact-01\models-preflight.json"
~~~

用户确认配置与预算后执行：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\run.py evaluate --config ".artifacts\claw-eval\manual\hermes-v2-contact-01\http.json" --output ".artifacts\claw-eval\runs\hermes-v2-contact-01-http"
~~~

此步会启动官方本地联系人服务和真实 Pi，并产生模型费用。
原始轨迹、后台复盘、评分、用量与失败保存在新目录。失败时先保留原件并检查，不复制命令覆盖重跑。

## 第四步：只读报告

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\report_v2.py --plan ".artifacts\claw-eval\manual\hermes-v2-contact-01\plan.json"
~~~

生成计划目录下 report / REPORT.md、per-task.csv、comparison.json。不运行 Docker、模型、Agent 或 grader。
报告区分自动 memory 回注、skill 目录展示、全文读取、实际进入后续请求；这些是补充指标。
逐任务官方得分与通过情况仍来自原 grader。单次运行不计算 Pass@3 或 Pass^3。
读取过经验、工具参数与经验相符，都不单独构成因果收益证明。

成本包含来源执行、background_review、主任务、评分，分别记录输入、输出、缓存读写和未知用量。
共享来源的总账只计一次；B 分摊来源执行，C 另加复盘，不能把方案费用相加当作总支出。

## 第五步：试跑通过后准备十题

用新目录重新从空库学习，不复用联系人试跑的经验或结果：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_v2.py --stage ten --output ".artifacts\claw-eval\manual\hermes-v2-ten-01"
~~~

任务为此前固定的 8 个 HTTP 文本任务及 2 个文件任务。每题学习一次，A/B/C 各一次，共 10 次来源执行、30 次正式运行。
HTTP 预算上限 1 美元，sandbox 预算上限 0.50 美元。复盘费用包含在内，不自动提高。

HTTP 批次使用 run.py evaluate；sandbox 批次先由用户启动 Docker、检查镜像，再执行：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py preflight --config ".artifacts\claw-eval\manual\hermes-v2-ten-01\sandbox.json" --output ".artifacts\claw-eval\manual\hermes-v2-ten-01\sandbox-preflight.json"
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py evaluate --config ".artifacts\claw-eval\manual\hermes-v2-ten-01\sandbox.json" --output ".artifacts\claw-eval\runs\hermes-v2-ten-01-sandbox"
~~~

镜像、工具环境和独立 grader 隔离方式沿用既有沙箱适配器。checkpoint 在证据保存后删除，不增加长期保留的逐任务镜像。
正式 HTTP 输出路径应为 .artifacts\claw-eval\runs\hermes-v2-ten-01-http，报告使用新 plan.json。

## 验收与限制

检查所有组的任务工具与四个辅助接口一致；C 只读且源文件、记忆前后哈希不变；评分及费用完整。
查看 reviews 中分类理由、可能重复的技能、读取版本和所有被拒操作。
主任务失败、复盘预算终止、网络故障、评分失败分别记录，不把基础设施故障伪造为零分。
V2 遇到基础设施、评分服务或总费用预留失败时，保存当次记录并停止后续组；用量不明时也停止，不继续评分。
报告另列实际任务工具错误和辅助经验工具错误。任务正常结束但答错，仍保留官方失败成绩。
线上持续学习另做实验；本轮仅判断已见任务复用，不证明独立任务或长期收益。
