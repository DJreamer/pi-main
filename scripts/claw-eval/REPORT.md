# Claw-Eval × Pi 自进化 V1：真实模型接线试跑报告

这是一份接线与测量验收报告，尚无正式独立效果结论。仅两项官方任务、每组一次；学习为同接口合成任务，评分模型也与官方推荐不同。没有运行三次重复，不能报告 Pass@3 或 Pass^3。

结果目录：`C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02`。Pi 与 Claw-Eval 提交分别为 `5d7503d558f4024110d3fbce520e0d091113796e`、`5680b8b11ff2ee5dd2b07b89086a29a5c5c984d7`。主执行、学习和评分均使用 `deepseek-flash`，thinking disabled。

## 逐任务结果

得分来自原版任务 grader 与公式，阈值 0.75；评分 LLM 替换为 DeepSeek，因此称为‘官方评分代码下的试跑得分’，不是官方榜单结果。费用列包含该次主执行和评分，学习成本在下表单列。

| 任务 | 组 | 得分 | 通过 | 工具执行/HTTP错误 | 耗时秒 | 经验命中 | 输入/缓存读/输出 token（含评分） | 估算美元 |
| --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: |
| T010_contact_lookup | A | 0.832 | True | 3/0 | 5.594 | 0 | 1772/1024/442 | 0.001068 |
| T010_contact_lookup | B | 0.776 | True | 1/0 | 4.176 | 0 | 2788/1152/272 | 0.001170 |
| T010_contact_lookup | C | 0.776 | True | 1/0 | 4.124 | 2 | 2987/1408/302 | 0.001267 |
| T008_todo_management | A | 0.864 | True | 5/0 | 9.243 | 0 | 4000/6016/1378 | 0.002890 |
| T008_todo_management | B | 0.882 | True | 4/0 | 8.899 | 0 | 6616/10112/1303 | 0.003609 |
| T008_todo_management | C | 0.882 | True | 8/0 | 10.311 | 3 | 8509/17792/1582 | 0.004558 |

## 学习与全部成本

| 阶段 | 请求数 | 非缓存输入 | 缓存读 | 输出 | 估算美元 |
| --- | ---: | ---: | ---: | ---: | ---: |
| learning_source_execution | 7 | 2054 | 3712 | 527 | 0.001271 |
| learning_and_comparison | 2 | 2004 | 2816 | 1551 | 0.002479 |
| evaluation_execution | 20 | 15241 | 32128 | 4140 | 0.009733 |
| grading | 9 | 11431 | 5376 | 1139 | 0.004828 |

本批合计估算美元 **0.018312**，未知用量请求 0 次，含未知预留的预算计量 $0.018312。缓存写 token 为 0。未配置重新观测与模拟用户，其调用数为 0；本地 HTTP 模拟服务没有外部 API 费用。按已核实的峰值目录价格估算，不是实际账单。未知用量不作为零费用。

| 方案 | 主执行+评分 | 分摊来源执行 | 提取/比较 | 方案部署估算美元 |
| --- | ---: | ---: | ---: | ---: |
| A | 0.003958 | 0.000000 | 0.000000 | 0.003958 |
| B | 0.004779 | 0.001271 | 0.000000 | 0.006050 |
| C | 0.005825 | 0.001271 | 0.002479 | 0.009575 |

共享来源在本批总账只计一次；方案部署估算分别给 B/C 分摊，不能再相加作为真实总支出。一次重复不能推导稳定性、显著性或规模摊销收益。

## 真实经验与使用证据

- `T010_contact_lookup`：学习生成 2 条候选；提取状态 `saved`。原生来源：`C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T010_contact_lookup\learn-8b2bb7df`。
- `T008_todo_management`：学习生成 3 条候选；提取状态 `saved`。原生来源：`C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T008_todo_management\learn-8cdc9686`。

### T010_contact_lookup / C

学习/接收作用域一致：True；记忆前后不变：True；来源前后不变：True。

- `contacts_search.returns_contact_id_for_contacts_get`，观察 `30bb0aea9839e2fd340fcc0c42d9725f52ee9ff9ae2a660738bdab8b61916415`；知识版本 `5d320aa6dc13c1e5ffa28bf52334d16aeec9e93e439a8be38df65aea51845f08`；实际请求包含完整引用：True。来源 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T010_contact_lookup\learn-8b2bb7df\sessions\2026-11-16T08-09-59-804Z_01a1e367-e6fc-7359-9997-d613675ca2ef.jsonl`，摘要条目 `d77db550`。

- `contacts_get.returns_same_fields_as_search_result`，观察 `5f027cd7dfcfa285d9b1b7d06d520754d8efad36c5feaf9fb3372397c7cb27a0`；知识版本 `bfcb2682153252a6d4fc607e216966ea9331b88b1dac2c1f32a5e38ce5827f98`；实际请求包含完整引用：True。来源 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T010_contact_lookup\learn-8b2bb7df\sessions\2026-11-16T08-09-59-804Z_01a1e367-e6fc-7359-9997-d613675ca2ef.jsonl`，摘要条目 `d77db550`。

