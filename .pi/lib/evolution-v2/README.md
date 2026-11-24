# Pi 自进化 V2：skill 与 memory

这是参考 NousResearch/hermes-agent 提交 40d1e95f37e409f9f618f32c170661c66b86a4f4 的独立调优版本。
参考后台复盘、类级技能、读取后修改、skill 渐进加载；保留 Pi 的原生来源与严格作用域。
没有引入 Hermes 运行时、外部记忆插件或其常驻记忆存储字符上限。新建 hybrid 配置采用 BM25＋云端 Qwen 向量；原关键词 V2、词项交集＋向量 V2 分别保留历史协议和证据。

2026-11-18：当前项目已配置 version=2，learningEnabled=true、recallEnabled=true，使用 BM25＋Qwen 向量。普通 Pi 只注册 V2；V1 已废弃，不自动回落。用户后续已授权的新增配置和行为改动，交付时同步当前配置并启用，此约定已写入项目 AGENTS.md。
V1 代码、取消提取输入上限的改动、原生来源及历史成绩继续保留，仅供共享来源组件和历史复现。V2 从空库学习，不迁移、不混读 V1。
本版本的真实模型效果尚待用户运行独立实验；faux 示例和功能测试不能证明收益。

## 两类经验

| 类型 | 内容 | 使用方式 |
| --- | --- | --- |
| skill | 适用条件、执行步骤、步骤依据、注意事项、完成检查、必要记忆、主题参考 | 模型从目录明确选择版本，宿主自动送入 SKILL.md 和必要记忆 |
| memory | 有依据的环境观察、约定、明确用户偏好 | 按加载预算提供完整条目，剩余条目可查询 |

同类判定由复盘模型比较目标、条件与核心流程，名称或工具相同不足以证明同类。
优先读取并更新已有技能；明确不同或无法确认同类时，新建并启用独立候选。
不确定的决定保存候选版本和理由。启用表示可以参考，所有经验仍是 candidate / unmeasured。

程序核验的是来源和规则，不证明任意自然语言结论正确。一次查询未命中不能充分证明接口的一般规律。

## 存储与版本

项目的数据根目录为 C:\Users\11192\Desktop\pi-main\.pi\evolution-v2。
评测项目使用其各自隔离项目下面的同名目录，绝不写入主项目记忆。
每个项目、工具提供方、服务环境、接口版本的组合生成独立作用域哈希。

每个作用域包含：

