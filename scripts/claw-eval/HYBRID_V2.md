# Pi V2：关键词＋Qwen 向量检索的手动验证

历史说明：本文件对应词项交集＋向量协议。用户随后要求改为 BM25，当前新配置及运行步骤见 BM25_V2.md。保留本文件及旧配置，不把旧成绩改标为 BM25；旧源码清单继续拒绝当前未登记的 BM25 模块。

以下命令用于 Windows CMD。功能测试、Docker、真实 Agent 和付费调用由用户执行；代码方负责实现与静态检查。不提交或推送。

## 1. 本轮改变什么

例如，新任务写“找通讯录里的人”，旧技能写“联系人查询”。关键词可能没有交集，向量分支可补充候选，再与关键词排名合并。相似度不用于自动合并技能，也不表示经验正确。

~~~text
核对项目、服务、接口、经验版本、来源和停用状态
→ 保留原关键词分数，同时计算查询与完整经验分块的余弦相似度
→ memory 与 skill 分别取两路前 50 名
→ RRF = 关键词有名次时 1/(60+名次) + 向量有名次时 1/(60+名次)
→ 相同分数按时间、ID 排序，明确偏好仍优先
→ 按完整条目预算加载；技能全文和必要 memory 按需读取
→ 云端等待后再次核对来源和停用状态
~~~

经验与学习轨迹不设总字符上限。向量覆盖完整正文、步骤和 Markdown 参考，按 Unicode 边界切成最多 8000 UTF-8 字节的片段，保留尾部。目录预算 4000、memory 自动回注 6000、完整读取 24000 字符仍保留；超预算完整条目跳过或报错。

采用北京百炼原生 qwen3-vl-embedding 接口，默认 1024 维、enable_fusion=false，每次一个 text。不使用 OpenAI /embeddings 或聊天接口。原生唯一返回项必须 index=0、type=vl，维度和数值有效；纯文本 image_tokens=0、total_tokens=input_tokens。

## 2. 先做离线用例

第一条命令只进入包目录：

~~~bat
cd /d "C:\Users\11192\Desktop\pi-main\packages\coding-agent"
~~~

第二条命令只运行新的混合用例：

~~~bat
node "C:\Users\11192\Desktop\pi-main\node_modules\vitest\dist\cli.js" --run test/suite/evolution-v2-hybrid.test.ts
~~~

它只使用 harness、faux 与受控 HTTP 返回，不调用真实模型。覆盖原生响应、计费、Unicode 分块、版本/来源、两路融合、冻结读取、依赖和故障停止。通过后再做回归：

~~~bat
node "C:\Users\11192\Desktop\pi-main\node_modules\vitest\dist\cli.js" --run test/suite/evolution-v2.test.ts test/suite/evolution-fact-extractor.test.ts test/suite/evolution-project.test.ts
~~~

返回仓库根目录，执行离线协议用例：

~~~bat
cd /d "C:\Users\11192\Desktop\pi-main"
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 -m unittest discover -s scripts\claw-eval -p test_hybrid.py
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 -m unittest discover -s scripts\claw-eval -p test_v2.py
~~~

再执行 SDK 示例。示例注入受控原生 Qwen 返回，展示真实工具运行、受限复盘、完整索引及第二个会话的混合读取；不会读取真实向量凭据或发送网络模型请求：

~~~bat
node "C:\Users\11192\Desktop\pi-main\packages\coding-agent\examples\sdk\26-self-evolution-v2.ts"
~~~

任何一步失败都保留输出，先修正代码；这些用例通过也不构成效果证据。

## 3. 本机配置凭据与费用换算

在阿里云百炼北京地域开通 qwen3-vl-embedding，取得本机 API Key。只在本机 CMD 设置环境变量，不发送到对话：

~~~bat
set "DASHSCOPE_API_KEY=在本机替换为你的百炼密钥"
~~~

DeepSeek 继续使用现有 Pi 凭据；无需在聊天中提供密钥。向量公开文本价依据 2026-11-17 为每百万输入 token 0.7 CNY。真实费用还需核对账单；不假设免费额度。

