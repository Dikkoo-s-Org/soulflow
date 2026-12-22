# 决策终态保存失败验收

工单 [#215](https://github.com/DikkooXie/souflow/issues/215)。在以 `959ccec` 为基线的修复工作区运行，截图所用工作台脚本 blob 为 `b899515cfc5f7ad864646d352a2e9f220135cca7`。

使用模拟 Codex 会话和临时 SQLite。提交一次答复后，SQLite 触发器拒绝写入 `decision.updated`。Chromium 显示「终态尚未保存，原会话已关闭，答复不会重发」，待答为零。[桌面](01-pending.jpg) · [390 像素窄屏](02-mobile.jpg)

自动化用例验证旧答复返回 409、原答复只投递一次、数据库恢复后终态和审计只补写一次，以及进程重启后按已保存意图安全恢复。[数据恢复测试](../../../tests/workbench/data-recovery.test.mts) · [澄清会话恢复测试](../../../tests/workbench/session/clarification-recovery.test.mts)
