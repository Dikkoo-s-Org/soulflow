# 调度面板会话历史重启验收

工单 [#217](https://github.com/DikkooXie/souflow/issues/217)。在以 `959ccec` 为基线的修复工作区运行，截图所用监视器源码 blob 为 `39a94277044b6d40528032311c425825924efd52`。

使用本机 Chromium、模拟 Codex 会话和临时 SQLite。通过工作台启动两个会话，一个完成，一个保持活动。终止工作台进程后，在同一地址用原数据库重启。调度面板显示零活动 Agent，最近会话中保留一条「会话结束」和一条「已中断」。HTTP 状态确认重启时未启动任何模拟会话。[重启前](01-before.jpg) · [重启后](02-after.jpg)

`tests/dispatch-monitor.test.mts` 验证 SQLite 连续两次重开、历史最多 24 条、保留已完成的会话且不给恢复的中断会话补造结束时间。
