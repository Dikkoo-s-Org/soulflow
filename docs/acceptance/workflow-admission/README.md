# 工作台受理与重试验收

2026-12-21，提交 `91ae7f838796b989694dc3e8a83d1ac05a5f88de`，含网页 PR #596。Chrome 连接本机隔离工作台，使用临时 SQLite、单执行位和模拟执行器。测试没有向正式工作台提交开发需求。

## 个人模式重试（#595 AC-1、#597、#598 AC-2）

1. 输入「给订单列表增加筛选功能」。服务端受理后，浏览器测试拦截首次响应。[桌面页面显示原文和重试按钮](retry.png)。
2. 让轮询暂时缺少受理能力标志，再点发送。没有发出第二个请求。恢复标志后输入「保留这条后续需求」，再点原请求的重试按钮。
3. [桌面 1440 × 960](receipt.png) 和 [移动视口 390 × 844](mobile.png) 都显示同一个受理编号，并保留新输入。两次 HTTP 请求的原文和请求标识一致，都返回 202。状态快照只有一条对话，执行器只记录了一次启动。个人页面没有活动历史入口，也没有请求成员历史。

## 排队和恢复（#594、#598 AC-1）

在个人和成员模式分别占满执行位，再并发重放同一个新请求 7 次，只产生一个排队编号。原键换正文返回 409。仅有原文的旧请求排队并返回 200。重启后原请求重放仍返回原编号。检查已确认中断、未确认启动、保存失败和答复失效的命令如下。

```sh
node --experimental-strip-types --test tests/audit/http.test.mts tests/codex/admission.test.mts tests/workbench/{admission,dispatch-review,plan-revision,planning-recovery,archive}.test.mts tests/workbench/session/identity.test.mts
```

[受理和继续规划的使用说明](../../requirements-workflow.md#查询受理与开工)
