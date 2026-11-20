# V2 实现交付记录

记录日期：2026-11-17。此文是实现与静态检查记录，不是模型效果报告。

## 版本与边界

- Pi 基线：5d7503d558f4024110d3fbce520e0d091113796e。
- Claw-Eval：5680b8b11ff2ee5dd2b07b89086a29a5c5c984d7。
- Hermes 参考：40d1e95f37e409f9f618f32c170661c66b86a4f4。
- V2 使用独立代码、数据、协议和报告，不迁移 V1 记忆，不混合历史分数。
- 保留此前用户要求的 V1 提取输入字符上限移除；它已列入 V2 完整源码清单。
- 未提交、推送代码，未修改核心任务工具或官方 grader。

## 已实现入口

| 入口 | 作用 |
| --- | --- |
| .pi/lib/evolution-v2 | E 证据、版本库、读取、受限复盘、持久队列与正常 Pi 扩展 |
| packages/coding-agent/examples/sdk/26-self-evolution-v2.ts | 不访问网络模型的最小 SDK 示例 |
| packages/coding-agent/test/suite/evolution-v2.test.ts | 原生 harness＋faux 的机制验证用例 |
| scripts/claw-eval/prepare_v2.py | 生成联系人试跑或既定十题的配置、来源版本和哈希 |
| scripts/claw-eval/run.py、pi-bridge.ts | 真实 Pi 接线、相同 ABC 只读接口、分阶段费用和冻结核验 |
| scripts/claw-eval/report_v2.py | 从保留的原件生成中文报告、逐任务 CSV 和 JSON，不重新评分 |
| scripts/claw-eval/test_v2.py | 协议、预算、超时、源码清单、故障停止及报告用例 |

## 原关键词版本静态检查记录

代码方已执行：

- npm run check：通过；包含类型、依赖、导入与入口检查。
- 评测适配层 TypeScript 独立类型检查：通过。
- V2 引擎与适配层新增 TypeScript 的独立 Biome 检查：通过。
- 修改的 Python 文件 py_compile 语法检查：通过。

npm 仍输出本机已有的 min-release-age / min-release-age-exclude 配置提示。未为消除此提示修改依赖或锁文件。

按用户要求，功能测试、SDK 示例、Docker、实际 Agent 接线和付费模型评测尚未由代码方执行。
测试用例存在和静态检查通过，都不等于功能已经验证或自进化已经产生收益。

## 后续由用户验证

1. 先执行 V2 指定 faux 用例，再执行 V1 回归、Python 协议用例与最小 SDK 示例。
2. 新目录准备联系人试跑：一次学习、ABC 各一次，总估算预算不超过 0.20 美元。
3. 核对实际请求、原生调用、读取版本、冻结哈希、官方得分及全阶段费用。
4. 试跑通过后，在另一新目录从空库学习十题，再执行三十次正式运行。

正式十题仍为 HTTP 上限 1 美元、sandbox 上限 0.50 美元，不自动加预算。
每题独立库，不复用试跑、不跨题合并。基础设施故障或计费不明会停止后续执行；所有已写入内容和失败证据保留。

## 效果报告状态

目前没有 V2 真实模型分数，不能判断收益。
用户运行后，report_v2.py 将生成计划目录下的 report/REPORT.md、per-task.csv 和 comparison.json。
官方得分、通过规则与来源不变；归类理由、可能重复技能、目录展示、完整读取、实际进入请求和分阶段成本是补充指标。
本轮每组一次，不计算 Pass@3、Pass^3，也不据此声称新任务泛化收益。

## 本轮混合检索实现

新增 embedding-types/client/journal、vector-index、hybrid-retrieval，将相同读取实现接入正常 Pi、后台复盘、SDK 与真实 Pi 评测桥接。原关键词排序保留，新增 Qwen 原生接口、完整 Unicode 分块、分类型 RRF、版本/来源复核和冻结完整索引。

新协议为 same-task-1-hermes-v2-hybrid-wiring / same-task-10-hermes-v2-hybrid，coreVariant 为 hermes-skill-memory-v2-hybrid。variant_hybrid.py 独立登记核心新增/修改/未跟踪文件；旧 variant_v2.py 与 V1 规则未放宽。适配层在版本清单及 zip 中逐文件保存哈希。

