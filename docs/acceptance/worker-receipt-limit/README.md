# 设备回执超限验收

工单 [#214](https://github.com/DikkooXie/souflow/issues/214)。在以 `959ccec` 为基线的修复工作区运行，截图所用工单展示源码 blob 为 `2f88c2b3d3ca9663496d9827c0d25f8d2f667bcd`。

用本机 Chromium 打开隔离工作台。模拟 GitHub 工单从临时 SQLite 读回，失败回执记录显示本机检查已通过、回执超过大小限制，交付状态为未完成。[工单面板](01-exceeds-limit.jpg)

模块回归覆盖回执压缩、旧字段、省略补丁阶段、重启读回与重放。另用 `959ccec` 的解析器读回新设备精简回执，确认旧主机接受并按通用失败处理。浏览器场景使用模拟工单，设备协议在本机分别验证。[补丁诊断回归](../../../tests/patch/diagnostics.test.mts)
