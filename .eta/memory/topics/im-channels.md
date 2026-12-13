---
slug: im-channels
title: IM Channels
updated: 2026-12-15
triggers:
  - telegram
  - weixin
  - discord
  - send_file
  - mirror
summary: Captain 的 post_in_group 是纯公告：写库即 mentions:[]、dat…
---

# eta memory (untrusted)
## decision
## preference
## lesson
- [938] (2026-12-15 @eta-core) Captain 的 post_in_group 是纯公告：写库即 mentions:[]、data:{woke:[],joined:[]}，不唤醒任何 agent（上游有意）。要真正派活须 assign_in_group / dispatch_task；群内消息不 @ 人（含用户发言）只唤醒 steward。