prepare_hybrid.py 生成新配置；embedding-probe.ts＋probe_hybrid.py 执行单次真实 Qwen 接线。子上限 0.001 USD 导入 HTTP 原预算，总上限仍为联系人 0.20、十题 HTTP 1、sandbox 0.50 USD。向量 CNY 价格、输入 token、USD 换算依据与未知预留独立记账，学习/复盘/索引/查询/正式/评分分别统计。

report_hybrid.py 独立生成缺分保留的中文报告、CSV 与 JSON，保留两路分数、RRF、索引、命中片段、归类理由、重复候选及实际读取版本。它不重新评分；任务工具、官方 grader 和公式未修改。

运行手册为 HYBRID_V2.md。新增 TS 混合用例与 test_hybrid.py 尚未由代码方运行。SDK 使用 faux 和受控原生响应；代码方也未运行示例、Docker 或真实/付费接口。真实接线与效果仍待用户提供输出。

本轮最终静态检查均退出 0：npm run check、适配层 tsc、七个新增/修改 Python 文件的 py_compile，以及根检查未覆盖的 16 个 TypeScript 文件的独立 Biome。无新增编译、lint 警告或 info；npm 已有配置提示仍保留。

完整输出保存在 C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\hybrid-implementation 下的 root-check-final.log、adapter-tsc.log、python-compile.log、standalone-biome.log。补充并发领取和混合检索偏好优先用例后，根检查再次退出 0；这些功能用例仍未运行。前两轮发现的 TypeBox 字面量推断与模板字符串提示已修正。

当前只完成实现与静态交付，功能/真实云端/效果验收尚未完成。下一步先由用户在 CMD 运行 evolution-v2-hybrid.test.ts，再逐步做回归、Python 用例、SDK 和单次实际向量请求。

## 后续 BM25 变更记录

用户要求将 V2 混合检索的词项交集评分改为 BM25。新增 bm25.ts，默认 k1=1.2、b=0.75、正值 IDF；不改 V1 分词/检索代码，不改字段和过滤策略。文档重复词保留 TF，查询重复词去重；统计仅限合法同类型候选。

新参数进入配置/索引身份，排名记录 BM25 词项贡献与 TF/DF/IDF/长度。新增 variant_bm25、prepare_bm25、report_bm25 和离线 TS/Python 用例。旧 variant_hybrid 及 V1/V2 校验器未放宽；报告入口分别限制自身协议。新手册为 BM25_V2.md。

本次静态检查均退出 0：npm run check、适配层 tsc、八个新增/修改 Python 文件的 py_compile，以及五个根检查未覆盖的引擎 TypeScript 文件的独立 Biome。根 Biome 格式化了新增 BM25 测试文件；未增加依赖、改变锁文件或修改 V1 分词代码。npm 仍有此前记录的两个配置提示。

完整输出保存在 C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\bm25-implementation 下的 root-check.log、adapter-tsc.log、python-compile.log、standalone-biome.log。指定功能测试、SDK、真实 Agent/Docker/付费调用仍未由代码方执行；无 BM25 实测分数。普通项目配置未自动切换到 V2。

## 2026-11-18：按用户要求精简分词规则

V2 BM25 改用 pi-terms-v2：只做 NFKC 规范化、转小写、Intl.Segmenter 词级分割，再跳过仅由空白或 Unicode 标点组成的片段。删除词长、纯数字、字母、停用词筛选及额外的驼峰/标识符拆分；查询与经验共用同一计数实现。符号不因缺少字母而被删除。

分词版本进入既有检索哈希，旧配置和冻结 manifest 不会静默升级。文档向量配置、BM25 参数、RRF、加载及实验预算、官方评分不变。历史 V1 与 keyword 对照代码保持原样，旧实验原件保留。新增单字/数字/原停用词/符号、空白标点、查询一致性及旧配置拒绝用例。

本轮静态检查均退出 0：npm run check、适配层 tsc、五个 Python 文件的 py_compile，以及隐藏引擎 bm25.ts 的独立 Biome。最终根检查没有格式修复；npm 两项既有配置提示保留。输出位于 C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\bm25-analyzer-v2-implementation 下的 root-check-final.log、adapter-tsc.log、python-compile.log 和 standalone-biome.log。

