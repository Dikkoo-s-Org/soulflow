# 第二阶段同批真实工单验收

2026 年 12 月 8 日在一台 Mac 的原址工作台进行。Souflow 以 `062cb8b` 为规划基线，将同一需求拆成两张可独立开工的工单和一张依赖工单。设备列表为空，工作台有五个本机执行位，流程对接真实的 `DikkooXie/souflow` GitHub 仓库。时间采用 UTC+8。

## 调度与交接

- 09:51:38 发出 #291 和 #292，同一分钟都确认开工，空余执行位保留。此时 #293 已入队，等候指定的上游交付。审计事件 5374–5379 保留等待、两路派发和连接回执。
- 10:09:44，#291 的指定 PR #294 合并为 `dfe1ba8`。工作台于 10:09:51 回读合并提交。交接检查确认快照已提供新接口，模型两次要求工作台已核验的 GitHub 与授权材料，#293 按原门槛暂停且未开工。 [上游 PR #294](https://github.com/DikkooXie/souflow/pull/294)
- 在 PR #299 明确复核应使用服务器核验过的交接事实。用最新绿灯主干 `c14bd80` 和原批次授权再次核对。10:30:48 的 `woken` 记录包含 #294 的精确合并提交及本次执行提交，10:30:50 收到实际开工回执。审计 5451–5453 记录通过、放行和连接。 [交接复核修复 PR #299](https://github.com/DikkooXie/souflow/pull/299)
- #293 随后由 Souflow 独立检查并发布 PR #301。其业务提交 `964978a` 的第一父是 `c14bd80`，包含 `dfe1ba8`。 [下游 PR #301](https://github.com/DikkooXie/souflow/pull/301)
- 10:43:59，PR #301 合并为 `914decd`。工作台和 GitHub 回读 #293 关单。审计保留一次 `woken` 和一次实际 `connected`，此前两次核对拦截期间没有下游开工。 [合并后的主干检查](https://github.com/DikkooXie/souflow/actions/runs/47973194813)

## 交付回读

