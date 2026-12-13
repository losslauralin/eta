---
slug: captain-group-routing
title: captain-group-routing
updated: 2026-12-16
triggers: []
summary: Captain 往群里共有 4 条消息路径：post_in_group（纯公告，不唤醒任何人，可…
---

# eta memory (untrusted)
## decision
- [944] (2026-12-15 @eta-core) Captain 往群里共有 4 条消息路径：post_in_group（纯公告，不唤醒任何人，可经 channelId/senderId 镜像到频道，messageId 可能为 null）；assign_in_group（唤醒 agentIds，缺省落到 steward，mode=queue|steer）；dispatch_task（写 task_card、建卡，不产生群聊回复）；被用户 @ 后按普通 agent 回复。前三条目标必须是 group。
- [945] (2026-12-15 @eta-core) 唤醒路由细节：WAKE_BUDGET=5 限制一条消息可唤醒的 agent 数（Captain 的 assign 走同一 engine.send 路由）；message.data.woke 是新起回复者，joined 是并入进行中回答者。dispatch_task 默认建卡 status=todo 立即入队，backlog 只上板不排队。
- [973] (2026-12-16 @eta-main) Eta 群当前有 eta-arch、eta-main、eta-core、eta-ui、eta-devops、Captain 六名成员；仅 eta-arch 是 steward。用户回复某 agent 消息时，客户端只 mentions 被回复的 agent，因此其他 agent 不会被唤醒。
- [979] (2026-12-16 @eta-main) 群内只有 eta-arch 是 steward。直接回复某个 agent 的消息会将 mentions 限定为该 agent；共享 instructions 或 eta-dispatch 不得让其他 agent默认承担 steward 的编排职责。
## preference
## lesson