功能测试、SDK、Docker、真实 Agent 和付费调用仍按既有分工由用户执行；没有运行新评测或改变历史得分。新增用例尚未运行，不把静态检查当作效果验证。下一步仍是 CMD 单独运行 evolution-v2-bm25.test.ts。

## 2026-11-18：自动展示限制为 skill 10、memory 20

按用户确认的方案，BM25/向量每类各 50 的融合窗口保留。RecallBudget 增加 catalogItems=10、memoryItems=20，memory 明确偏好置前且占名额；先取固定前缀，再应用原字符预算。超字符预算跳过、不截断，不从限额之外补位。未展示的经验仍能通过只读工具发现、按 ID 阅读，技能依赖继续按键解析；主任务模型可全部不采用，没有新增筛选模型调用。

普通项目 schema、实际 Pi bridge、计划、付费前校验、冻结 manifest 和原生预算审计已接入。report_bm25 检查原生/回注预算、实际条数与 UTF-16 字符数，comparison.json 保留 recalls 和 skipped。旧计划、V1、官方 grader 和付费上限均未改写，新计划目录为 top10-20。

新增 harness/faux 用例覆盖真实 Pi 上下文中的 10/20 限制、偏好占位、字符预算与不补位、零条数以及未展示技能和依赖读取；离线 Python 用例覆盖计划和预算拒绝、原生元数据、条数、UTF-16 长度审计。用例尚未由代码方执行。

静态检查均退出 0：npm run check、适配层 tsc、五个 Python 文件 py_compile，以及 types.ts/project.ts/recall.ts/pi-bridge.ts 的独立 Biome。根 Biome 格式化了新增用例；未新增依赖、修改锁文件或放宽历史协议。npm 两项已有配置提示保留。

完整日志位于 C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\bm25-display-limits-implementation 下的 root-check.log、adapter-tsc.log、python-compile.log、standalone-biome.log；changed-files.json 保存本轮最终文件哈希。功能用例、SDK、Docker、真实模型及评分未运行，无新分数或收益结论。

## 2026-11-18：启用 V2，废弃普通 Pi 的 V1 接线

按用户最新授权，根项目 .pi/evolution.json 已切换 version=2，学习与回注均开启，检索采用 BM25 pi-terms-v2＋Qwen，自动目录/记忆限额仍为 10/20。原 V1 配置由初始化器保存到 .pi/evolution-v2/config-backups，V1 经验、原生来源和历史成绩不迁移、不删除。

普通项目扩展只注册 createV2ProjectExtension，不再创建 V1 学习/检索实例；/evolution init 初始化并启用 V2，init-v2 仍可使用。旧 version=1 配置不会触发 V1，管理命令提示初始化 V2。AGENTS.md 记录后续已授权新增配置和改动交付时直接启用的约定。历史 SDK/评测源入口只供显式复现。

普通项目预算换算使用公开查询到的 2026-11-18 中国外汇交易中心中间价 1 USD = 6.7118 CNY 的倒数，配置保留日期及来源，不自动刷新，不声称为结算汇率。现有费用上限不增加；独立评测计划仍显式固定自己的换算配置。BM25 源清单新增登记 AGENTS.md 和根项目配置，旧源码和适配层哈希核验不放宽；既有计划会拒绝修改后的源码，应生成新的 active 目录。

新增/调整 harness＋faux 用例覆盖普通扩展不启动 V1、V2 启用默认值、配置备份和重复初始化；功能用例尚未由代码方运行。root npm check、评测适配层 tsc、修改 Python 的 py_compile、4 个隐藏 TypeScript 文件独立 Biome 均退出 0。root Biome 格式化了修改的测试文件；npm 既有两项配置提示保留。独立 Biome 最初发生临时配置的双根冲突，已改用隔离目录和精确 stdin 文本检查通过，初始失败日志保留。

完整日志和最终文件哈希位于 C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\v2-activation-implementation。当前 Codex 进程未检测到 DASHSCOPE_API_KEY；/evolution status 的 readiness 只显示凭据存在状态，不输出密钥。配置已启用不等于云端接线已经验证：用户需在配置该变量的终端重启 Pi 并开启新会话。没有启动真实 Pi、Docker、功能测试、SDK、付费 API 或评分，没有新效果分数；未提交或推送。