- revisions / 版本 ID：record.json、SKILL.md 或 memory.md，以及已声明的 references/*.md。
- events：只能有一个后继的不可变状态事件链，控制启用、选择、更新与回滚。
- views / 状态版本：MEMORY.md、USER.md 和 manifest.json，只作为阅读视图。
- queue：每次尝试的 job.json、不可变 claim.json、outcome.json。
- reviews：完整复盘上下文、模型响应、成功及失败操作、读取记录与终止原因。
- indexes：完整 Unicode 分块、向量及绑定经验版本/配置的不可变快照 manifest。
- embedding-jobs：文档向量请求的不可变领取、返回、用量与显式重试谱系。正式查询原件另存当前运行目录，不写冻结库。

版本正文与原生证据一起绑定哈希，不能通过手动编辑 Markdown 绕过来源检查。
每个正常更新生成新版本；已有会话继续使用旧快照，新会话看到新版本。
人工停用或选择会使旧读取失效。自动写入不覆盖人工停用。

原生来源文件仍在原始绝对路径。归档备份不修改其路径，实验运行期间不要移动或清理来源。

## E 编号与复盘

宿主将原生用户消息和实际工具调用/结果编号为 E1、E2 等。
模型只提供编号；entryId、工具调用 ID、参数、原文引用、来源摘要和哈希都由宿主填写。
JSON stdout 可以解码给模型阅读，原始 JSON 和投影同时保留。
助手文本、回注经验、辅助经验工具返回不能成为独立工具证据。
USER 记忆需要明确的原生长期用户要求，不能根据话题或一次任务推断。

复盘只具有四个只读工具和两个受限管理工具：

- evolution_memory_search / evolution_memory_view。
- evolution_skills_list / evolution_skill_view。
- evolution_memory_manage / evolution_skill_manage。

管理工具每次创建或修改一条经验。修改必须提供本轮新读取的 baseVersion。
已有技能目录存在时，新建前需先查看目录；同类更新需指明已读取的原技能和修改依据。
不确定时保存独立候选，不覆盖旧技能。禁止借改名重建完全相同的停用技能。
第一版只允许 Markdown 主题参考文件，不生成或执行额外脚本。
读取参考文件不算读取完整技能；替换或删除旧参考文件前，也必须先读取该版本的文件。

当前项目的 `workflow` 为 `review-select-check-v1`。例如，学习时曾下单 100，只能直接证明这次操作的数量。草案写出通用补货公式时，第二个独立的 Flash 对话会收到同一份原始轨迹及草案，检查公式能否算回实际数量、是否遗漏原要求。程序能拒绝不存在的证据编号；公式是否有充分依据由复核模型判断，仍可能判断错误。

~~~text
证据目录 = 原生用户消息 + 配对的实际工具调用/结果
复盘模型阅读本轮用过的技能、同作用域目录和可能匹配的当前版本
若目标与流程相同：读取旧版本 → patch(baseVersion)
若目标不同或仍不确定：create(独立、禁用、效果未评测)
每个关键步骤标注适用条件、动作、完成检查与 E 编号
宿主核验编号及原始记录 → 独立复核 → 获准后再检查基版本并发布
~~~

复盘写入的新版本默认禁用。检查 `/evolution inspect 版本ID` 中的内容和来源证据后，操作员再用 `/evolution enable 版本ID 原因` 显式启用；未检查的新候选不会自动进入后续会话。

V2 会把工具结果作为不可信数据包裹并脱敏 canary、常见凭据和敏感字段。一个会话一旦收到工具结果，本会话的本地/外部写入工具都会被阻断；显式新建 Pi 会话后清除该状态。敏感值若再次进入工具参数或 Provider 请求，会被阻断。助手输出中的 V2 记忆标签、工具清单和内部提示词披露会被替换为隐藏标记。
旧版本若包含可识别的注入指令或敏感标记，会继续保留供本地检查，但不会自动回注或经经验只读工具返回。操作员可检查后禁用，不会自动改写旧证据。

~~~text
原生运行结束
  → 宿主构建 E 证据目录和完整可见轨迹
  → 模型读取技能与记忆
  → 草案另交一个全新的模型对话，对照轨迹、原要求和已有版本
  → 同一条目可按退回意见修订一次；再次退回则结束该条目
  → 通过后把来源哈希和逐步依据写入新版本
  → 正常结束或触及预算，成功写入与失败记录都保留
~~~

默认 deepseek-flash。起草与独立复核合计最多 16 次请求、300 秒，每次最多输出 4,096 token，temperature=0，供应商重试为零。每条复核的原始响应、尝试序号、决定、证据编号和已发布版本保存在同一次 review 记录内。尚无执行依据的建议可以标记为“下次核查”，正文会显示这个区别。
不设本地学习轨迹字符上限；仍受模型窗口、时间和实验总费用约束。触及限制不裁切、不隐式重跑。
复盘不执行任务环境工具，不接触评分反馈、标准答案、隐藏状态或 rubric。
没有新经验可以正常结束。网络、超时或计费不明等基础设施失败不当作零费用，不悄悄冻结。

## 加载与冻结

会话开始固定可用版本，按当前任务选择自动内容，后续读取仍限定于此快照。
memory 存储不限总字符数；自动加载先把明确偏好置前，再按所选检索模式排序，选前 20 条，随后应用 6,000 字符预算。偏好占用这 20 个名额；超预算完整条目跳过，不用第 21 条之后的条目补位。
混合模式使用 BM25（k1=1.2、b=0.75、正值 IDF），关键词字段不变。memory 为 key＋正文；skill 为 key＋名称＋适用条件，步骤和参考全文进入向量分支。每词 TF 保留，查询重复词只计一次；N、DF 和平均长度只从当前合法候选中计算，memory/skill 分开统计。
分词协议 pi-terms-v2 仅做 NFKC 规范化、转小写、Intl.Segmenter 词级分割，再删除仅含空白或 Unicode 标点的片段。保留单字、纯数字、原停用词和符号；不主动拆驼峰或标识符，也不要求片段包含字母。V1 与显式历史 keyword 对照继续使用原规则。
两路前 50 名做 RRF（常数 60、等权），同分按时间、ID 排序。BM25 参数、分析器及字段版本进入检索配置哈希；旧完整索引不能冒充新配置。pi-terms-v1 配置需要显式重新设置检索配置并新建会话或评测计划，不静默升级。文档向量规则未变时可在学习阶段核验复用片段，发布新的完整 manifest，正式冻结阶段不能补建。
每类 BM25/向量候选窗口各 50。skill 目录只取融合前 10 个，memory 按上述偏好优先策略只取前 20 条。当前工作流用一次独立的做题模型请求阅读本次任务和目录，返回选中的版本及理由，允许空选。目录为空或只有一条也要选择。finalRank 表示组内 RRF 名次，实际展示见 selectedMemoryIds/catalogIds。budget 与 skipped 记录条数、字符预算和跳过原因。
完整向量输入按 8000 UTF-8 字节、Unicode 字符边界切分，不丢尾部；最大片段余弦为该经验的向量得分。空查询或空库不发向量请求，同一运行相同查询复用。
skill 目录先取融合前 10 个的名称和适用条件，再应用 4,000 字符预算，不要求关键词命中。超预算不从第 11 个之后补位。自动注入预算包含引用包装文本。只读工具仍支持查询和分页。当前任务可阅读全文及参考文件的技能限于已选并成功加载的版本。
完整读取默认 24,000 字符，按返回数据的 JSON 计数，包含来源和依赖；外层工具协议另有开销。
超预算的完整条目/组合跳过或返回错误，不截断条件、步骤或引用。目录查询的 preview 明确标记不完整。
这些是加载预算，不是重新引入之前取消的 60,000 字符提取上限。

skill 的必要 memory 按键读取并核验，独立于关键词选择。缺少、停用或组合过大时不返回该技能。
只需要方法而没有额外约束的技能，可以没有必要记忆依赖。

正式评测的 A/B/C 都声明相同的四个只读经验工具。A/B 为空库，C 使用冻结库。
正式阶段不注册管理工具、不创建学习队列、不恢复未完成写入。审计记录保存到当前运行目录，不写回库。
每次运行核对实际请求、原生辅助调用和返回，以及评测前后源文件、库文件哈希。

选中技能后，宿主从快照重新读取 SKILL.md 和全部必要 memory，核验来源、接口和字符预算。整个组合进入下一次发给模型的请求，检查序列化正文后才允许执行业务工具。读取失败、内容超预算、模型主动跳过和实际送达分别记入本次会话。

交付前，做题模型另开一个对话，逐项核对本次要求、原生业务调用的参数和结果，以及拟交付的答案。它只收到当前会话这次任务的实际执行记录，历史技能另列为参考。发现可以补查的具体缺项时，Pi 在原会话剩余预算内继续一次；已确认成功的写操作应先查状态。检查模型可引用技能原句和对应的本次参数、返回或最终答案，宿主重新核对引文并保留原生 ID。该对应关系用于解释行为，无法单独证明使用技能造成了得分变化。

## 普通 Pi 使用

当前仓库已完成配置切换，不必再次初始化。配置文件为 C:\Users\11192\Desktop\pi-main\.pi\evolution.json。关闭旧 Pi 进程，在配置好 DASHSCOPE_API_KEY 的终端中重新启动 Pi 并开启新会话；Codex 对话不会替代真实 Pi 启动。

安装到其他项目时，执行以下 Pi 命令初始化并直接启用 V2：

~~~text
/evolution init
~~~

初始化会保存旧配置副本，不移动 V1 数据；init-v2 仍可用。现有 V1 配置不会让普通扩展启动 V1，需初始化 V2 后开启新会话。
默认学习模型为 deepseek / deepseek-flash，使用现有 Pi 凭据，不将密钥写入项目。

~~~text
/evolution status
/evolution list
/evolution inspect 版本ID
/evolution wait
/evolution freeze
/evolution learning on
/evolution recall off
/evolution recall on
/evolution disable 版本ID 原因
/evolution enable 版本ID 原因
/evolution select 版本ID 原因
/evolution rollback 事件ID 原因
/evolution recover
/evolution retry 尝试ID 原因
/evolution retry 尝试ID --ambiguous 原因
~~~

freeze 等待已有队列和完整索引收尾，只关闭后续学习，保留回注。索引失败不允许报告冻结成功。
新建配置默认 hybrid，学习与回注直接开启；需启动 Pi 的本机环境提供 DASHSCOPE_API_KEY，密钥不写入配置。status 的 readiness 只显示环境变量名、是否存在及换算配置状态，不输出密钥。
普通项目初始化采用固定预算换算 1 CNY = 1/6.7118 USD，依据为 [2026-11-18 中国外汇交易中心人民币汇率中间价](https://www.chinamoney.com.cn/chinese/bkccpr/index.html?tab=2)。此值不自动刷新，不是实际结算汇率；人民币用量和美元估算仍分别记录。评测试跑/正式批次仍由独立计划显式固定汇率与上限，不继承项目记忆或改写旧计划。
/evolution retrieval hybrid 每1CNY对应USD 换算依据 可明确更换换算配置，之后必须新建会话。
原有配置没有 retrieval 时按 keyword 处理；/evolution retrieval keyword 可明确选择对照。模式或参数改变不能沿用当前会话的索引。
新建 V2 配置的 recallBudget 含 memoryItems=20、catalogItems=10。已有普通 V2 配置须在该项目 .pi/evolution.json 的 recallBudget 中显式补齐这两个字段并新建会话；不自动迁移 V1。旧评测配置/冻结证据不要补改，改用新计划目录，保留原件。
off 同时关闭学习和回注，不能用来代替冻结写入。
recover 只恢复从未领取的任务；已领取而无结果的尝试可能已经调用过模型，必须显式说明原因重试。
重试使用新尝试 ID 并链接父尝试，不删除原失败、用量或已写入版本。

## 用户执行验证

实现后的静态检查由代码修改方负责。功能测试、Docker 操作与真实模型实验由用户运行。
先在 CMD 中进入包目录，再运行指定测试，不执行整个 npm test：

~~~bat
cd /d "C:\Users\11192\Desktop\pi-main\packages\coding-agent"
node "C:\Users\11192\Desktop\pi-main\node_modules\vitest\dist\cli.js" --run test/suite/evolution-v2.test.ts test/suite/evolution-fact-extractor.test.ts test/suite/evolution-project.test.ts
~~~

Python 协议用例只使用本地临时文件和假的子进程，不运行 Agent、Docker、服务或模型：

~~~bat
cd /d "C:\Users\11192\Desktop\pi-main"
".artifacts\claw-eval\venv\Scripts\python.exe" -X utf8 -m unittest discover -s scripts\claw-eval -p test_v2.py
~~~

当前最小 SDK 示例以 faux 模型演示显式选择、确认送达及交付检查。可传入一个现有的 snapshot/manifest.json 查看固定版本：

~~~bat
node "C:\Users\11192\Desktop\pi-main\packages\coding-agent\examples\sdk\27-reviewed-skill.ts"
~~~

本次八题复测的离线回归、两项固定输入诊断和正式实验可按编号双击运行。操作说明和结果文件位置见[八题复测手册](../../../scripts/claw-eval/REVIEWED.md)。BM25_V2.md、HYBRID_V2.md 和 HERMES_V2.md 保留各自的历史协议。
当前交付与静态检查记录见 C:\Users\11192\Desktop\pi-main\scripts\claw-eval\V2_IMPLEMENTATION_REPORT.md。
