# 第四阶段自开发记录 · 自动规划上线后的首批验证

从 2026-12-15 13:17（新加坡时间）发起的两条独立需求开始，跟到本轮交付或明确阻塞。两条需求都计入观察，另按实际获批的 GitHub 工单统计开发结果。失败、未建单和接手单均保留。此小批次不用于推算长期成功率。

基线为 [#474 合并版 ee26c07](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49466139536)。主干和原址工作台一致。规划和设备各有 5 个执行位，启动前均空闲。两条需求使用不同的文件和会话，分别核对授权。只验证后台与桌面适用范围。

## R08 的隔离对照

只读提取原设备失败记录及对应认领记录。在内存中调用 `queueWorkerRecovery`，保存动作只记在数组里，不连接设备或写 GitHub。用原回执检查补丁、行号和摘要。模拟失败时工单仍开放、尚无 PR，固定源码复核有效，单独切换修复许可。旧行对照将诊断移动到同一补丁的未修改上下文行，重算回执摘要并同步失败信息，避免因摘要失配而误判。

| 原始样本 | 模拟已获准，原诊断 | 未获准 | 已获准，改为旧行 | 次数已用完 | 保留当前关单状态 |
| --- | --- | --- | --- | --- | --- |
| [#469](https://github.com/Dikkoo-s-Org/soulflow/issues/469) · `495a81c` · `tests/worker/cleanup.test.mts:191:48 TS2322` | 入队 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |
| [#471](https://github.com/Dikkoo-s-Org/soulflow/issues/471) · `8f563f6` · `tests/worker/fixed-base-retry.test.mts:150:18 TEST:ERR_ASSERTION` | 入队 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |

两条原诊断都指向新增行。入队指返回 ready 并记录一次 `worker-retry-queued`。原工单没有追授或重派。此处只验证准入，不计为实际开工或自动修复成功。

## 排除重复开发

在 `ee26c07`、Node 22.17.1 上运行以下命令，127 项通过，失败和跳过均为零。

```sh
node --experimental-strip-types --test --test-concurrency=2 tests/isolation-evidence.test.mts tests/code-worker/ownership.test.mts tests/conversation/creation-delivery.test.mts tests/worker/fixed-base-retry.test.mts
```

- [#455](https://github.com/Dikkoo-s-Org/soulflow/issues/455) 对应 [#454](https://github.com/Dikkoo-s-Org/soulflow/pull/454)。已验证本机重试入口允许批准范围内修改及新建文件，混入越界诊断时在开工前拒绝。
- [#459](https://github.com/Dikkoo-s-Org/soulflow/issues/459) 对应 [#458](https://github.com/Dikkoo-s-Org/soulflow/pull/458)。已实际执行第二轮凭据核对、错配拒绝、旧记录恢复及重启后仅发布一次的测试。

两张原 PR 均已合并。保留历史复核记录，不因修复单开放就重新开发。

## 首批规划为什么没有进入选单

R08 和 R06 各完成五段规划，未生成 GitHub 提案。13:22 另行加入已有工单 [#369](https://github.com/Dikkoo-s-Org/soulflow/issues/369)，原测试已迁至专用文件，先校正原单路径，再试同一工作台，也完成五段后停止。以上三条对话的项目计划状态均为 `unavailable`，没有建单、审批或派发。额外加入的已有工单与最初两条新需求分开记录。

维护端用 `createPlanningRepositorySources` 对照两个提交。工作台使用的计划从 `282362f` 的 15,555 增至 `ee26c07` 的 16,110 个 UTF-16 码元，超过 16,000 的限制。缺少计划原文时，交付入口不会开始选单。只调研场景不需要选单，因此之前的升级验证未暴露这个问题。

**接手记录。** [#475](https://github.com/Dikkoo-s-Org/soulflow/issues/475) → [#476](https://github.com/Dikkoo-s-Org/soulflow/pull/476)。详细操作说明移至交付文档，原章节和读取上限保留。真实计划的回归先失败后通过。维护端独立双审与 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49470890427) 对应 `eedaf03`，集成树一致，Node 1,429 项通过、4 项跳过，Python 6 项通过。Mac 并发全检中 Git 续修工作区操作失败，重跑该文件 5 项通过，原因未定。

**以后如何检查。** 升级后从真实计划读取入口核对原文摘要，并验证至少一条实际交付需求进入选单。界面显示规划完成时，还要单独核对项目计划状态和 GitHub 提案。建议对明确要开发但计划不可读的情况提示具体原因，避免在没有交付依据时反复生成完整文档。

## 修复后重新发起的三个会话

[#476 主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49471255199)通过后，工作台切到 `6a4971a`。196 条对话、20 条决策、100 条派发和 2,438 个检查点的标识保留。三条新会话都读到 14,495 个码元的计划，摘要一致。工作台认领已有的 #369，创建并认领 #478 和 #479。三张原卡分别批准两个文件和一次同范围修复。

三单在 13:38 同时开工中，设备 5 个执行位占 3 个，文件权重合计 6。以下时间从 assignedAt 到 updatedAt，包含设备检查。用量只取每张设备回执唯一一轮 development 的 totalTokens，三单共 149,737。规划、等待、复核、接手和外部 CI 的整段成本未齐，不能用它计算交付成本。

| 工单 | 设备时间（新加坡） | 设备用量 | 工作台交付和接手 |
| --- | --- | ---: | --- |
| [#369](https://github.com/Dikkoo-s-Org/soulflow/issues/369) | 13:35:19–13:38:44 | 42,160 | 设备通过，主机复验后创建 [#480](https://github.com/Dikkoo-s-Org/soulflow/pull/480)。维护端只补 CLI 说明，计划长度 14,987。换头后工作台提示复核不可用，由两个独立会话重审。 |
| [#478](https://github.com/Dikkoo-s-Org/soulflow/issues/478) | 13:36:31–13:42:23 | 52,286 | 设备通过，主机复验、创建 [#481](https://github.com/Dikkoo-s-Org/soulflow/pull/481) 和工作台双审均成功。同步主干后重审，未改工单文件。 |
| [#479](https://github.com/Dikkoo-s-Org/soulflow/issues/479) | 13:38:24–13:44:01 | 55,291 | 设备因 Biome 的 useOptionalChain 和 noUselessEscapeInString 停止。Codex 核对候选摘要、路径和版本，接手原补丁，创建 [#482](https://github.com/Dikkoo-s-Org/soulflow/pull/482)。 |

这三单设备首次通过 2 单，工作台自行开 PR 2 单。按维护端改过任意交付文件的口径，#369 和 #479 都有接手。只有 #479 涉及改代码。#475 是另行排障的维护单，未派设备。获准且符合自动修复条件的真实失败为零，自动修复成功率无样本。未发生第二次设备派发。#478 的两个正例各续派并模拟发布一次，四个反例均为零，重建会话后无增量。不能将模拟结果计入真实设备成功数。

**经验。** 审查 #479 时，重复导出、关闭诊断和同名扩展冲突三种反例均错指实现。用真实 Git 回归先复现再修正，保留同文件中无冲突的调用。正文含诊断抑制标记时会保守跳过该文件的定位。首跳样本为 `tests/dispatch/design.test.mts:158` → `src/workbench/review-adapters/quality.mts:68`。TypeScript 5.9.3，四份资料由 41,412 增至 45,885 字节。仍缺第 79 行公式引用的常量和计算函数追踪、R07 复用对照及修复收益证据。

## 交付检查

四个 PR 均按最终提交独立复核实现与需求，GitHub 检查通过，讨论无未解决项。AI 复核和维护者合并授权分别记录。后两张 PR 依次同步新主干，工单文件内容保持一致，重新双审并重跑 CI。

| 工单 → PR | 最终头及 PR 检查 | 合并提交及主干检查 | 验证范围 |
| --- | --- | --- | --- |
| #475 → #476 | [eedaf03](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49470890427) | [6a4971a](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49471255199) | 项目计划可读取并进入选单 |
| #369 → #480 | [34c774e](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49472972614) | [f23d38c](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49474302735) | 离线回放可要求两侧输出摘要不同。校验格式和固定条件，不证明摘要来源 |
| #478 → #481 | [a06b1b0](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49474602036) | [bf5a5c5](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49474908994) | 固定基线续派 32 项专项，含 6 个新目标用例 |
| #479 → #482 | [3b7005c](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49474931899) | [4bc804c](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49475317403) | 规划专项 12 项，三份文件合跑 53 项全过 |

PR 最终提交的 Linux 全检分别通过 1,429、1,432、1,434、1,439 项，均跳过 4 项，Python 各通过 6 项。硬编码检查 0 违规。跳过项依赖原生 Codex 测试开关或历史基线。Mac 的 npm run check 在 #476 两轮、#480 最终头及 #482 同步前的修正版均出现 Git 续修失败，涉及 [#477](https://github.com/Dikkoo-s-Org/soulflow/issues/477)。#480 另有两处回执验证断言失败。Git 续修文件单独重跑每次 5 项全过，两个回执文件独立串行重跑合计 5 项全过。原因未确认。未修改这些断言或放宽时间限制。

## 工作台升级和下次接续

新加坡时间 14:01，主干 `4bc804c` 的检查通过，Node 1,439 项通过、4 项跳过，Python 6 项通过。确认无在途任务和复核后，沿用原地址、数据库和产物目录重启。对比 199 条对话、20 条决策请求、100 条派发和 2,481 个检查点，原标识全部保留。原设备已重新就绪，5 个执行位均空闲。工作台回读三张设备工单均已关闭，仍保留两条 tested 和一条 failed。成员业务验收另计。

升级版计划长度 14,987，读取成功。运行目录再次验证四文件首跳与整包字节数。离线回放八组检查返回预期结果，分别覆盖相同输出、不同输出、缺失、非法、预算改变、候选未变、误选摘要和默认兼容模式。未另发真实开发请求，未改变认领权限。没有界面变更，未做移动端验收。

下一轮从 [#483](https://github.com/Dikkoo-s-Org/soulflow/issues/483) 的交付提示和 [#477](https://github.com/Dikkoo-s-Org/soulflow/issues/477) 的本机稳定性入手。可独立推进 R06 的公式依赖和 R07 的复用对照。优先从真实工单收集 R08 续修和 R09、R10 补验记录，验证一次修复的资格、发布和停止条件。开工前回读主干、工作台、原卡与活动 PR，避免重复派发。