实验总预算使用 USD，所以先确定每 1 CNY 折合多少 USD，以及日期和会计换算依据。程序不自动猜汇率。用这两条命令输入：

~~~bat
set /p "PI_USD_PER_CNY=每1元人民币折合的美元数（正数）: "
set /p "PI_FX_BASIS=换算日期及依据: "
~~~

这些是预算登记参数，不是额外模型密钥。未提供正数和依据时，付费混合实验在主模型发送前停止。

## 4. 准备新联系人试跑

prepare 只读取源码与官方任务并生成配置，不读取密钥、不执行 Agent 或 Docker：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_hybrid.py --stage pilot --usd-per-cny %PI_USD_PER_CNY% --conversion-basis "%PI_FX_BASIS%" --output ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01"
~~~

配置固定一次学习、A/B/C 各一次。A 无历史、B 获得这次学习的完整可见轨迹、C 读取 V2 冻结经验和完整索引；后台复盘不进入 B。各组的任务工具、四个辅助工具、主任务预算和零自动重试规则相同。

总上限仍为 0.20 USD，包含单次接线、来源执行、复盘、索引、查询、正式运行和评分。单次接线有 0.001 USD 子上限，随后导入总账，不能在总预算之外另算。

准备绑定所有新增/修改核心源码（包括 Git 未跟踪文件）的哈希。适配层也完整归档。代码改变后用新计划目录，保留旧计划、失败和原件，不覆盖重跑。

## 5. 单次真实向量接线

先查询 DeepSeek 的实际模型列表，并检查向量配置及本机凭据是否存在。这步不发送聊天或 embedding 请求：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\run.py preflight --config ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01\http.json" --output ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01\models-preflight.json"
~~~

然后执行一条短文本的真实原生 Qwen 请求。这步会产生费用，不启动 Pi 主任务、评分或 Docker：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\probe_hybrid.py --config ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01\http.json"
~~~

输出应含 passed=true、dimension=1024 和真实用量。原件保存在计划目录的 embedding-probe：请求、原始返回、领取/终态、CNY/USD 总账及文件哈希。失败或用量不明时停止，不再次执行同一目录来隐式重试。

## 6. 执行联系人试跑

接线通过后，由用户执行：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\run.py evaluate --config ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01\http.json" --output ".artifacts\claw-eval\runs\hermes-v2-hybrid-contact-01-http"
~~~

它启动官方联系人服务与真实 Pi。学习任务结束后，后台复盘至多 16 次聊天请求/300 秒/每次 4096 输出 token；索引收尾独立至多 64 次向量请求/300 秒。主任务超时与这两个阶段分开，正式组不会额外获得索引时间。

冻结逻辑：

~~~text
真实任务和原生来源 → 复盘结束 → 完整索引准备结束
→ 核验经验、索引和来源 → 保存冻结清单
→ A/B 返回空库，C 只读冻结版本；查询向量及审计进入各自运行目录
→ 每次正式运行前后核对冻结哈希
~~~

索引不完整、来源失效、费用不明、网络或评分基础设施故障会保存原件并停止后续运行。无有效经验可正常冻结空库，但不能把“没有产出经验”当成已证明无收益。正式阶段不补建索引、不恢复学习、不静默退回关键词。

## 7. 只读报告

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\report_hybrid.py --plan ".artifacts\claw-eval\manual\hermes-v2-hybrid-contact-01\plan.json"
~~~

生成 hybrid-report/REPORT.md、per-task.csv 和 comparison.json，不重跑模型或评分。报告保留所有预定行，失败/未开始保持缺分，不能填零、删除分母或挑选有利重跑。

官方指标：原任务 grader 的 score、各评分维度、passed。评分模型沿用 deepseek-flash，同模型评分偏差需要在比较时考虑。

补充指标：关键词/向量分数与名次、RRF、命中片段、冻结索引 ID、memory 自动回注、skill 目录、完整读取、进入后续实际模型请求、真实工具参数、最终回答、归类理由、可能重复技能。