| 工单 | 完成的行为 | 审阅提交 | 合并提交 |
| --- | --- | --- | --- |
| [#291](https://github.com/DikkooXie/souflow/issues/291) | 本地快照区分待授权、等待前置和就绪排队，并保持成员隔离。 | [#294 `75e012f`](https://github.com/DikkooXie/souflow/pull/294) | `dfe1ba8` |
| [#292](https://github.com/DikkooXie/souflow/issues/292) | 逐单复核拒绝后保留原因、状态和依据，支持安全重试。 | [#295 `427ecec`](https://github.com/DikkooXie/souflow/pull/295) | `46f4014` |
| [#293](https://github.com/DikkooXie/souflow/issues/293) | 派发看板显示具体的本地工单等待原因。 | [#301 `964978a`](https://github.com/DikkooXie/souflow/pull/301) | `914decd` |

最终头提交分别通过实现质量和需求兑现复核，以及 GitHub Quality。10:51:06，独立工单 #292 随原 PR #295 合入，原三张 Issue 均在 GitHub 回读关闭。维护者固定已复核的头执行合并，并接续修订了 #295 的最终候选。 [最终代码主干检查](https://github.com/DikkooXie/souflow/actions/runs/47974141542)

## 浏览器证据

以下截图来自实际运行的隔离工作台，使用 Chromium 和合成数据。桌面 1440×930，移动 390×844。#293 在 `964978a` 验证三种等待原因、旧数据和未知值回退、批次拦截优先，以及就绪队列中工单进入执行时的标签更新。

- [桌面端等待状态](monitor/desktop-waiting.png) · [桌面端执行状态](monitor/desktop-running.png)
- [移动端等待状态](monitor/mobile-waiting.png) · [移动端执行状态](monitor/mobile-running.png)

#292 在 `427ecec` 验证复核拒绝后的恢复。两端的错误提示与 HTTP 422 原因逐字一致，两项验证步骤和预期都保留。桌面端核对 422 只更新目标行，并逐案记录五种无效回执前后目标行和同批另一行的完整状态文本均一致。修正后重试及身份失效均有实测记录。 [PR #295 当前提交的 CI](https://github.com/DikkooXie/souflow/actions/runs/47973237341)

- [桌面端拒绝与原依据](review/desktop-rejected.png) · [移动端拒绝与原依据](review/mobile-rejected.png) · [移动端重试后待授权](review/mobile-eligible.png)

## 使用反馈

- 失败和后续处理可从原批次回读。上游与独立工单遇到隔离检查失败时，调度器自动重试一次。复现确认旧 Linux root 容器以 `0775` 解包了已有测试要求为 `0755` 的文件。临时固定 Git 归档权限并沿原授权复验，随后在 PR #300 固定代码自身的归档权限。原版 Node 容器全量复跑 733 项通过，3 项跳过。 [归档权限修复 PR #300](https://github.com/DikkooXie/souflow/pull/300)
- 真实下游从上游合并到第一次放行共约 21 分钟，主要时间用在识别两次误拦截、修正复核说明和切换通过 CI 的主干。发布前的源码检查需区分服务器已核验的事实和模型仍需判断的源码及验收变化。
- #292 的补订过程中，页面模拟把 HTTP 受理测试文件增至 849 行，连续续修又遇到测试类型和复核器调用次数的错误。保留 HTTP 专项，截至最终补订为 533 行。页面的身份、迟到响应与恢复用实际浏览器核对，并把回执、状态和实测截图绑定审阅版本。
- 当前 GitHub 工单链路缺少覆盖规划、复核和续修的同批模型用量回执。此轮可比较实际执行位利用率、等待和返工时间，用量无法按工单完整计算。

## 验收范围

本轮覆盖同仓库、单机和经授权的维护者合并。当前仓库关闭 GitHub 自动合并，执行账号无规则管理权限。跨项目调度、外接设备协同及无人合并使用各自可执行的实际场景验证。

## 2026 年 12 月 9 日回读

- #307 经 PR #317 使用双父合并提交 `5670070` 合入，主干 Quality 通过。隔离工作台使用合成数据，在桌面和移动视口覆盖同号工单分仓、单仓读取失败时保留健康仓库候选，以及身份变化后丢弃迟到回执。此次合并由维护者接续。 [工单 #307](https://github.com/Dikkoo-s-Org/soulflow/issues/307) · [PR #317](https://github.com/Dikkoo-s-Org/soulflow/pull/317) · [主干 Quality](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/48219259027)
- PR #316 接入由工作台常驻运行的主干合并流程。GitHub 的 `main` 要求提交 PR 和通过必需检查，仓库允许 merge commit。首张实际由常驻进程合并的业务 PR 另行取证。 [PR #316](https://github.com/Dikkoo-s-Org/soulflow/pull/316)
- 根据批准计划，在真实空队列自动创建 #318。使用同一批准及账本重启后回读为已覆盖，建单总数为一。原工作台发现 #318 后，因选单排除带发布标记的工单而暂停。隔离修复候选已在组织仓库的真实数据中读到同一工单及其原始发布标记。 [补单 #318](https://github.com/Dikkoo-s-Org/soulflow/issues/318) · [交接修复 #319](https://github.com/Dikkoo-s-Org/soulflow/issues/319)
- 使用 #319 的修复提交 `8946fca`，以两次独立进程启动隔离工作台，沿用同一数据库和经验证的迁移仓库连接。两次均读到 #318 的原正文、修订摘要及发布标记，数据库中只有一次受理，GitHub 写入为零。原址工作台此前以正式授权复验并发布了 #319 的草稿 PR，维护者在同一分支接续补齐指定测试。 [PR #320](https://github.com/Dikkoo-s-Org/soulflow/pull/320)

第二阶段仍待完成真实的跨仓交付、外接设备同批协作及常驻合并样本。