## 2026-11-18：修正历史 V1 回归测试的入口

用户执行 desktop-v2-bm25-contact-20261118-01 的离线机制检查，提供的原文为 5 个文件中 4 通过、1 失败，105 个用例中 98 通过、7 失败；七项都在 evolution-project.test.ts，包括一次等待旧回注的超时。此为用户提供的离线功能结果，没有真实模型分数。

根因是该文件仍初始化 V1 配置，却导入已切到 V2 的普通项目入口。修复仅将历史测试显式绑定 createEvolutionProjectExtension，保留全部测试和断言；普通 Pi 的 V2-only 接线、禁止 V1 回落及所有检索/评分策略不变。修复文件已加入当前 variant_bm25 的精确源码清单，旧验证器未放宽。

用户原始失败日志和修改前测试保存到 .artifacts/claw-eval/v2-legacy-project-wiring-fix。旧计划不改写；新双击目录为 desktop-v2-bm25-contact-20261118-02，仍只准备联系人一题，学习一次、A/B/C 各一次，总估算上限 0.20 美元。修复后的功能检查仍由用户执行，不能把静态通过写成全部 105 个用例已通过。

本轮 npm run check 和 variant_bm25.py 的 py_compile 退出 0，完整日志在上述修复目录；根格式检查未改写文件，既有 npm 配置提示保留。未运行功能测试、SDK、Docker、真实 Agent 或付费请求，未提交或推送。

## 2026-11-18：联系人真实试跑发现只读工具注册缺陷

用户完成 -02 的离线机制 105 项、协议 25 项、模型清单和 Qwen 单次接线后，执行真实联系人题：学习一次、A/B/C 各一次。官方 grader 原始分数 A 0.888、B 0.944、C 0.986，三组均 passed。全阶段 24 次请求，估算 0.008158556728627194 USD，包含来源执行、5 次复盘、建索引、查询、接线、正式运行和评分；无未知用量。它不是实际账单。

报告审计三组均失败：实际模型请求只有 contacts_search/get/send_message，缺少四个经验只读工具。C 收到一个 skill 目录项，未读取全文。冻结记忆/来源哈希、向量索引和原生来源核验通过，但协议不完整，整轮保留为接线失败试跑，不能据此声称收益，也不与修复后结果混算。

根因是 pi-bridge 将任务工具名传入 SDK tools 注册白名单，SDK 因而过滤了扩展注册的读取工具。修复采用共享 bridgeToolNames，把四个读工具加入每个 V2 模式的白名单；assertBridgeToolNames 在真实请求的费用预留之前检查缺失、额外和重复工具。V1 名单、任务工具、作用域、学习策略、官方 grader 和公式均保持原样。

新增 harness/faux 回归显式设置 allowedToolNames，重现“有目录但无读取工具”，覆盖 A/B 空库读工具、C 全文进入下一请求和发送前声明校验。测试加入 BM25 源清单。修复后先由用户执行免费离线检查；代码方不自动重跑付费请求，不准备十题，不增加原试跑总预算。失败试跑费用扣除后，原 0.20 USD 估算预算剩余约 0.1918414432713728 USD。

旧计划、官方分数、费用、原生轨迹、档案和 failed audit 全部保留。诊断和实现静态检查记录存于 .artifacts/claw-eval/v2-reader-registration-fix；本轮尚无修复后的真实模型结果。

修复后静态检查退出 0：npm run check、评测适配层 tsc、两份适配 TypeScript 的独立 Biome 和修改 Python 的 py_compile。新增用例最初将 faux 的 TranscriptContext 当作旧 Context，类型检查指出工具应从消息中的声明恢复；已改用库的 getCurrentTools，初始失败日志保留，未用断言或 any 掩盖错误。功能用例仍未由代码方运行。

免费双击验证目录为 .artifacts/claw-eval/manual/v2-readers-offline-20261118-01；没有新增付费运行入口。原 -02 的报告、逐任务 CSV 和对照 JSON 可查看，审计状态为 false。新增说明页明确接线失败，不改写官方分数或重新评分；后续纠正运行须使用新计划，并累计此前费用。