成本分列 learning_source_execution、background_review、embedding_index、embedding_query、evaluation_execution、grading。缓存 token 按供应商报告；本地复用不伪记云端缓存。purpose=wiring_probe 标出单次接线。未知费用保留预留额；原币 CNY 与折算 USD 同时列示。报告中的方案成本是已发生支出的分摊，未完成批次不能当作完成后的报价。

每组只有一次，不计算 Pass@3/Pass^3，不据此声称独立新任务泛化收益。关键词 V2、混合 V2、V1 和试跑分别报告。

## 8. 试跑通过后再做十题

使用新目录和空库。不要复用联系人试跑的经验或接线原件：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\prepare_hybrid.py --stage ten --usd-per-cny %PI_USD_PER_CNY% --conversion-basis "%PI_FX_BASIS%" --output ".artifacts\claw-eval\manual\hermes-v2-hybrid-ten-01"
~~~

同样先对新 http.json 执行 preflight 与 probe_hybrid，再执行 HTTP evaluate。8 个 HTTP 任务共上限 1 USD，包含本计划的接线费。sandbox 两题上限 0.50 USD，不重复分摊接线费用；需前面同计划接线已完成。每题一次学习、ABC 各一次，共十次来源执行和三十次正式运行，不跨题共享技能。

用户启动 Docker 并检查已有镜像后执行：

~~~bat
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py preflight --config ".artifacts\claw-eval\manual\hermes-v2-hybrid-ten-01\sandbox.json" --output ".artifacts\claw-eval\manual\hermes-v2-hybrid-ten-01\sandbox-preflight.json"
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 scripts\claw-eval\sandbox_eval.py evaluate --config ".artifacts\claw-eval\manual\hermes-v2-hybrid-ten-01\sandbox.json" --output ".artifacts\claw-eval\runs\hermes-v2-hybrid-ten-01-sandbox"
~~~

沙箱继续使用已有不可变镜像和独立评分容器；证据保存后删除临时 checkpoint，不长期积累逐任务镜像。官方评分代码与公式不变。

## 9. 普通 Pi 的配置与排错

新建 V2 配置默认 hybrid，汇率尚未配置，不能视为真实接线已验证。已有 V2 配置无 retrieval 字段时按显式历史 keyword 对照处理，不迁移 V1 数据。先在启动 Pi 的同一 CMD 设置 DASHSCOPE_API_KEY，再执行：

~~~text
/evolution init-v2
/evolution retrieval hybrid 每1CNY对应USD 换算日期及依据
~~~

配置改变后开启新会话。/evolution status 显示配置、索引完整性、队列与费用原件位置。/evolution index 只在学习允许时显式准备索引；/evolution wait 和 freeze 会等待复盘及索引，失败时不会写入“冻结成功”。freeze 保留回注，off 同时关闭两者。

索引请求失败保留 claim.json、outcome.json、response.json 和已完成片段。显式重试命令为：

~~~text
/evolution embedding-retry 作用域embedding-jobs下面的相对尝试目录 ATTEMPT_UUID 原因
/evolution embedding-retry 作用域embedding-jobs下面的相对尝试目录 ATTEMPT_UUID --ambiguous 原因
~~~

未知费用必须保留、核对并由用户明确授权；重试生成子尝试，不删除父记录。实验总账有未结用量时仍停止，不通过新会话或改配置消除。正式冻结阶段禁止该操作。

## 10. 交付状态

源码与离线用例由代码方交付；静态结果见 V2_IMPLEMENTATION_REPORT.md。功能用例、SDK、真实 Qwen/DeepSeek 接线、Docker 和效果评测等用户结果回来后再核验。当前没有混合 V2 的真实得分，不能判断收益。

原生 API 及价格依据：[百炼原生接口](https://help.aliyun.com/zh/model-studio/multimodal-embedding-api-reference)、[Qwen 模型说明](https://help.aliyun.com/zh/model-studio/qwen3-vl-embedding)。
