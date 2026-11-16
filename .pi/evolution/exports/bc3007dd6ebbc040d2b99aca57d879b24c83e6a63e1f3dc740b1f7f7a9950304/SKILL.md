---
name: learned-bc3007dd6ebb
description: "create export using current batch size"
---

# Export workflow

历史候选技能，效果未评测；仅在适用条件相同且当前事实依赖有效时参考。

1. 读取当前批量限制，并从当前事实取得参数。
2. 调用 start_export，检查返回 status=created。

完成检查：
- 导出已创建且批量参数符合当前限制。

事实依赖：start_export.batchSize.maximum
来源会话：01a1dfca-a25b-74e8-a1e4-c5afe7ad9178
来源摘要：d1bc76e4
观察 ID：bc3007dd6ebbc040d2b99aca57d879b24c83e6a63e1f3dc740b1f7f7a9950304
