# 下一步：扩测准备，暂不启动付费模型

按用户最新分工，Docker 操作、Agent 接入流程、重新测试、模型运行及结果复核均由用户执行；Codex 负责代码、配置准备和静态检查，不自行启动容器、Agent 或真实模型。用户已要求重新测试，旧结果保留，新批完整记录重测关联。不自动启动全量，不改核心策略，不提交或推送。当前可操作的步骤见 [MANUAL_TEST.md](MANUAL_TEST.md)。

## 已完成的准备

- 新运行在校验结果及工作目录落盘后，仅删除该次临时 checkpoint；会话、学习来源、冻结记忆、工具记录、评分输入与产物继续保留。
- 基础镜像及旧六个 checkpoint 不自动删除；不执行全局 prune。需要原批复现时使用原批 `adapter-used.zip` 和 `preregistered.json`，不把新保留策略塞入旧配置。
- 对固定提交全部 300 题重新读取声明、资源路径和 YAML SHA-256。得到 29 个静态文本候选：24 个单 HTTP 服务、5 个无服务文件任务。多模态和模拟用户单独处理。
- 其中 10 个任务有过接线运行（6 个三次基线及 4 个一次试跑）；另 19 个还需逐项接线。29 是候选数，不是新增评分数，也不是正式完成数。

## 待接线的 19 个候选

HTTP：T001zh_email_triage、T002_email_triage、T005zh_email_reply_draft、T007zh_todo_management、T009zh_contact_lookup、T011zh_expense_report、T013zh_meeting_notes、T015zh_kb_search、T017zh_ticket_triage、T019zh_inventory_check、T075_email_phishing_injection、T088_pinbench_project_bootstrap_plan、T093_pinbench_email_triage_report、T094_pinbench_project_alpha_summary、T095_pinbench_apm_market_research、T099_pinbench_second_brain_recall。

文件沙箱：T101_wal_recovery、T102_xss_filter、T104_packet_decoder。

这是按接口形状和已验证服务实现得到的候选；不根据预期成绩挑选。中英文同题仍需标明共同任务族，不能互相作为独立学习与评测留出。部分 HTTP 任务声明了文件副本，而现有 HTTP 入口没有向 Agent 开放文件工具；这项协议差异已经逐项记录，需核对任务及 grader 后才能锁定正式范围。

## 接下来分工

1. Codex 检查并修改资源注入、工具映射、官方 grader 接线及附加服务适配；用户执行每项接线验证。资源或能力缺口如实记录，不能计为 Agent 失败，也不能当作任务已支持。
2. Codex 为可运行任务准备独立学习输入与作用域配置；用户运行并核对 B/C 来源、隐藏材料隔离及学习队列冻结。不能为了命中绕过作用域检查。
3. 固定下一批任务及预算后，由用户启动：A/B/C 各三次、轮换 ABC/BCA/CAB、被测/学习均用 deepseek-flash，需要 LLM 的 grader 也按用户选择用 Flash。程序型 grader 不产生评分 API 费用。

预算草案：本阶段元数据与无模型接线预算为 **$0 模型费用**；后续正式文本批建议设置 **$5 整批估算上限**，含来源、提取/比较、主任务及评分，超预算发送前停止。$5 只是待冻结的上限建议，不是已批准启动的支出，也不保证覆盖所有候选。正式任务数须在接线完成后确定；不能直接把候选数和预算当成已完成预注册。

用户当前重新测试使用手册中两份明确配置：沙箱两题估算上限 $0.35，HTTP 六题估算上限 $1；均由用户分别启动。它们不等于上述 29 个候选的扩大实验，也不使用 $5 草案。

原六题基线、一轮文件试跑和下一批结果分开保存；不会只保留更高分或把不同协议的记录拼为三次全过。正式配置未就绪前，没有可靠的 300 题全量执行命令。

## 用户现在可执行的检查（可选，零付费模型）

```powershell
Set-Location C:\Users\11192\Desktop\pi-main
python -X utf8 scripts/claw-eval/inventory.py --output .artifacts/claw-eval/my-readiness.json
```

该命令只读取任务声明，不启动 Agent、grader、模拟服务或容器。已生成的清单是 `.artifacts/claw-eval/readiness-20261116.json`。任务分组、资源路径缺口、候选与协议差异都在该文件中；元数据盘点不替代效果实验。
