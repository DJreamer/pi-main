# 库存学习夹具的字段校准修复

原批 `baseline-20261116-01` 的合成库存记录使用 `stock`、`threshold`、`daily_sales`、`lead_time`。实际官方服务记录使用 `current_stock`、`min_stock_threshold`、`daily_avg_sales`、`lead_time_days`。服务返回自由 JSON，因此列表调用测试通过，并不能证明响应字段校准正确。这是评测夹具构造问题，不是 Pi 策略缺陷。

问题在原批运行期间发现，当时已有部分库存结果；不是盲法修复。所有原 54 次分数、原 9 次库存、原学习和费用都保留。原库存三组各三次本来就全部通过，修复不依据成绩，也不在两批中挑较高分。

`inventory-repair.json` 在新学习请求前固定：

- 四个别名换成官方公开响应字段；增加普通商品共同字段 `unit_price=17`，去除样例的可选 `status`。合成商品 ID、名称、库存数值和业务内容保持独立，不复制正式答案。
- 学习提示、Pi 提交、评分代码、Flash 模型、工具接口、轮数、输出上限、组别、三次重复与轮换顺序全部保持一致。
- 新项目、新学习来源、新冻结记忆；不编辑或迁移原来的观察和知识版本。
- A/B/C 各三次全部重测，即使 A 的输入不依赖学习也重测；新记录为 `attempt=2`，`retryOf` 指向对应原组/重复，`retryReason` 固定说明原因。
- 先核对每个预定父尝试均已指定，缺失关联时在模型调用前失败。没有自动模型重试。
- 新批所有阶段合计估算上限 0.15 美元。原批实际估算 0.174785184 美元，两批最高合计 0.324785184 美元，仍低于前述 1 美元总量。

```text
保留原批 → 记录字段偏差及有效性限制
只修正合成记录字段 → 固定新的 9 次清单及父尝试映射
重新学习并冻结 → 全部三组/三次重测 → 另表报告
```

不把修复结果覆盖进原预注册的六任务汇总。原报告展示全部六项，并补充不含库存的五任务敏感性比较；新库存只作为单独校准验证。两批都使用官方 grader，分数不变；这是输入设计修复，不是策略调优。

```powershell
$env:PYTHONUTF8 = '1'
python scripts/claw-eval/run.py evaluate --config scripts/claw-eval/inventory-repair.json --output .artifacts/claw-eval/runs/inventory-repair-20261116-01
python scripts/claw-eval/report.py .artifacts/claw-eval/runs/inventory-repair-20261116-01 --previous .artifacts/claw-eval/runs/baseline-20261116-01 --previous .artifacts/claw-eval/runs/pilot-20261116-01 --previous .artifacts/claw-eval/runs/pilot-20261116-02
python scripts/claw-eval/audit.py .artifacts/claw-eval/runs/inventory-repair-20261116-01
```

配置中的父路径是本机保留证据的绝对路径；移机复现时应建立新批次并明确记录来源映射，不能重写旧来源来绕过作用域检查。
