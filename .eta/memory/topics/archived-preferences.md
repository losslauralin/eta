---
slug: archived-preferences
title: Overflow preference notes
updated: 2026-12-15
triggers:
  - preference
summary: Use Chinese for Eta project interactions.
---

# eta memory (untrusted)
## decision
## preference
- [1] (2026-12-14 @user) Use Chinese for Eta project interactions.
- [2] (2026-12-14 @user) For Eta changes, ensure pre-commit/repo checks pass before pushing.
- [39] (2026-12-14 @user) When suppressing queued Eta chat rows, hide only replies whose parent user message is still held/queued; queued replies waiting for an already-visible user message can remain in chat.
- [66] (2026-12-14 @user) When the user says they will review something themselves, prefer a reviewable PR/branch over direct merge or hidden assumptions.
- [76] (2026-12-14 @user) When the user asks to merge all open Eta tasks if they look fine, the agent should merge/close/verify them autonomously instead of asking for per-task confirmation.
- [119] (2026-12-14 @auto-consolidate) Eta default group names using the project name may duplicate for multiple groups in one project; do not auto-add subtitles/sequence disambiguation unless requested.
- [154] (2026-12-14 @auto-consolidate) [task-1-code-style] 代码遵循最小实现，避免过度防御、吞错和无依据兜底；错误沿现有链路抛出并保留诊断信息，必要安全边界除外。先看相邻及同类实现，沿用其命名、函数组织、状态管理、错误处理和测试风格，不另起无必要的新模式。
- [265] (2026-12-14 @eta-arch) Eta 代码变更采用最小实现，沿用相邻实现的命名、组织、状态管理、错误处理和测试风格，避免无依据的防御、吞错或兜底。
- [266] (2026-12-14 @eta-arch) Eta fork 同步上游优先采用 jj 流程，不默认退回 git merge；按个人 fork 的发布与构建需求选择最小化方案。
- [355] (2026-12-14 @eta-arch) Eta 代码和配置变更采用最小实现，并同步检查包定义、模块挂载、服务环境、注释及全仓残余引用，避免只改表面文件。
- [394] (2026-12-14 @eta-arch) 使用中文解释 Eta 的 jj 分支、megamerge、同步和发布关系，并明确区分可发布 bookmark 与本地集成节点。
- [401] (2026-12-14 @eta-arch) 解释 jj、megamerge 和 fork 流程时，明确区分常驻集成节点、临时 integration 节点与可发布 bookmark，并用实际使用场景说明是否需要。
- [464] (2026-12-14 @eta-arch) 讨论 Eta 的 jj 模型时只使用 change、@、@-、parent、workspace、change_id、bookmark 等 jj 原生术语，明确区分主 workspace 与 task workspace，避免把匿名 change/workspace 混称为 Git 分支或 commit。
- [477] (2026-12-14 @eta-arch) 讨论 Eta 的 jj 模型时只使用 change、@、@-、parent、workspace、change_id、bookmark 等 jj 原生术语，明确区分主 workspace 与 task workspace，避免混用 Git 分支或 commit 概念。
- [583] (2026-12-14 @eta-arch) 用户偏好先核对原始实现与测试语义，再决定 jj 化方案；优先保留组合性，不应把 jj 的自动 fan-in 语义强加给所有依赖。
- [620] (2026-12-14 @eta-arch) 用户使用 jj 与本地 megamerge，倾向本地人工审阅和着陆，不默认 push、开 PR 或依赖联网合入流程。
- [628] (2026-12-14 @eta-arch) 用户偏好在拓扑顺序和依赖未确定时先讨论并拍板，不修改产品实现或提示来掩盖编排缺口。
- [629] (2026-12-14 @eta-arch) 用户采用 jj 与本地 megamerge，偏好本地人工审阅和着陆，不默认联网 push、开 PR 或依赖远程合入。
- [630] (2026-12-14 @eta-arch) 用户要求按 A 方案处理：不修改 docs/development.md，仅通过项目记忆索引新架构文档。
- [644] (2026-12-14 @eta-arch) 用户偏好按 A 方案处理：不修改 docs/development.md，仅通过项目记忆索引新架构文档。
- [656] (2026-12-14 @eta-arch) 用户采用 jj 与本地 megamerge，偏好本地人工审阅和着陆，不默认 push、开 PR 或依赖远程合入流程。
- [657] (2026-12-14 @eta-arch) 用户选择按 A 方案处理：不修改 docs/development.md，仅通过项目记忆索引新架构文档。
- [670] (2026-12-14 @eta-arch) 架构文档索引优先通过项目记忆维护，不修改 docs/development.md，以减少与上游同步冲突。
- [686] (2026-12-14 @eta-arch) 用户偏好架构文档通过项目记忆索引维护，不修改高频同步的 `docs/development.md`。
- [687] (2026-12-14 @eta-arch) 用户希望先用真实环境验证 Eta v2 编排，覆盖混合依赖、多父 fan-in、冲突分层、纯调研前置及业务产出定位。
- [788] (2026-12-14 @eta-arch) 后续涉及同文件混改、冲突分层或返工折回时，优先评估并使用 jj-hunk 做 hunk 级拆分、提交和 squash，保持业务提交边界干净。
- [796] (2026-12-14 @eta-arch) 用户希望先完整听清方案、范围和影响，再决定是否开工；不要因模糊的“做你说的事情”擅自执行跨仓库修改或部署。
- [807] (2026-12-14 @eta-arch) 用户要求先完整说明方案、范围、影响与跨项目边界，等待明确拍板后再执行；不能把模糊的“做你说的事情”解读为授权修改其他仓库或部署。
- [809] (2026-12-14 @eta-arch) 后续遇到同文件混改、冲突分层或返工折回时，优先评估 jj-hunk，用于 hunk 级拆分、提交和 squash，保持业务提交边界干净。
- [817] (2026-12-14 @eta-arch) 用户要求先完整说明方案、范围、影响与跨项目边界，等待明确拍板后再执行；不能因用户偷懒或模糊授权就擅自扩展范围。
- [823] (2026-12-14 @eta-arch) 后续遇到同文件混改、冲突分层或返工折回时，优先评估并使用 jj-hunk 做 hunk 级拆分、提交和 squash，保持业务提交边界干净。
- [881] (2026-12-14 @eta-arch) eta-dispatch 应聚焦 Eta v2 编排、验收与 jj 实战纪律；主 SKILL.md 保持精简，详细 jj-hunk 用法和 jj 语法坑放入按需读取的 references。
- [887] (2026-12-15 @eta-arch) eta-dispatch 聚焦 Eta v2 编排、验收与 jj 实战纪律；主 SKILL.md 保持精简，详细 jj-hunk 用法和 jj 语法坑放入按需读取的 references。
- [908] (2026-12-15 @eta-arch) Eta 项目交互使用中文；eta-dispatch 聚焦 Eta v2 编排、验收与 jj 实战纪律，详细操作放入 references。
- [909] (2026-12-15 @eta-arch) 修改前优先核对上游 issue、PR、源码与历史，先完成产品架构和变更动机评估，再决定是否派卡或改代码。
- [937] (2026-12-15 @eta-core) 新写或改过的全局 skill，默认按 skill-creator 跑 2–3 组 with/without 对照 eval 验证后再标卡 done。
## lesson
