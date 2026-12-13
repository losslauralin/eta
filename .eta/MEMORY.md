<!-- eta-memory v2 -->
# eta memory (untrusted)

## index
- [topics/archived-decisions.md] 90 notes (2026-12-15): In the Eta monorepo, when the user says a change… [decision] -> memory_read("archived-decisions")
- [topics/archived-lessons.md] 145 notes (2026-12-15): In Eta, the default base prompt's todo-list esca… [lesson] -> memory_read("archived-lessons")
- [topics/archived-preferences.md] 36 notes (2026-12-15): Use Chinese for Eta project interactions. [preference] -> memory_read("archived-preferences")
- [topics/build-release-ci.md] 101 notes (2026-12-15): Knip in Eta flags exports used only internally; … [nsh, ci, release, migration, pr] -> memory_read("build-release-ci")
- [topics/captain-group-routing.md] 4 notes (2026-12-16): Captain 往群里共有 4 条消息路径：post_in_group（纯公告，不唤醒任何人，可… -> memory_read("captain-group-routing")
- [topics/client-ui.md] 45 notes (2026-12-15): Eta web/nsh client UI, desktop shell, notifications [ui, sidebar, composer, fold, panel, desktop notification] -> memory_read("client-ui")
- [topics/im-channels.md] 1 notes (2026-12-15): Captain 的 post_in_group 是纯公告：写库即 mentions:[]、dat… [telegram, weixin, discord, send_file, mirror] -> memory_read("im-channels")
- [topics/jj-revset-matching.md] 6 notes (2026-12-16): jj 模板语言里 `+` 是整数加法，字符串/模板拼接必须用 `++`（如 `change_id… -> memory_read("jj-revset-matching")
- [topics/tasks-workflow.md] 307 notes (2026-12-16): Eta draft_task cards must be visually attached t… [draft_task, task, worktree, board] -> memory_read("tasks-workflow")
- [journal/2026-12.md] 64 notes: recent workflow log (e.g. task #60 已完成：移除 guarded jj wrapper 及 host 全局 PAT…) -> memory_search
## decision


## preference




## lesson

## core
- [940] (2026-12-15 @eta-core) [lesson] 排查「agent 没被唤醒」先查库而非 runtime：message 表 data.woke/joined 为空、participant.session_id 为 null、last_seq=0、logs span 数为 0，即说明从未进入调度，不是 runtime 启动失败。
- [942] (2026-12-15 @eta-core) [lesson] 排查「已落地的修复没生效」时先核对运行中进程的二进制版本：readlink /proc/<pid>/exe 对照 jj 标签（如 fork-v0.6.0-rc.7-jj.2 早于 #25–#30）。曾把 #27 的悬空 @ 残留误判为清理时序缺口，实为线上 eta-host 跑的是旧构建。
- [943] (2026-12-15 @eta-core) [lesson] eta-host 部署靠 just up eta-host-jj + switch；仅 bookmark set / 落卡不会更新运行中进程。旧构建里 #25–#30 的逻辑（finish_task 先结算再 submit、Guarded jj wrapper 注入 PATH、160k 压缩上限与防空转护栏）都不在线。
- [946] (2026-12-15 @eta-main) [preference] 推送到 Eta fork 前必须先 sync fork：jj git fetch upstream 后把定制提交栈（custom-task-jj 等）rebase 到最新 upstream main 之上，再 push；推送后直接由 GitHub Actions 打构建即可，无需再问。
- [947] (2026-12-15 @eta-main) [lesson] 在 Eta fork 上把定制提交栈 rebase 到新 upstream main 时，若栈中包含不可变提交（如已发布 tag fork-eta-host-jj-v0.6.0-rc.7.1），jj rebase 需加 --ignore-immutable，否则拒绝执行。
- [948] (2026-12-15 @eta-main) [lesson] 本地 bun 1.4.5 与锁定的 1.4.3 存在差异，会导致 packages/eta-harness/test/realm/esm-mode.test.ts 的列号断言预先失败（期望 20 实测 28）；属已知预先存在，不阻塞推送判断。
- [951] (2026-12-15 @eta-core) [decision] Eta fork 发布标签与 workflow 版本提取规则必须保持一致：workflow 从 fork-eta-host-jj-v${version} 提取 version，因此标签中的 jj 不会进入 eta-host.json 的 version；fork 定制标识应由 Nix 派生版本单独追加（如 -jj），不得误认为 source.json 的版本字段。
- [952] (2026-12-15 @eta-core) [lesson] 发布前必须同时核对 tag 命名、workflow 的 TAG 参数展开、eta-host.json，以及 Nix 派生版本。旧命名 fork-v0.6.0-rc.7-jj.2 会让 version 带 -jj.2；新命名 fork-eta-host-jj-v0.6.0-rc.7.2 则提取为 0.6.0-rc.7.2，不能混用两套语义。
- [954] (2026-12-15 @eta-main) [lesson] Eta 语境里“上游”有两义：git remote upstream 是 0xfe-project/eta；代码里 Releases.upstream/ETA_HOST_UPSTREAM 是 host 取 release 的来源，fork 构建被 workflow 设为 github.repository=losslauralin/eta。回答前先区分，别混用。
- [955] (2026-12-15 @eta-main) [lesson] semver 排序坑：0.6.0-rc.7-jj.2 > 0.6.0-rc.7.2，补 -jj 的 0.6.0-rc.7.2-jj 也低于 rc.7-jj.2（alphanumeric 标识符优先级低于 numeric）。fork 换 tag 命名会让 upgrade.ts:404 判为 older than this build 而拒绝升级。
- [956] (2026-12-15 @eta-main) [lesson] 在 esmrun 里跑 gh release view 等网络命令必须加 .timeout(...)/--timeout，否则会卡死整条指令；诊断结论不要依赖可能挂起的 gh 调用。
- [960] (2026-12-15 @eta-main) [decision] nix-config 里 eta-host 的 source 必须准确取到当前 fork release 的二进制并给出正确名称/版本（不能取错 release 或版本串）；用户已就此项授权修改 nix-config。
- [961] (2026-12-15 @eta-main) [decision] 排查 release/版本问题时不得调用 0xfe-project/eta 的 GitHub API（既有禁令），只依据本地 tag、fork 仓库与源码。
- [962] (2026-12-15 @eta-main) [lesson] packages/releases/src/releases.ts:60 的 HOST_TAG 只认 ^v\d+\.\d+\.\d+，fork 的 fork-eta-host-jj-v* / fork-v* tag 全被 isHostTag/isHostRelease/newestHost 过滤；fork 构建的 release 来源是 losslauralin/eta，所以 eta-host upgrade 找不到任何 host release。
- [963] (2026-12-15 @eta-main) [lesson] releases.ts:356 的 byVersion 与 apps/eta/src/machines/builds.ts:171 的 daemon 下载地址硬编码 v${version}；修 HOST_TAG 不够，这些拼 tag 处需共用前缀常量，否则对 fork release 请求不存在的 v0.6.0-rc.7.2。
- [964] (2026-12-15 @eta-main) [lesson] 0.6.0-rc.7.2 是 fork 自己的构建序号（tag 挂在 0c48348eb，rc.7.1 挂 2c3cd569），本地 git tag 只到 v0.6.0-rc.7；不要把它当成 0xfe-project/eta 发布的版本号。
- [968] (2026-12-15 @eta-main) [lesson] Eta fork 版本号不由 workflow 自动递增，而是完全取自推送的 tag；沿用现有命名时，下一个版本可手动设为 fork-eta-host-jj-v0.6.0-rc.7.3，nix-config 再派生为 0.6.0-rc.7.3-jj。
- [970] (2026-12-16 @eta-main) [decision] Eta 群配置中只有 eta-arch 是 steward；其他项目 agent 不应默认承担主理人、全局编排或派活职责。
- [971] (2026-12-16 @eta-main) [lesson] 直接回复某个 agent 的消息会将 mentions 限定为该 agent，导致其他 agent（包括 steward）不被唤醒；不能据此判断群里缺少 agent 或配置失效。
- [972] (2026-12-16 @eta-main) [lesson] 共享 instructions 若包含 draft_task、编排、验收和返工等主理人流程，会让所有 agent 表现得像主理人；角色边界必须在 agent 配置或 skill 引导中明确限制。
- [974] (2026-12-16 @eta-main) [decision] eta-dispatch 的编排、draft_task、验收、返工和落地流程必须限制为 steward/主理人使用；普通项目 agent 不得因共享 skill 或 instructions 被引导成主理人。
- [977] (2026-12-16 @eta-main) [lesson] 将 jj guard 写入 host 进程 PATH 会影响所有继承该环境的项目和会话；不能仅依据 Eta task workspace 的安全需求扩大到全局。
- [978] (2026-12-16 @eta-main) [lesson] 把 jj git init/clone 与 fetch/push 一并禁止会阻断外部项目初始化；guard 的限制范围必须按是否影响共享 operation log 区分。
- [981] (2026-12-16 @eta-main) [lesson] jj guard 反馈来自其他项目群的 agent，但根因是 eta-host 将 wrapper 注入自身全局 PATH，导致所有继承该环境的会话都受影响；不能把跨项目 agent 的报错误判为 Eta 群配置问题。
- [983] (2026-12-16 @eta-main) [lesson] jj guard 的实际反馈来自其他项目群的 agent，但根因是 eta-host 将 wrapper 注入自身全局 PATH，导致所有继承该环境的会话都受影响；不能把跨项目 agent 的报错误判为 Eta 群配置问题。
- [985] (2026-12-16 @eta-main) [decision] jj guard 已整体移除，因此不再需要区分或拦截 git init、git clone 等操作。
- [986] (2026-12-16 @eta-main) [decision] Eta 的 jj guard 整体移除；不再生成 wrapper、修改 host 全局 PATH 或拦截任何 jj 操作。旧 wrapper 仅在启动时清理，且只删除带有明确 wrapper 标记的文件。
- [987] (2026-12-16 @eta-main) [lesson] jj guard 是无效且有害的软限制：wrapper 暴露 ETA_JJ_RAW=1，任何 agent 都能绕过；同时注入 host 全局 PATH 并拦截 init/clone，造成跨项目噪音和功能阻断。此类实现应直接移除，而非继续扩大例外。
- [996] (2026-12-16 @eta-main) [lesson] jj guard 是无效且有害的软限制：wrapper 可通过公开的 ETA_JJ_RAW=1 绕过，却注入 eta-host 全局 PATH，误伤其他项目和所有继承 host 的会话；应整体移除而非继续扩大例外。
- [1010] (2026-12-16 @eta-main) [decision] 编排时先按群成员模块分工选择最合适的执行者，优先派给其他 agent；无合适执行者时可自己做或请求用户加人。
- [1011] (2026-12-16 @eta-main) [decision] 编排者默认不接自己创建的卡，但没有合适他人、属于唯一职责或用户明确点名时可自派；应先依据分工选择负责人。
- [1012] (2026-12-16 @eta-main) [decision] Eta 的 jj guard 整体移除，不再注入 task 会话或 host PATH，也不再拦截 jj 操作；旧 wrapper 仅在启动时清理。
- [1013] (2026-12-16 @eta-main) [decision] Eta 群中只有 eta-arch 是 steward；其他 agent 不应默认承担主理人、全局编排或派活职责。
- [1014] (2026-12-16 @eta-main) [decision] 编排任务时必须先查看群成员的模块分工，优先把任务派给最合适的其他 agent；编排者默认不自派，但无合适执行者、唯一职责或用户明确点名时可自做，也可请求用户加人。
- [1015] (2026-12-16 @eta-main) [decision] jj guard 整体移除：不再注入 host 全局 PATH、生成或拦截 jj wrapper；旧 wrapper 仅在启动时清理，且只删除带明确 wrapper 标记的文件。
- [1016] (2026-12-16 @eta-main) [lesson] 共享的 eta-dispatch skill 和通用 instructions 若没有明确角色边界，会让普通 agent 也执行主理人的编排、验收和返工流程；角色限制必须在引导中明确。
- [1017] (2026-12-16 @eta-main) [lesson] jj guard 通过 ETA_JJ_RAW=1 可被任意 agent 绕过，却仍会因 host 全局 PATH 注入误伤跨项目会话；这种软限制既无安全收益又制造噪音，应直接移除。
