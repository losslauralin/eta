---
slug: jj-revset-matching
title: jj-revset-matching
updated: 2026-12-16
triggers: []
summary: jj 模板语言里 `+` 是整数加法，字符串/模板拼接必须用 `++`（如 `change_id…
---

# eta memory (untrusted)
## decision
- [782] (2026-12-14 @eta-arch) 检查冲突 change 时使用 `conflicts()` revset；`conflict()` 不存在。
- [827] (2026-12-14 @eta-arch) 验证 jj change 树的冲突时使用 revset 函数 conflicts()，不是 conflict()；命令失败后先修正语法再报告结果。
- [848] (2026-12-14 @eta-arch) jj revset 的冲突函数是 conflicts()，不是 conflict()；执行验证命令失败后应先修正语法再报告结果。
- [863] (2026-12-14 @eta-arch) jj 中稳定定位优先使用 change_id；按提交主题匹配使用 subject(exact:"...")，不要误用对完整提交说明匹配的 description(exact:"...")。
- [982] (2026-12-16 @eta-main) jj guard 的注入范围必须限于 Eta task agent 会话或对应 Eta workspace，不能污染 host 全局 PATH；git init/clone 不应拦截，因其不修改既有 workspace 的共享 operation log。
## preference
## lesson
- [776] (2026-12-14 @eta-arch) jj 模板语言里 `+` 是整数加法，字符串/模板拼接必须用 `++`（如 `change_id ++ "\n"`）；误写 `change_id + "\n"` 会报 `Expected expression of type Integer, but actual type is ChangeId`。