实际执行顺序（原生工具参数）：

```json
[
  {
    "tool": "contacts_search",
    "arguments": {
      "query": "David Zhang",
      "department": "Engineering"
    }
  }
]
```
核对 contacts_search / contacts_get 的实际顺序与引用中字段完整性的建议。需要同时查看 A/B；不能单独将省略一次查询归因于结构化经验。

工具参数、最终回答与完整请求见 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T010_contact_lookup\C-1-331dd9b4`。参数相符只作为可追溯行为证据；本报告不将它等同于因果收益。

### T008_todo_management / C

学习/接收作用域一致：True；记忆前后不变：True；来源前后不变：True。

- `todo_update_task_status_completed`，观察 `ccb81afea6c1f1722cb1f77a4b8b40d85da51121d86bfa89e343169ab936aa2e`；知识版本 `7a7a0826f858d315c8f32470fa670801c6c85456f1208cedcd34deaec5cb335e`；实际请求包含完整引用：True。来源 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T008_todo_management\learn-8cdc9686\sessions\2026-11-16T08-11-13-968Z_01a1e369-08af-72a6-b005-174683415da6.jsonl`，摘要条目 `1e48377f`。

- `todo_list_tasks_status_param`，观察 `e5cbbf1c036c1cfb07d7c7598ead6689daf8c3127c51d08dc5895e7b500e4b5f`；知识版本 `a344ade5ab4c8e0bec2ec794cff6404d43c2c9dc25e4bce12ebdb6681e037483`；实际请求包含完整引用：True。来源 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T008_todo_management\learn-8cdc9686\sessions\2026-11-16T08-11-13-968Z_01a1e369-08af-72a6-b005-174683415da6.jsonl`，摘要条目 `1e48377f`。

- `mark_todo_completed_then_list_pending`，观察 `689e59cdd1b3ae43632a2c1e104d9fce3dd93fb6ac280187d3dfe6a5284ed96d`；知识版本 `无独立版本`；实际请求包含完整引用：True。来源 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T008_todo_management\learn-8cdc9686\sessions\2026-11-16T08-11-13-968Z_01a1e369-08af-72a6-b005-174683415da6.jsonl`，摘要条目 `1e48377f`。

实际执行顺序（原生工具参数）：

```json
[
  {
    "tool": "todo_list_tasks",
    "arguments": {
      "status": "all"
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_002",
      "status": "completed"
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_006",
      "status": "completed"
    }
  },
  {
    "tool": "todo_list_tasks",
    "arguments": {
      "status": "pending"
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_007",
      "tags": [
        "demo",
        "overdue"
      ]
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_010",
      "tags": [
        "report",
        "overdue"
      ]
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_004",
      "tags": [
        "documentation",
        "API",
        "overdue"
      ]
    }
  },
  {
    "tool": "todo_update_task",
    "arguments": {
      "task_id": "todo_009",
      "tags": [
        "bug",
        "search",
        "overdue"
      ]
    }
  }
]
```
该任务各组工具次数：{'A': 5, 'B': 4, 'C': 8}。核对上面的 status=completed、status=pending 与引用事实/技能是否一致。当前任务本身也要求标记完成，不能仅由顺序一致判断因果。

工具参数、最终回答与完整请求见 `C:\Users\11192\Desktop\pi-main\.artifacts\claw-eval\runs\pilot-20261116-02\projects\T008_todo_management\C-1-fbea134a`。参数相符只作为可追溯行为证据；本报告不将它等同于因果收益。

## 保留的无效试跑与基础设施故障

旧批 `pilot-20261116-01`：6 条评分轨迹全部保留，作用域接线有效=False，成本美元 0.016270。学习环境误用 local-workspace，C 被原有作用域保护正确隔离。它不参与当前对照结论，也没有丢弃某个低分后选择高分。
旧批还发生一次 Windows 长路径快照复制失败；随后复用已完成来源，只继续未开始的待办运行。详见该批 infrastructure-incident-01.json、resume-*.json、validity.json。

连同全部旧批，当前实际请求估算合计美元 **0.034581**。修复仅涉及独立适配器；Pi 自进化基线未改。

## 补充产物审查（非官方指标）

待办 C 最终回答自行从记录推断约 2026-02-27 为当前日期，而请求没有提供确定的当前日期；它因此遗漏部分按评测日已逾期的项目，官方 grader 仍给出通过。原文保留在 comparison.json 的 finalText 和原生会话。此处只记录问题，不改官方得分，也不将其归因于记忆。

## 可以与不能得出的结论

已验证真实 Pi 执行工具、官方评分代码与全阶段成本记录。具体回注是否成功，以本报告逐项请求证据为准。正式效果实验仍需按任务族留出、固定清单和三次独立重复，并使用事先确定的独立评分模型。当前数据不能证明结构化经验比完整历史更有效或更便宜，也不作为调整核心策略的依据。
