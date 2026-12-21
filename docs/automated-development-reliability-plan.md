# souflow 自动开发成功率提升计划

第四阶段专项 · 2026-12-15 制定 · 2026-12-20 按[任务架构提案](task-driven-architecture.md)调整

**2026-12-20 复验**　[本批结果和证据](acceptance/automated-development-results.md#2026-12-20-续修与复核证据)。下一批优先在隔离检查中区分诊断条数截断、诊断解析不全和确实无法定位，验证设备能否拿到完整的同版错误清单。对缺失或越界内容继续暂停。使用原失败回执和隔离副本复验，不重新派发已交付工单。

原 PR 自动返修的下一步是让双审分别记录代码缺陷、缺少证明和普通建议。取同一提交和同一批材料作对照，记录错派、误停、模型启动数和实际推送数。使用真实测试 PR 前须指定获准仓库、账号、工单、原 PR 和精确权限，继续保留新提交双审与 CI。

**目标**　先验证原始目标和交付质量，再比较负责人跟进、解释和接手的实际时间。原始目标、工单和会话分别计数，保留未开工样本。首次检查失败后保留正确代码，补齐依据并有限续修。权限、恢复和交付终点不变。下一次按[目标级验收](long-term-development-plan.md#第四阶段剩余工作的优先级)记录人工传话、会话切换及跨单集成结果，历史单项试验仅作局部证据。

| 要回答的问题 | 从哪里开始 |
| --- | --- |
| 需要哪些能力，怎样验收？ | 本页的[任务地图](#任务地图)和[原始任务卡](#可独立复制的任务卡) |
| 哪些已合并，下一步做什么？ | [开发进度](automated-development-progress.md)，按工单、PR 和已验证范围核对 |
| 是否减少了人工接手和等待？ | [效果报告](acceptance/automated-development-results.md)，分别看真实工单、隔离回放和规划对照 |

## 本轮实施与验收

[架构与开发规范 #549](https://github.com/Dikkoo-s-Org/soulflow/pull/549) 合并于 `30ba7227`。以下是待验证的产品行为。原 R01–R10 卡片用于追溯能力和历史样本。开工前回读现有工单、PR、设备尝试和审批，仅补未覆盖的验收项。

| 优先级与交付 | 复用与依赖 | 可以结束这一项的证据 |
| --- | --- | --- |
| P0 · 负责人投入基线 | 从首批委托同步采集，复用审计与等待记录。统计不阻塞开发。 | 以原始委托去重，能分开本人跟进、解释、接手、必要决策、系统等待和工作台外 Codex 接手。报有效样本数、缺失数、总分钟和中位数。无可靠记录时可选填估时，未知不记零。 |
| P0 · 指定目标直读 | 先核对 [#547](https://github.com/Dikkoo-s-Org/soulflow/issues/547) 与 [PR #550](https://github.com/Dikkoo-s-Org/soulflow/pull/550)，沿用原单。与诊断改进可独立验证。 | 九单夹具中指定末单只读取目标，不经模型排名。目标失效、跨仓同号、背景引用、撤权和重启都不误派。未点名仍能推荐。用下一张获准真实单核对到达审批的过程，禁止重派 #544。 |
| P0 · 解释失败并保留现场 | 接续 [#546](https://github.com/Dikkoo-s-Org/soulflow/issues/546) 和 R05，复用 #535、#537 隔离回放。 | 区分截断、解析失败、不可披露和混合原因，兼容旧回执。能核对原候选、授权和重启结果，不泄露范围外内容，不把原因可见当成已获续修许可。 |
| P1 · 按缺口规划 | 先在已绑定目标上比较新旧规划。核对 [#518](https://github.com/Dikkoo-s-Org/soulflow/issues/518) 的拆分边界，先支持新旧依据格式的读取和恢复，再写新格式。 | 同一目标给足依据时不重复起草，能按目标推断的细节[自主选择并验证](#自主决策验收)。改版只失效受影响的结论。按交付要求生成文档，验收编号及来源可追溯。 |
| P1 · 增量复核和补证 | 沿用 R09、R10 的同提交证明。可与规划改造分别回放，切换依据格式后再验交接。 | 同包一侧超时，重试只调用缺失侧。缺证明不触发改码。材料、权限或时效不符拒绝复用，新提交双审及 CI。记录实际调用和错误放行。 |
| P1 · 项目内跨计划换单 | 在指定单锁定和逐单授权可核验后，先按[换单规则](task-driven-architecture.md#项目内自动换单)只读试算，再由项目显式启用。 | 只在原单已完成、他人认领或依赖未满足时选已授权队列中的合格单。并发竞争、重启和回执丢失至多启动一张替代单。原单解阻按优先级回队，不抢占、不冲抵未完成结果。 |
| P2 · 决策首页与只读调研 | 用已有决策、交付和异常记录生成视图。结合 [#502](https://github.com/Dikkoo-s-Org/soulflow/issues/502) 验证调研结论。两项可分别试验。 | 负责人能直接看懂待决定事项、影响及建议，桌面和手机留验收截图。只读调研能定位来源、标记未知，恢复后零建单、零派发、零发布。 |

先比较隔离样本，再看连续真实任务。本人投入下降时仍核对是否转嫁给其他成员、遗漏验收或增加外部接手。未观测到收益就保留原有可用方案。发生越权、错误放行、重复写入或证据丢失，立即停用对应策略，保留现场，按[迁移办法](task-driven-architecture.md#验证与迁移)回退。

### 自主决策验收

按[架构提案](task-driven-architecture.md#按长期目标自主决策)比较同类委托。以下是待验证的行为，开发者遵守新约定不等于工作台已经实现。

- **P0 记录基线。** 复用原始委托、对话和审计记录，按提问当时可用的目标、证据与授权复核。能自行查证或选择却发给负责人的问题计为可避免提问。同一问题反复要求确认按实际请求次数计，重复回执去重。另列必要提问、无法判定和漏问的事项，缺记录不算零。
- **P1 隔离回放。** 固定委托、版本和预算，只改变决定所需的条件。两种布局均满足验收时零提问并保留验证依据。两项承诺冲突且无优先级时只问冲突，答复后续办。只获准交付草稿时停在草稿。选择后撤权不得执行，重启遇到结果不明先回读，不重复写入。先只读比对，再在授权内试用，保留独立双审和 CI。
- **P2 核对呈现。** 桌面和手机分别验证普通选择可查、影响排期的已授权调整出现在摘要且无需回复、确需人决定的冲突只出现一次。只读调研可自行选择获准来源，禁止因推荐实施而派发开发。

连续样本按原始委托报告可避免提问次数和负责人实际投入分钟。依据当时约束独立复核，分别列出判错的自主选择数、已核实的自主选择总数、未知数和由误判引发的返工。事后新增需求单列。提问减少但漏问、错误决策或返工增加时先查因，暂停扩大使用。

## 长期路线

1. **先让失败可以复现。** R01–R05 核对测试归属、保存候选代码、定位错误，并从原候选继续修复。用原失败样本验证修复，同时验证错误工单、过期提交和范围外诊断会被拒绝。
2. **让下一次修改用上正确依据。** R06–R08 从失败位置找到真实定义、调用方和可复用测试，在已批准范围内有限修正。先测资料能否命中，再测模型能否独立修好。环境故障与代码错误分开处理。
3. **让每次交付可核验。** R09–R10 将工单、验收项和受检版本对应起来。缺记录时先回读，确实缺执行结果且已有许可时再补验。最后用连续真实样本评估效果。

下表保留最初的实施依赖和建议顺序。建单前查[当前进度](automated-development-progress.md)，只委托尚未覆盖的验收项。原始卡片中的历史版本、文件入口和当时的计划均需复核。

## 任务地图

| 卡片 | 可交付结果 | 实施前提 | 原建议顺序 |
| --- | --- | --- | --- |
| [R01](#r01) | 复核和展示使用一致的工单证据 | 可独立开始 | 先修正确性 |
| [R02](#r02) | Node 专项失败能定位到可信断言 | 先核对已有 PR | 接续已有工作 |
| [R03](#r03) | 普通工单保留可校验的完整候选 | 可独立开始 | 第一批 |
| [R04](#r04) | 在上一份候选上精准续修一次 | R03 的快照可读取 | 第一批 |
| [R05](#r05) | 工程检查失败能定位规则及位置 | 可独立开始，协调 R02 的共享文件 | 第一批 |
| [R06](#r06) | 自动找到符号定义和动态计算规则 | 可独立开始 | 第二批 |
| [R07](#r07) | 按需找到可复用实现和相关测试 | 复用 R06 的检索入口 | 第二批 |
| [R08](#r08) | 验证结果驱动有预算的自动修正 | R04 和至少一种可信诊断 | 第二批 |
| [R09](#r09) | 运行结果绑定受检代码、工单和验收项 | R01 可用，复用 R03 的候选身份 | 第三批，可提前设计 |
| [R10](#r10) | 缺证时自动补验，形成真实试跑报告 | 补验依赖 R09，综合试跑需对应能力就绪 | 第三批 |

**排期规则。** 已有同等能力且通过回归的前提可以直接复用。卡号不能充当 GitHub 依赖编号。建单时只写真实同仓上游 Issue，普通参考放进背景。R01、R03、R09 可能共同修改交付入口，R02、R05、R08 可能共同修改执行器，先确定接口归属，再分开实施。上游变更了下游拟编辑文件时，按新基线重新核对范围。

## 如何交给下一个对话

| 使用场景 | 交给执行者的内容 | 期望拿回的结果 |
| --- | --- | --- |
| 新 Codex 对话能读本仓库 | 下方短指令和一个卡号 | 当前缺口、受影响文件、验证结果和交接记录 |
| souflow 工作台 | 「单卡委托」和对应的一张完整任务卡 | 一项可演示的结果、真实前置、精确文件范围和验收步骤 |
| 多个对话并行 | 每个对话一张已就绪的卡，先核对共享文件 | 独立分支与工作区，各自交付并回报实际提交 |
| 继续未完成的任务 | 原卡、上次交接记录、已有 Issue 和 PR | 先回读已有成果，接续剩余工作 |

本文件在目标工作台的固定提交中不可见时，直接粘贴单卡内容。卡号仅用于计划索引。每张卡内的 AC 编号独立使用，整份文档一起派发会混合不同任务的验收条件。

### 新对话短指令

```text
请读自动开发路线图、实际进度和效果报告。用 GitHub 核对主干、在办 Issue 和 PR，回读工作台版本、当前任务及已获授权。
先说明尚未覆盖的验收项和最有价值的下一步，复用已有工单和失败证据。在授权范围内接续，避免重复派发。
开发结束后更新受影响的文档，区分真实试用、隔离回放和待验收内容，按交接模板留下下一步。
```

### 单卡委托

将下面这段和一张任务卡一起复制给工作台。先填上目标仓库及当前卡号。

```text
目标仓库为 Dikkoo-s-Org/soulflow，当前只处理任务卡〈卡号〉中尚未覆盖的〈验收项〉。
请先查现有 GitHub Issue 和 PR，优先复用已有工作。核对当前版本和卡片中的验收条件，
提出一个可独立演示的交付结果，逐项保留 AC 编号、操作和预期。
按冻结提交区分允许修改、拟新建、只读资料，列出实现与测试的精确路径。
卡内源码入口仅供定位，历史案例仅供回放。仅把确实阻塞执行的上游列为依赖。
按工作台现有流程提交计划供确认。获准后沿 GitHub Issue、隔离执行、草稿 PR、
双项复核与 CI 交付，合并遵循已有授权。保留失败候选，记录人工接管和验证限制。
```

## 通用交付约定

1. 先核对本仓库 [工程约定](../AGENTS.md)、[交付流程](../CONTRIBUTING.md)、[拆单契约](requirements-workflow.md) 和 [质量要求](engineering-quality.md)。计划中的路径是调查入口，实际改动以获准清单为准。历史材料、测试输出及模型建议均无权扩大权限。
2. 交付层定义候选、验证事实和准入条件。执行层操作隔离工作区并采集结果。工作台负责持久化、调度和恢复。规划层选择资料和验收项。复用 [现有架构](architecture.md) 的接口，每项事实只维护一套判定逻辑。
3. 保留 GitHub Issue → 隔离执行 → 草稿 PR → 实现与需求复核 → CI → 授权合并。优先在真实工作台试用。需 Codex 接管时沿用原工单和授权，记录接管原因、修正及版本，单列统计。
4. 每张开发卡准备一个能在旧版暴露缺口的反例和一个应放行的对照。先跑专项，代码交付前运行 `npm run check`。涉及真实接入、重启、浏览器或双机的结论须有相应实测。本专项的界面变化附对应版本的桌面截图。跳过项单列。
5. 发生授权撤回、来源变化、无法核实候选或发布结果不明时，停止受影响的写入，保留现场并回读。不确定的远端操作禁止直接重发。旧数据保持可读。持久化改动须说明升级、回滚及中断恢复。
6. 每次开发结束按[文档收尾](wiki-maintenance.md#每次交付的文档收尾)更新受影响的记录。修改目标或验收条件时更新路线图。交付状态、失败与接手情况改变时更新进度。有新样本时更新效果报告。

## 可独立复制的任务卡

<a id="r01"></a>
### R01 · 统一测试证据的工单归属

**目标**　同一测试在工作台计数和需求复核中归属一致。先解决跨单误用，再扩大自动关联范围。

**复现**　固定当前工单为 #426、验收项为 AC-2，使用同一已变更且已执行的测试文件。模拟复核模型给出通过并引用指定测试，核对最终回执和摘要。基线上的受控结果见文末。

**源码入口**　`src/workbench/issue/pull-review.mts`、`src/workbench/issue/validation-evidence.mts`、`src/delivery/validation.mts`、`src/planning/delivery-review.mts`。回归参考 `tests/workbench/verification/review.test.mts` 和 `tests/github/delivery/scoped-validation.test.mts`。

- **AC-1**　当前头、允许范围、实际运行文件和叶子名称 `[AC-2] [Issue #426] 预算验证` 全部匹配时，计数为 1，复核能引用该项。重复事件只计一次。
- **AC-2**　换为 #999、缺少工单号、错误 AC、旧头或范围外文件时，该记录不能单独支持本单通过。只有这条证据且模型声称通过时，最终回执不得通过。展示与复核共用归属判定。
- **AC-3**　旧回执仍能展示。无归属记录保留为参考，提示缺少哪项关联。已核验的外部证明沿用原有身份、有效期和阻塞规则。旧版宽松判定产生的回执不能直接充当新版通过依据。
- **AC-4**　新开发的本机与设备提示均给出本单真实编号和最末层测试名格式。验证一张新单能产生可归属记录。禁止只改测试标题代替行为断言。

**交接**　附正反例的测试输入、显示计数及复核状态。首次实施前确认与 [#417](https://github.com/Dikkoo-s-Org/soulflow/issues/417) 的边界，优先复用已合入的摘要逻辑。

<a id="r02"></a>
### R02 · 让本机重试收到可信的 Node 断言位置

**目标**　模型能知道本次专项测试失败的文件、行、列和错误类别。先查 [#429](https://github.com/Dikkoo-s-Org/soulflow/issues/429)、[PR #431](https://github.com/Dikkoo-s-Org/soulflow/pull/431) 和 [#432](https://github.com/Dikkoo-s-Org/soulflow/issues/432)。若当前提交已满足验收，仅补回放结论。

**源码入口**　`src/execution/issue/acceptance-reporter.mjs`、`src/execution/issue/isolation.mts`、`src/execution/quality-diagnostics.mjs`、`tests/quality/diagnostics.test.mts`。

- **AC-1**　用真实 Node 子进程触发普通及嵌套纯断言失败。检查仍失败，重试输入获得同次执行的可信坐标，无原始日志、断言值和调用栈。
- **AC-2**　混合异常、缺事件、父子关系矛盾、伪造输出、超时及取消均不得猜测坐标。不得用第二次运行的结果解释第一次失败。
- **AC-3**　普通通过、跳过、TODO 内部断言失败及重复叶子用例遵守当前 Node 原生汇总语义。核对已有 48 条明细上限及总数独立统计。

**交接**　记录当前 PR 头和检查状态，分开报告“位置正确”和“模型据此修好”。缺少历史失败产物时用最小夹具复现并注明。

<a id="r03"></a>
### R03 · 普通工单在检查前保存完整候选

**目标**　一次普通本机 GitHub 工单同时修改旧文件和新建获批文件，专项失败后仍能找到并核实完整成果。对照 [#341](https://github.com/Dikkoo-s-Org/soulflow/issues/341) 已有新建文件能力，避免重复实现。

**源码入口**　`src/delivery/candidate-evidence.mts`、`src/execution/candidate/snapshot.mts`、`src/execution/issue/creation.mts`、`src/execution/issue/deliver.mts`、`tests/candidate/snapshot.test.mts`、`tests/conversation/creation-delivery.test.mts`。

- **AC-1**　合法补丁应用后、首次验证前保存不可变候选，包含仓库、工单及修订、计划和授权摘要、执行基线、候选树、文件操作与模式、内容摘要和轮次。首次失败回执能精确指向它。
- **AC-2**　重启后从受控产物读取并重建同一份候选，修改文件与新文件逐字一致。新建文件明确记录基线不存在。已有 PR 续修快照和老数据继续可读。
- **AC-3**　模拟产物写入失败、回执落库中断、补丁篡改、模式变化和越界路径。半成品不得进入续修或发布。保留可核对的失败状态，避免把完整源码复制到展示日志。

**交接**　给 R04 和 R09 留下候选引用、校验入口、版本兼容及保留期限。仅有 Git 树编号不足以保证隔离目录清理后可恢复，须验证底层内容仍可读取。

<a id="r04"></a>
### R04 · 普通工单从上一份候选继续修正

**目标**　使用 R03 的候选，在新隔离工作区恢复成果。第一版沿用普通工单现有一次业务重试，不增加模型调用上限。

**源码入口**　`src/execution/candidate/failed-draft.mts`、`src/execution/issue/local-proposal.mts`、`src/workbench/issue/dispatch.mts`、`src/workbench/issue/development.mts`、`tests/candidate/failed-draft.test.mts`、`tests/github/delivery/recovery.test.mts`。

- **AC-1**　构造一处正确修改、一个已获准的新文件及一个错误断言。第二轮模型看到恢复后的文件内容和失败位置，只修正出错处。最终差异保留正确修改，受检树与提交树一致。
- **AC-2**　分别在恢复前、认领修正轮次后、验证完成后中断并重启。已确认的步骤不重复执行。执行结果不明时先核对，不能重复调用模型、创建分支或发布。
- **AC-3**　修改审批、上游、执行基线、候选摘要或占用新建路径，均应停止。原文件保持不变，不通过模糊应用补丁绕过冲突。
- **AC-4**　已有设备派发的工单保持原设备恢复门槛，不隐式转成本机重试。对照 [#412](https://github.com/Dikkoo-s-Org/soulflow/issues/412) 的开工证据，设备自动续修须单独核对协议和授权。

**交接**　提供父子候选摘要、增量差异、模型实际启动次数和重启结果。恢复后的新文件只在本轮候选内可编辑，最终仍按原基线的新建操作校验。

<a id="r05"></a>
### R05 · 工程质量失败返回可操作的位置

**目标**　优先回放 #412 的新增重复代码失败，随后覆盖 TypeScript 和 Biome。若三种工具需不同授权范围，先独立交付重复代码诊断。

**源码入口**　`scripts/check-quality-regressions.mjs`、`src/execution/quality-diagnostics.mjs`、`src/execution/isolation-evidence.mts`、`src/execution/code-worker/attempt.mts`、`tests/isolation-evidence.test.mts`。

- **AC-1**　在基线已有重复且候选新增一处重复的夹具中，只把新增违规送给模型。指出规则、两端允许披露的文件和行范围，保留原失败退出码。
- **AC-2**　对类型错误和静态规则返回稳定错误码与允许范围内的坐标。环境故障、无效机器报告、混合或截断信息保留原阶段及不完整标记。不得从任意标准输出推断成功。
- **AC-3**　本机与设备失败回执、重启回读、重试模型输入保持一致。历史设备缺字段时可读且不推断。检查真实设备回传前只声明协议或夹具验证。

**交接**　按检查器列出已覆盖版本、诊断样例、不可安全定位的情形及下一步。错误日志留在受控环境。

<a id="r06"></a>
### R06 · 从测试调用追到真实常量与类型

**目标**　以 #426 的预算错误为样本，开发前自动提取与任务相关的定义。复用仓库已有 TypeScript 编译器及固定 Git 源码读取。

**源码入口**　`src/connections/git/sources.mts`、`src/planning/github-selection.mts`、`src/workbench/review-adapters/quality.mts`、`src/planning/tickets/quality/policy.mts`、`src/planning/tickets/quality/source-review.mts`、`tests/dispatch/design.test.mts`。后三类业务源码优先作为回放资料。

- **AC-1**　从测试调用定位 `createCodexTicketSourceReviewer`、`outputMaxBytes` 公式、`qualityReviewLimits` 和 `ticketSourceReviewReferenceLimit`。输出定义路径、行范围、固定版本和入选理由。更改引用长度后仍按实际规则计算，不硬编码样本值。
- **AC-2**　同名符号、别名导入、重新导出及缺失定义有对照测试。源码读取受冻结提交和只读策略限制。不得由编译器自动把未批准的本机文件、依赖目录或敏感配置发给模型。
- **AC-3**　授权前推荐缺少的只读路径，授权后只提供允许资料。超出预算时优先保留直接定义，标注遗漏，不挤掉任务要求和验收条件。记录新增用量。

**交接**　对照固定样本记录检索命中、错误选择、耗时和模型修正结果。能找到定义和能独立修复分别验收。

<a id="r07"></a>
### R07 · 补充可复用实现、业务规则和测试

**目标**　沿用 R06 的只读检索入口，从报错位置或任务描述出发，找到已有实现及调用约束，减少重复造轮子。

**源码入口**　`src/planning/project-context.mts`、`src/planning/tickets/quality/design.mts`、`src/integrity/sha256.mts`、`src/execution/issue/local-proposal.mts`。用 [PR #414](https://github.com/Dikkoo-s-Org/soulflow/pull/414) 相关的摘要实现复用问题做对照。

- **AC-1**　给定摘要计算、回执归属、审批状态三个不同任务，检索结果优先包含实际拥有规则的模块、直接调用方和相邻测试。为同名但不相关模块准备负例。
- **AC-2**　支持从诊断坐标按需补读。按直接定义、调用关系、已有测试和文档排序，重复片段去重。缓存按仓库、源码版本和读取范围隔离，换版或缩减权限后旧结果不可用。
- **AC-3**　固定模型、输入及预算，与只有文件清单的方式比较命中率、重复实现、耗时和 Token。记录未命中原因。首轮用依赖关系和文本检索验证收益，再决定是否增加索引设施。

**交接**　给出一份可回放的资料清单及落选理由。检索建议不自动改变审批、写入路径或验收范围。

<a id="r08"></a>
### R08 · 在提交候选前完成受控验证和修正

**目标**　复用 R04 以及 R02 或 R05 的可信诊断，让模型根据真实反馈修正。先使用原有重试预算。额外轮次作为独立试验，避免内外两层重试相乘。

**源码入口**　`src/execution/issue/deliver.mts`、`src/execution/issue/isolation.mts`、`src/workbench/issue/dispatch.mts`、`src/workbench/issue/repair/continuation.mts`、`tests/repair/continuation.test.mts`。

- **AC-1**　运行权限与补丁检查、候选留存、适用的快速检查和专项测试。失败时只反馈可信诊断与获准资料。最终候选跑完既有完整检查后才能提交。禁止模型任意指定 Shell、扩大测试范围或更改门槛。
- **AC-2**　用 #426 或 #412 的固定候选演示一次失败后精准修正。记录每轮代码摘要、错误指纹、时间和用量。候选没有改变、重复错误无进展、预算耗尽时停止并释放执行位。
- **AC-3**　模拟依赖准备失败、设备离线、超时与报告不完整。可确认的暂时环境故障在原授权内有限复验同一候选，结果不明先核对。环境重试与业务改码分别计数。
- **AC-4**　复核修正前后的断言。删断言、跳过测试、放宽预期或只改名称不能算修复。至少保留一个能识别功能回退的反例。

**交接**　给出真实运行轨迹。若用脚本模拟模型，只能证明流程可执行，须另列真实模型试跑。

<a id="r09"></a>
### R09 · 自动绑定候选、最终提交和验收证据

**首单基线**　[#457](https://github.com/Dikkoo-s-Org/soulflow/issues/457) 使用 `6198bfb`。用 `tests/conversation/creation-delivery.test.mts` 的续修场景，在 `readyToPublish` 时仅把待发布记录的 `checked.validation.nodeVersion` 从缺省改为 `v22.13.0`。重开调度器，未经改动和改动后的记录都进入 `submitted`，模拟发布各 1 次。真实 Docker 检查与临时 Git 仓库重现了改动后的结果。短等待后主动关闭调度器可能造成假阳性，验收须等待明确终态并核对发布计数。

**实施顺序**　根据执行路径拆分，能复用相同证明的路径可合并实施。

1. **普通本机工单**　复用已保存的候选、受检树和最终提交的父子核验。首次成功、失败后续修、待发布恢复均要做正反对照。运行记录与工作台复核结论分开。
2. **交付复核**　由复核侧验证工单、审批和计划身份、实际验证结果及候选引用。复核缓存随有效证据变化失效，重复回执不重复计数。覆盖同头错单、旧数据和缺失字段。
3. **设备及 PR 续修**　核对各自的来源与集成树，不能借用普通本机候选。用 #442、#449、#453 验证换版失效与新证据恢复。没有新执行证明时转交 R10，禁止改写旧回执。[GitHub Actions 文档](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)说明 PR 默认检查的合并提交与分支头可能不同。

**目标**　复用 R01 的归属判定和 R03 的候选身份，让工作台、复核和合并资格判断能追溯同一份运行事实。

**源码入口**　`src/delivery/validation.mts`、`src/delivery/execution-contracts.mts`、`src/workbench/issue/validation-evidence.mts`、`src/workbench/trusted-verification.mts`、`tests/workbench/verification/receipt-recovery.test.mts`。

- **AC-1**　运行器记录仓库、Issue 修订、计划与验收项、候选摘要、受检树、运行环境、测试文件和叶子标识、结果及产物摘要。提交后校验实际树与父提交，再关联准确 PR 头。重复回执不重复计数。
- **AC-2**　覆盖同编号跨单、同名不同文件、跳过、TODO、过期证明、重启、修改受检内容、换头及集成树与业务头不同等情况。旧记录可查，未经核验不得迁移通过结论。
- **AC-3**　明确区分“检查成功”“该验收项有可用证据”“需求复核通过”和“人工业务验收”。只有命令成功、模型声明或名称相似时，不能自动确认业务行为。

**交接**　提供一条从验收项到运行记录、受检树和 PR 头的可核对样本，以及一次证据被正确判为过期的对照。大体积或敏感原件留在获准存储位置。

<a id="r10"></a>
### R10 · 仅缺证据时自动补验并做真实试跑

**目标**　使用 R09 回执区分证据未传递、未执行、版本过期和行为未覆盖。先交付补验功能，再用真实工单评估整个专项。

**源码入口**　`src/workbench/issue/pull-review.mts`、`src/workbench/issue/reviews.mts`、`src/workbench/issue/repair/proposal.mts`、`src/workbench/issue/auto-merge.mts`、`tests/workbench/delivery-summary.test.mts`。

- **AC-1**　当前版本已有可信证据时重新组装并复核，模型改码调用为零。测试未执行或头已变化时，只对获准的当前版本补验并重走适用门槛。以 [PR #394](https://github.com/Dikkoo-s-Org/soulflow/pull/394) 的换头情形为对照。
- **AC-2**　相同补验重复触发或重启只产生一次有效结果。真正缺断言时进入补测流程。缺设备、浏览器或人工确认时显示具体缺项，不能用 CI 替代。
- **AC-3**　按下节记录实际工作台结果、人工接管和失败原因，提供至少一条从 Issue 到 PR、复核及 CI 的真实轨迹。未达到样本数时先交阶段记录，保留待验证结论。

**交接**　功能验收与长期效果报告分开。汇报哪些步骤省下来、哪些情况仍会卡住，并列出下一批最值得处理的失败类型。

## 回放与效果评估

实际结果和样本范围见[效果报告](acceptance/automated-development-results.md)。以下保留初始基线、对照方法和试验目标，便于按相同口径复测。

### 已有基线

2026-12-13 核对的主干为 [1bf46ba](https://github.com/Dikkoo-s-Org/soulflow/commit/1bf46ba9f1beb11862560f413288355c8465ee67)。当时 PR #431 的头为 `aef546a`，CI 通过，仍处于草稿。执行前重新读取 GitHub 和当前工作台版本。

R01 受控回放在真实 `createGitHubDeliveryReviewer` 上运行，模拟 GitHub 返回值和模型通过回答。下表只有一条候选验证证据。观察到的是校验缺口，尚无生产误合并证据。

| 目标 #426 / AC-2 | 基线计数 | 基线复核 | 修正后预期 |
| --- | ---: | --- | --- |
| 当前头，正确双编号 | 1 | 通过 | 允许引用 |
| 当前头，标记 #999 | 0 | 通过 | 不能凭该记录通过 |
| 当前头，只有 AC-2 | 0 | 通过 | 待核对归属 |
| 旧头，正确双编号 | 0 | 未完成 | 仍不通过 |
| 当前头，只有 AC-3 的记录 | 0 | 未完成 | 仍不通过 |

基线静态扫描覆盖 130 个 `.test.mts` 文件。直接调用 `test()` 且使用静态字符串的 579 处中，254 处带 AC 编号，12 处符合严格双编号格式。动态标题和其他调用方式未统计。该比例只用于评估兼容成本。

R06 用 TypeScript 5.9.3 从 [#426](https://github.com/Dikkoo-s-Org/soulflow/issues/426) 的测试调用定位到预算公式及其定义。Node 22.17.1 上运行修正后的 `tests/dispatch/design.test.mts`，7 项通过。尚未证明模型能自动修好历史候选。

### 对照方法

首要指标按[负责人实际投入](task-driven-architecture.md#如何判断负责人真的省了时间)计算。按任务类型、难度和授权终点配对，分列规划漏选、未完成及换单。以下工程指标继续用于检查可靠性和成本，不把等待回复的时长折算成人工投入。

1. 先从历史任务提取最小脱敏夹具。保留固定输入、仓库提交、验收版本、模型、预算和失败事实。每次只改变一个候选策略。原件不可用时注明重建样本。
2. 按 [回放可比性检查](requirements-workflow.md#编排长期开发计划) 核对输入。候选配置变化后仍需检查实际输出和质量。相同输入重复运行需记录波动。
3. 真实试跑建议连续纳入至少 30 张已授权开发工单，覆盖新增文件、修复、跨模块和测试任务。启动前固定观察截止时间。失败、阻塞、接管、取消和未结束逐项列出，不仅统计成功 PR。共享规划用量只计一次。
4. 每批观察是否出现错误放行、越权、重复发布或成果丢失。发现一次即暂停相关自动写入，保留证据并回退到仍符合当前权限的已验证流程。先修正并复验，再决定是否扩大使用。

| 指标 | 计算方式 | 首轮试验建议 |
| --- | --- | --- |
| 无人工改码的合格 PR 比例 | 无外部改码、同一头双项复核和必需 CI 均通过的工单数 / 纳入工单数 | ≥ 85% |
| 首次检查失败后自动修复率 | 无外部改码且修复通过完整检查的工单 / 首次出现确定性代码失败的工单 | ≥ 70% |
| 候选恢复成功率 | 重建并校验一致的候选 / 应可恢复的候选，含应留存却缺失的产物 | ≥ 95% |
| 自动证据关联率 | 正确关联可信运行记录的验收项 / 预先认定可自动验证的验收项 | ≥ 95% |
| 证据传递导致的重复拦截率 | 已有有效证据仍因漏传被拦的复核次数 / 有效证据齐备的复核次数 | ≤ 5% |
| 人工改码接管率 | 发生人工或工作台外 Codex 改码的工单 / 纳入工单数 | ≤ 15% |
| 错误放行、越权和重复发布 | 分别记录绝对次数和样本规模 | 观察值均为 0 |

这些数值是试验假设。分母为零标为无样本。报告同时给出分子、分母、等待时间、失败重试、每张合格工单的总 Token 和耗时。先与同类基线比较，再决定是否调整轮次和预算。合并、真实部署与业务验收单列。

## 交接模板

每次结束时把下面的记录交给下一个对话。GitHub 保存实际进度，跨对话先回读对应工单和 PR，避免多个执行者同时改写计划状态。

```text
卡号 / 对应 Issue / PR 链接
当前阶段与下一步可执行动作
执行基线 / 工作台版本 / 候选摘要 / PR 头
已批准编辑、新建和只读范围
逐项 AC 的操作、实际结果、证据位置、未覆盖部分
专项 / 全量 / CI / 独立复核 / 真实试用，各自结果
模型轮次、Token、耗时、工作台外接管及原因
已完成的外部操作、需先回读的操作、禁止重复的动作
剩余风险、恢复方法、下游可用接口和对应提交
```

## 技术参考

- **保留成果**　[Cline 快照](https://docs.cline.bot/core-workflows/checkpoints) 与 [Symphony 工作区规范](https://github.com/openai/symphony/blob/main/SPEC.md) 提供恢复与持续执行思路。souflow 采用独立工作区和经核验的候选内容。
- **定位源码**　[Aider 仓库地图](https://aider.chat/docs/repomap.html)、[排序实现](https://github.com/Aider-AI/aider/blob/main/aider/repomap.py)、[TypeScript Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API) 与 [Agentless](https://arxiv.org/abs/2407.01489) 支持先定位、再按预算读取。
- **反馈与修正**　[Aider 自动测试](https://aider.chat/docs/usage/lint-test.html)、[SWE-agent](https://arxiv.org/abs/2405.15793)、[Node 22 测试事件](https://nodejs.org/download/release/v22.17.1/docs/api/test.html) 和 [jscpd](https://github.com/kucherenko/jscpd) 用于设计受控检查与结构化反馈。
- **追溯验证结果**　[GitHub Checks](https://docs.github.com/en/rest/checks/runs)、[in-toto Statement](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) 与 [SLSA 验证摘要](https://slsa.dev/spec/v1.2/verification_summary) 用于参考提交、产物及验证者的关联方式。采用这些设计不代表已取得对应认证。

## 历史交接记录

以下保存 2026-12-13 至 12-14 的八批交接。各批的“最新进展”和“下一步”仅在记录当时有效。第八批之后的交付见[实际进度](automated-development-progress.md#第八批之后的交付)。

**最新进展**　R09 普通本机、设备和 PR 续修的测试证据关联均已合并。[PR #465](https://github.com/Dikkoo-s-Org/soulflow/pull/465) 随 [3a94cd6](https://github.com/Dikkoo-s-Org/soulflow/commit/3a94cd653c3caf97df3b00f4108f6ade1ac33a6f) 通过主干 CI，工作台与设备已升级。普通和集成续修已完成隔离回放，仍缺真实线上自动续修样本。

## 第八批交接 · R09 续修与集成版本 · 2026-12-14

**交付记录**　[工单 #464](https://github.com/Dikkoo-s-Org/soulflow/issues/464) → [PR #465](https://github.com/Dikkoo-s-Org/soulflow/pull/465)，提交 [cbd4653](https://github.com/Dikkoo-s-Org/soulflow/commit/cbd4653366d8f45564d180c013082553fb4bf3e8)，计划 v1，基线 [d07f15b](https://github.com/Dikkoo-s-Org/soulflow/commit/d07f15b7a2355ecd95646341d7821f97c37eca3f)。只覆盖 R09 第三部分第二张。不要重复派发或回填失败记录。

**真实试用**　工作台完成规划、选单、建单、源码复核和派发。设备运行约 12 分半，产出 8 个文件的补丁，质量检查失败，未生成 PR。独立接管核对补丁 SHA-256 `83250dd3c39f0428f518ae71b1ba4bf3eca962bbfb558da13e9cbbb854d04dc0`，在同一基线重建候选树 `c13d40c176196cd79a3c709f4971dde18f671a6b`。Docker 专项复现 92 项通过、5 项失败，旧适配器收到多余的续修参数。保留原候选再修改，最终只改获批的 12 个文件。按一次设备失败、一次独立接管统计。

**复核方式**　续修派发固定工单修订、认领、批准计划、文件、本轮授权和相应的修复工单。执行端在隔离检查前固定受检树，提交时核对普通父提交或集成双亲、合并树及测试摘要。工作台在推送前保存待确认头和独立凭据，响应丢失后只回读。提交、目标、授权或结果改变会使复核缓存失效。已合并历史保留，旧适配器缺目标版本时不计入新结果。未新增自动补验、重试、权限或数据迁移。

**隔离回放 · #453 与修复单 #455**　读取工作台备份，用历史补丁替代模型输出，实际执行 `createIssueDeveloper`、Docker 隔离检查、`commitChecked`、Git 校验及凭据序列化回读。回放所用生产源码与交付版逐文件一致，最后一次仅调整测试分组。未修改历史工单、PR 或数据库。

| 回放 | 原头 | 目标 | 唯一父提交 | 临时发布候选 | AC-1 / AC-2 | 换到后续头后 |
| --- | --- | --- | --- | --- | --- | --- |
| 普通续修 | `b308a9d` | `06df4bd` | `b308a9d` | `3fcc015` | 3 / 2 | 0 / 0 |
| 集成续修 | `b308a9d` | `f8b7749` | `1dc69d4` | `d86464e` | 3 / 2 | 0 / 0 |

两次实测各有 11 项测试结果，按 #453 的验收项过滤后各计 5 项。代码树均为 `c01a8b8902d8b6708473ade7845ac9fad72b3ddb`，与历史提交 `cc27d82` 一致。集成回放用临时空提交模拟目标前进，合并树与双亲均核对通过。逐项换头、更换目标、移除修复授权、替换摘要、改动通过列表，原凭据均失效。真实外部身份及 GitHub 发布尚未端到端试跑。重启、响应丢失和重复确认由派发夹具验证，未重复推送。

**交付核查**　最终树 `85b274db30b82b76f2b383c741519208fc5e5452`。Docker Node 22.17.1 专项 166 项通过，#464 的 AC-1、AC-2 分别有 4、2 个叶子测试。全量 `npm run check` 和 [GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49132913392) 均为 1,340 项通过、4 项跳过、0 项失败，另有 6 项 Python 测试通过。本地硬编码检查 0 处违规。GitHub 合并测试提交 `cef8925` 的双亲是 `d07f15b` 和 `cbd4653`，树与本地一致。独立 AI 复核发现的缓存、异步确认、末次回读和残缺凭据问题已修正，最终复核未发现阻塞。普通推送创建任务分支时 GitHub 提示账号自动豁免分支创建限制，未强推或修改规则。

**合并与升级**　维护者授权后按已复核的 `cbd4653` 合并为 [3a94cd6](https://github.com/Dikkoo-s-Org/soulflow/commit/3a94cd653c3caf97df3b00f4108f6ade1ac33a6f)，#464 已关闭。合并树与 PR 受检树一致。[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49181958624) 通过 1,340 项、跳过 4 项、失败 0 项，另有 6 项 Python 测试通过。工作台与设备空闲时先备份再升级。沿用地址、数据库和产物目录，回读 185 个对话、20 条请求、100 条派发记录与 2,279 个检查点，标识全部保留。原设备重新上线，#464 的用量记录仍可读。已清理本地及远端任务分支。飞书修订 32 已回读。

**当时的下一步**　先用 #458 核对缺证情形，仅在缺少当前版本的有效执行结果时补验。后续已由 [PR #467](https://github.com/Dikkoo-s-Org/soulflow/pull/467) 交付补验功能。

## 第七批交接 · R09 普通设备工单 · 2026-12-13

**交付记录**　[工单 #462](https://github.com/Dikkoo-s-Org/soulflow/issues/462) → [PR #463](https://github.com/Dikkoo-s-Org/soulflow/pull/463)，提交 [eaa1694](https://github.com/Dikkoo-s-Org/soulflow/commit/eaa169497fa38a3103cec7acc953f968ff0ae3de)，计划 v1，基线 [6949785](https://github.com/Dikkoo-s-Org/soulflow/commit/69497856e27901baba2db49856652356b7cbab03)。已合并为 [d07f15b](https://github.com/Dikkoo-s-Org/soulflow/commit/d07f15b7a2355ecd95646341d7821f97c37eca3f)。只处理普通设备工单。设备、主机及交付复核分别保留取证职责。

**真实试用**　工作台完成规划、选单、建单、源码复核及派发。设备生成 10 个文件的改动。首版误拦截只提供发布目标的旧适配器，发布测试超时后进程仍占用执行位超过 7 分钟。手动结束已超时的测试子进程，工作台按检查失败收尾。未清理失败记录，未自动发布。接管时核对失败候选 `86191c11`、补丁 `4c1128be` 和 10 个文件，独立分支补齐兼容性和回归测试。按一次设备失败、一次人工介入统计。

**验证方法**　`deviceRunReceipt` 关联设备尝试、改动摘要、受检树、父提交、最终提交和测试结果。重启恢复重新查询原尝试，不重做模型调用。缺证进入待核对。复核期间换尝试或换提交会使旧结论失效。已关闭旧单保留历史，常规轮询不为缺少新凭据而批量重审。设备离线时不靠历史记录补签通过。没有增加权限、自动补验或 PR 续修行为。

**隔离回放**　从 #449 的只读历史记录恢复原设备尝试和提交 `dd98d43`。主机重新检查 Git 树 `c52374c`，复核入口确认设备凭据，AC-1 和 AC-2 分别归属 2、5 项。改用 `dae751e` 后计数为零，替换尝试后凭据失效。在 #463 最终版本上另用原补丁代替模型输出，真实执行设备派发、Docker 隔离检查和主机复验，临时提交 `9208cb0` 与原树一致。重建设备池后仍能核对同一次尝试和 7 项测试。GitHub 发布和外部身份刷新使用替身，没有改写工作台或历史 PR。

**交付核查**　Docker Node 22.17.1 使用最终树 `eb48649a1575daf44fa88c9910a1eb26f8f48c5e`，10 个文件专项 223 项通过。全量 `npm run check` 和 [GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49127796395) 均为 1,333 项通过、4 项跳过、0 项失败，另有 6 项 Python 测试通过。专项与全量有重叠。GitHub 实测集成提交 `4dea787`、PR 头与本地受检树一致。独立 AI 复核发现的离线缺证、复核缓存及旧记录重审问题已修正，最终复核未发现阻塞。[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49128813106) 已通过，结果和 PR 一致。工作台与设备升级后回读 184 个对话、20 条请求及 2,265 个检查点，无标识丢失。#462 已关闭，工作台仍保留设备失败。已清理合并分支。飞书修订 31 已回读。普通推送创建任务分支时 GitHub 提示账号自动豁免了创建限制，未强推或修改规则。

**使用反馈**　中间版本的兼容回归也复现了发布测试超时后子进程仍未退出。建议后续单独验证超时后是否能回收子进程、释放设备执行位并保留失败证据。#462 未修改超时机制。若需回退，用 revert PR，先核查待发布工单，避免旧版本重新采用过期凭据。

## 第六批交接 · R09 交付复核 · 2026-12-13

[工单 #460](https://github.com/Dikkoo-s-Org/soulflow/issues/460) → [PR #461](https://github.com/Dikkoo-s-Org/soulflow/pull/461)。批准计划 v3，基线 [7f46071](https://github.com/Dikkoo-s-Org/soulflow/commit/7f46071a6484e749496bb47eed6c4bd12ed8a529)，独立接管提交 [76794cd](https://github.com/Dikkoo-s-Org/soulflow/commit/76794cde2a247e76b2ff35c9a7d8aba62692577b)。已合入 [6949785](https://github.com/Dikkoo-s-Org/soulflow/commit/69497856e27901baba2db49856652356b7cbab03)。#460 已关闭。 [主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49123776220) 通过 1,330 项、跳过 4 项。升级后 183 个对话、20 条请求的 ID 与 2,251 个检查点键均保留。飞书修订 30。

**试用结果**　工作台完成规划、源码复核、建单、认领和设备执行。在线设备生成 4 个源码文件的改动，隔离检查报 TS2304 和可选链警告，尚未提交测试。接管时只读校验失败候选 `af908dcb`、补丁 `7e6a21b1` 和各文件前后摘要，在独立工作区恢复，修正后补入第 5 个获批文件的测试。GitHub 已关联并合并 #461，工作台中的设备尝试仍记为开发或测试失败。保留这次真实失败，不能计为自动交付成功。

**改动与边界**　发布和复核复用 `verifyIssueRun`。复核以成员连接的原始仓库名重建授权，只取本单按依赖顺序排列的上游合并提交。保存前重查证据。旧数据仍可读，单有普通候选而缺凭据时排除本机结果。已确认的 PR 续修和人工复验保留原路径。设备及无候选无凭据的历史记录照旧，两类字段同时丢失时无法可靠判断来源。未增加远端接口、存储、重试次数或合并授权。若需回退，使用 revert PR，重新核对可能复用旧结论的待合并任务。

| 固定 PR 头的复核对照 | 7f46071 | 76794cd |
| --- | --- | --- |
| 有效凭据，随后重建复核服务 | 通过，1 次复核 | 通过，1 次复核 |
| 仅改候选文件内容摘要，保留原候选摘要字段 | 复用旧通过 | 旧结论失效，重核拦截，0 项 |
| 恢复完全相同的有效记录 | 通过 | 复用原通过，不增加调用 |
| 删除凭据、写入 null 或移除配套候选 | 各计入 1 项并通过 | 均拦截，0 项 |

**验证条件**　使用临时 Git 仓库、真实交付复核入口和队列，模拟 GitHub 与评审模型。专项 12 项通过，覆盖首轮、续修、跨工单整套移植、缺上游、连接切换、异步更换和历史兼容。两次工单读取、一次变更读取、一次 PR 回读。复核期间分别改变候选、凭据、批准或上游，过期结果写入均为零。用序列化回读和重建服务验证复用，未对运行中工作台注入测试记录。独立代码复核已核对两条验收项，不代表人工签收。

**版本证据**　Docker Node 22.17.1 全量 `npm run check` 通过 1,330 项，跳过 4 项，失败 0 项。专项与全量有重叠。硬编码检查无违规。PR 与 GitHub 集成提交 `0127fa4` 的树均为 `773b4b63d5a74102183db611e3c30579e545484b`。 [GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49123400113) 通过，1,330 项通过、0 项失败、4 项跳过，和本地结果一致。独立复核未发现阻塞。

**成本与权限**　共享 1,128,791，直接 243,951，22 条已记录，合计 1,372,742 tokens。首次编码前 1,172,086，详见 P04。未包括独立接管和复核。普通推送创建任务分支时 GitHub 提示账号自动豁免分支创建限制，未修改规则或使用强推。

## R09 第三部分 · 先设备，后 PR 续修

**执行范围**　第一张 [#462](https://github.com/Dikkoo-s-Org/soulflow/issues/462) 已随 #463 合并。第二张 [#464](https://github.com/Dikkoo-s-Org/soulflow/issues/464) 已随 #465 合并，细节见第八批。以下设计引用保留当时的代码版本。

**为什么先做设备**　工作台日常交付走设备路径。[设备执行器](https://github.com/Dikkoo-s-Org/soulflow/blob/69497856e27901baba2db49856652356b7cbab03/src/workbench/device/execute.mts#L105-L125) 已返回改动摘要。[主机](https://github.com/Dikkoo-s-Org/soulflow/blob/69497856e27901baba2db49856652356b7cbab03/src/execution/issue/deliver.mts#L292-L327) 已比对改动并独立验收。[接收函数](https://github.com/Dikkoo-s-Org/soulflow/blob/69497856e27901baba2db49856652356b7cbab03/src/execution/issue/remote-proposal.mts) 目前只返回输出与改动摘要。普通本机的候选采集明确排除了设备和 PR 续修，不能把两种来源直接套进本机凭据。

| 历史样本 | 工作台最近受检头 | 合并时 PR 头 | 用途 |
| --- | --- | --- | --- |
| [#442](https://github.com/Dikkoo-s-Org/soulflow/issues/442) → #444 | `2f72649` | `6e88f8d` | 设备首版与换头 |
| [#449](https://github.com/Dikkoo-s-Org/soulflow/issues/449) → #450 | `dd98d43` | `dae751e` | 设备首版与换头 |
| [#453](https://github.com/Dikkoo-s-Org/soulflow/issues/453) → #454 | `cc27d82` | `d2ff89f` | 自动续修完成后又换头 |
| [#457](https://github.com/Dikkoo-s-Org/soulflow/issues/457) → #458 | `9627d0f` | `8ff73dd` | 独立接管后换头 |
| [#460](https://github.com/Dikkoo-s-Org/soulflow/issues/460) → #461 | 设备失败，未产生受检头 | `76794cd` | 失败补丁不得充当成功凭据 |

以上来自工作台的只读历史快照。前四张设备回执都是 tested，后两张续修覆盖了最初受检头。样本用于设计反例，不能推断总体失败率，也不能假定换头前后文件树相同。

#### 第一张 · 设备测试结果与主机复验关联（#462 已合并）

**可交给 souflow 的需求**

> 同一张 GitHub 工单经已授权设备执行后，工作台应能把实际通过的验收测试追溯到本次设备尝试、主机复验的代码树和最终 PR 提交。优先复用现有设备回执、主机检查结果和复核观察版本。只保存必要引用，不保存完整补丁或模型输出到复核摘要。不新增重试或合并权限，不回填历史通过，不包含 PR 续修与自动补验。
>
> AC-1 正常设备交付中，核对仓库、工单修订、批准计划、派发尝试、执行基线、改动摘要，验证主机实际检查的树、最终提交父节点和检查结果。按文件和测试名归属到本单验收项。重启、重复回执不重复计数，也不重复执行模型或发布。使用一张真实设备工单展示从验收项到最终提交的证据。
>
> AC-2 用同一输入分别替换尝试、工单、改动、执行基线、受检树、检查结果或最终提交。失败、中断、孤立及过期凭据不得贡献通过。异步复核期间发生变化不得保存旧结果。换头即使文件树相同也不得借用原通过。旧记录仍可读取，本机和独立可信验证按原规则处理。

**实施提示**　从 `remoteProposal` 和设备池传递本次尝试标识，不能仅按工单查最后一条测试记录。核对 `testedPatch` 的恢复分支。沿用 `commitChecked`、`issueReviewRun` 和 `reviewObservation`，区分设备的改动摘要与主机测试结果摘要。复验前确认设备的改动能完整重建，复验后校验提交。发布前证据不足时进入待核对，复核时排除失效的本机或设备结果，独立证明另行核验。选单前区分改动文件和最多 4 项只读资料，超限先拆交付和复核，不允许直接截断。回归优先查 `tests/code-worker/receipts.test.mts`、`tests/worker/receipt-recovery.test.mts`、`tests/workbench/verification/review.test.mts`。

#### 第二张 · PR 续修和集成版本（#464 已合并）

- **AC-1**　复用 [续修派发](https://github.com/Dikkoo-s-Org/soulflow/blob/69497856e27901baba2db49856652356b7cbab03/src/workbench/issue/repair/dispatch.mts#L240-L264) 和 [集成检出](https://github.com/Dikkoo-s-Org/soulflow/blob/69497856e27901baba2db49856652356b7cbab03/src/execution/issue/deliver.mts#L118-L145)。区分续修前 PR 头、目标分支基线、可选集成树、打补丁后受检树及实际发布头。按对应修复工单和批准记录核对。仅当前续修头可使用本次新结果。覆盖普通续修、带集成的续修及重启回读。
- **AC-2**　复用 `tests/repair/continuation.test.mts` 的失败场景。模拟目标分支前进、外部推送、同树换头、重复回执、旧候选残留。历史可读，旧通过不再有效。缺少当前版本实测结果时明确交给 R10 补验。不得依赖修改 PR 描述、重写历史凭据或无关代码变更来恢复通过。

## 第五批交接 · R09 运行凭据和发布前核验 · 2026-12-13

[工单 #457](https://github.com/Dikkoo-s-Org/soulflow/issues/457) → [PR #458](https://github.com/Dikkoo-s-Org/soulflow/pull/458) → [续修 #459](https://github.com/Dikkoo-s-Org/soulflow/issues/459) → [独立修正 8ff73dd](https://github.com/Dikkoo-s-Org/soulflow/commit/8ff73ddd49acd8f96014d929ff537f29ae889668)。基线 `6198bfb`。已合入 [7f46071](https://github.com/Dikkoo-s-Org/soulflow/commit/7f46071a6484e749496bb47eed6c4bd12ed8a529)。主干检查通过 1,328 项，跳过 4 项。升级后核对 182 个对话、20 条请求，2,223 个检查点均保留。飞书修订 29。

- **交付内容**　普通本机工单完成首轮开发或续修后，`CheckedIssue.runReceipt` 记录本轮候选摘要、受检树、执行基线、最终头和检查结果摘要。复用原有候选的仓库、工单修订、批准计划和范围绑定。仅实际生成候选且提交核验通过的路径产生新凭据。旧记录沿用原逻辑。该摘要用于一致性检查，不能证明检查记录由第三方签名。
- **真实试用**　设备产生首版 `2cdaadc`，主机复验并创建草稿。工作台发现续修验证分支未执行，沿 #459 更新到 `9627d0f`。复核继续指出并发授权和历史续修的证明不足。独立接管保留原 PR，复用既有设备池测试接口，去掉额外生产参数，补齐上游、设备、工单正文、关停与刷新对照。
- **固定输入回放**　在临时仓库、模拟发布、真实 Docker 检查下，旧主干与第一版分别运行原测试场景。仅变动待发布记录的 Node 版本，主干仍发布 1 次，第一版进入待核对并发布 0 次，原记录均可发布。第一版在 Git 读取期间遭遇无变化刷新或关停会误入待核对，独立修改后刷新仍发布 1 次，关停保留待发布记录且发布 0 次。
- **最终验证**　受检树 `03b8c01fb844f4c81471b3932e63f88354f7882e`。Docker Node 22.17.1 中 `npm run check` 通过 1,328 项，失败 0 项，跳过 4 项。专项 74 项通过，按文件及叶子名去重后 AC-1 关联 5 项、AC-2 关联 29 项。硬编码检查无违规。Mac 中途全量运行出现后台补单失败，另有并发专项超时。最终两份相关文件串行重跑 94 项通过，原因未定。以上检查有重叠。
- **适用边界**　设备分发输出在回归测试中使用替身，实际工单开发由在线设备完成。新凭据专用于普通本机候选，不给设备及 PR 续修补写。当前更换 PR 头仍须取得新证据。工作台回执与独立审查分开留存，不修改工作台数据库，不以旧头替代新头。
- **换版回执**　工作台复核 `a6a5bede` 的实现通过，需求因 0 + 0 项测试被拦截。独立复核 `af658ef0` 使用同一提交、同一合并基线和实际检查记录，匹配 5 + 29 项，两项需求和实现均通过。工作台仍保留拦截，不要为补证重复改码。[GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49119661178) 通过 1,328 项，失败 0 项，跳过 4 项。集成提交 `bea052a` 与本次 PR 文件树一致。
- **用量**　19 条工作台回执，未缺失。共享 600,514、工单直接使用 868,645，共 1,469,159 tokens。首次编码前含源码复核共 646,804。补丁重试 412,229，需进一步分析失败原因。此处不含独立接管和独立复核，不作为费用或稳定成功率结论。
- **工程边界**　五个获批文件。现有交付测试文件增长到 763 行。为保留端到端夹具，本轮复用该文件。继续新增大量场景前，建议把准备仓库与 Git 暂停工具提取到同级测试夹具目录。恢复使用原权限、重试次数与检查标准。回退时沿 revert PR 撤销，历史记录保留，旧版无法校验本次新增凭据，待发布任务须先核对。

### R09 第二部分 · 实施前的对照与验收要求

基线 `7f46071`。独立夹具使用临时 Git 仓库、模拟 GitHub 和评审模型，经过真实复核队列。保持 PR 头及摘要字段不变，只改候选文件内容摘要，仍复用旧通过。删除凭据或写入 null 后虽重新复核，仍关联 1 项并通过。凭据孤立也可命中旧通过。修复后需按相同输入重放。

1. 复用 `src/workbench/issue/pull-review.mts`、`validation-evidence.mts` 和 `reviews.mts`，让新凭据、候选和当前认领共同决定证据是否可用。已有 `reviewObservation` 含同头 checked，需验证候选变化即使没有换头也能使旧复核失效。`auto-merge.mts` 继续消费同一份当前复核。
2. 保留历史记录可读、设备和 PR 续修的既有独立路径。缺失、过期、已运行但未归属、真正缺少断言要能区分。变更版本只能使用该版本的可信新结果。不得把测试命令成功或人工修改 PR 正文当成自动验收。
3. 使用 `tests/github/delivery/scoped-validation.test.mts` 和 `tests/workbench/verification/review.test.mts` 等现有夹具验证同头同候选、同头换候选、错工单、重启、重复、同树换头。工作台自动续修 #453 和外部更新 #457 提供正反样本。
4. #458 的换头样本中，工作台手里没有新提交的受信运行结果。R09 负责准确定位缺证和绑定新结果。仅缺执行时由 R10 对固定版本进行受控补验，不能通过改写 SQLite、挪用旧结果或创建无关代码变更通关。

## 第四批交接 · R05 新增重复代码定位 · 2026-12-13

[工单 #451](https://github.com/Dikkoo-s-Org/soulflow/issues/451) → [已合并 #452](https://github.com/Dikkoo-s-Org/soulflow/pull/452) · [提交 0503e4e](https://github.com/Dikkoo-s-Org/soulflow/commit/0503e4e738b734fccc688be9d0d694724282bad5) · 基线 `a4e2df6`。本次改动涉及 `scripts/`，超出工作台普通工单的可编辑路径，由 Codex 在独立分支接管。未扩大工作台权限，未改动 #412 的历史回执。

[合并提交 06df4bd](https://github.com/Dikkoo-s-Org/soulflow/commit/06df4bdbacb46af843f70de50a4eef21924512db) 的[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49112736497) 通过 1,261 项、失败 0 项、跳过 4 项。#451 已关闭。工作台和本机执行设备空闲后备份并升级至该版本。180 个对话、20 个请求的标识一致，2,171 个检查点无缺失。飞书修订 27 已回读。

- **检查来源**　实测仓库锁定的 jscpd 5.4.3。使用[查重基准](https://jscpd.dev/guides/baseline)与同次运行的 JSON 报告，只接收 `isNew` 为真的位置，原始片段随临时目录清理。两端分别核对工单授权，隐藏一端时用 `?` 代替并标记诊断不完整。报告缺失、混合、损坏或超限不改变失败结果。
- **回放依据**　从 [#412](https://github.com/Dikkoo-s-Org/soulflow/issues/412) 的只读工作台记录取得固定基线 `caffa2750` 及两份候选，核对每份补丁和四个文件的前后摘要。原回执均只有质量检查退出码 1。临时加入本次质量脚本，第一份候选 `bdd7812f` 在 Docker 运行本机交付检查，第二份 `631305d3` 在 Docker 运行设备使用的检查入口。
- **回放结果**　两次仍以 1 退出，均返回 `src/execution/code-worker/pool.mts:106-113 JSCPD:NEW src/execution/code-worker/pool.mts:107-114`。位置属于当时的候选，不能按当前主干行号直接修改。没有重派 #412，尚无升级后的在线设备回传或模型自动修复成功样本。
- **独立复核**　修正混合非空断言报告被误采信和另一端为未授权扩展名时合法位置被漏掉的问题。复核通过。设备池越界拒绝、重启读取、重试模型输入由测试覆盖。重试输入在任务入口截获，未新建模型会话。

- **验证**　[GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49112252915) 在同一文件树 `6dca00dd` 上通过 1,261 项，失败 0 项，跳过 4 项。串行专项 47 项通过。本机首次全量测试通过 1,260 项，跳过 4 项，本机与设备模式切换用例超时 1 项。该用例在 CI、串行专项和随后连续三次独立运行中均通过。没有调整超时，仍保留并行稳定性风险。

### R05 第二部分 · TypeScript 与 Biome 的授权范围

- 实际工具样例使用 TypeScript 5.9.3 与 Biome 2.6.8，分别提取到 `src/example.mts:1:14 TS2322` 与 `src/example.mts:1:35 BIOME:warning:lint/correctness/noUnusedVariables`，未保留源码。
- **修复前复现**　在 `0503e4e` 调用 `diagnoseIsolationFailure` 时，只批准 `src/approved.mts`，分别注入 `src/other.mts(1,3): error TS2322: sample` 和 `SOUFLOW_DIAGNOSTIC src/other.mts:2:5 BIOME:warning:lint/correctness/noUnusedVariables`。两次均返回了范围外路径。当时 #452 只约束新增查重诊断。

[工单 #453](https://github.com/Dikkoo-s-Org/soulflow/issues/453) → [已合并 #454](https://github.com/Dikkoo-s-Org/soulflow/pull/454) → [复核续修 #455](https://github.com/Dikkoo-s-Org/soulflow/issues/455) → [同一 PR 的新提交 cc27d82](https://github.com/Dikkoo-s-Org/soulflow/commit/cc27d827766e05d47c23b93404ea7a110736acf4)。基线 `06df4bd`。保留原单与回执，不重复派发。

- **使用效果**　TypeScript 和 Biome 的诊断先核对获批的修改与新建路径，再计入数量上限。只读参考和范围外位置不进入新回执。混合报告保留合法位置并标记不完整。旧回执可解析，设备写入与本机重试时仍会拒绝越界位置。
- **真实试用**　工作台生成 `b308a9d` 后，[首次 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49114133664) 通过。实现复核发现缺少真实重试入口测试。确认续修后，工作台只改测试文件，第一次遇到 TS2352、TS2741，保留候选并自动纠正一次，更新原 PR。全程未人工改码，未扩大授权。
- **同步主干前验证**　[续修 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49114882157) 通过 1,267 项，失败 0 项，跳过 4 项。工作台自动关联新提交的 22 项专项检查，其中 AC-1、AC-2 各关联 3 项。实现、需求和独立复核通过，未人工补证。另跑 83 项回归全过，各组有重叠。
- **验证边界**　同一组 12 个范围校验用例，主干通过 2 个，草稿通过 12 个。真实 Docker 混合失败回放使用固定模型输出、临时仓库和内存检查点。未在线制造跨设备越界失败，未验证该场景的 SQLite 重启恢复。
- **用量**　18 条回执合计 1,010,429 tokens，共享部分 642,307 仅计一次，工单直接使用 368,122。首次编码前含源码复核共 738,499，占 73.1%。后续可对照直接选单路径，核对两次批次复核的触发原因。单次样本不能估算可节省额度。

### R05 合并与换版对照

- 同步 #456 后，主干只引入工程规范变化，PR 头变为 [d2ff89f](https://github.com/Dikkoo-s-Org/soulflow/commit/d2ff89fe8b78ca5832ed752f885134d48a4d1b04)。工作台对新版本复核时，旧的 3 + 3 项不再计数，回执 `0ddad3a6` 因 0 + 0 项而阻塞。未改历史回执。
- 针对新提交单独重跑两份文件共 22 项，对照[新版本 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49115744084) 的实际集成树和 PR 文件树，二者均为 `3f0d2dd0`。独立复核 `a33e3cd1` 恢复到各 3 项，实现与需求通过。这次属于自动续修、接管合并。本机全量 1,265 项通过，2 项失败，4 项跳过。Git 发布和多仓检出相关文件串行重跑 6 项通过，原因未定。
- [合并提交 6198bfb](https://github.com/Dikkoo-s-Org/soulflow/commit/6198bfbcd3c1075f2f887d4827c13084066a941a) 的[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49116134249) 通过 1,267 项，失败 0 项，跳过 4 项。工作台及本机设备已升级，181 个对话、20 个请求和 2,196 个检查点无缺失。飞书修订 28 已回读。#453 已关闭，#455 尚无工作台当前版本的通过回执。

## 第三批交接 · 2026-12-13

[最终主干 a4e2df6](https://github.com/Dikkoo-s-Org/soulflow/commit/a4e2df6c55e94cdf7043ad028e41f97308db3c87) 的[全量检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49110714315) 通过 1,257 项，失败 0 项，跳过 4 项。工作台和本机设备已升级，180 个对话和 20 个请求的标识一致，2,171 个检查点无缺失。飞书修订 26 已回读。

### R04 · [#447](https://github.com/Dikkoo-s-Org/soulflow/issues/447) → [#448](https://github.com/Dikkoo-s-Org/soulflow/pull/448)

- 本机含获批新建文件的场景由 Codex 在隔离分支实现。首轮质量检查明确失败后，原有的一次重试从候选内容继续。重启后核对父子摘要、授权、原始提交和受检树，执行结果不明时停止。
- [提交 940ade1](https://github.com/Dikkoo-s-Org/soulflow/commit/940ade11fbca3a2fdab16f47e60373baea266073) 的[GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49108998068) 通过 1,250 项，跳过 4 项。本机全量通过 1,247 项，失败 3 项，跳过 4 项。相关 4 个文件串行重跑 13 项通过，保留并发等待稳定性风险。
- 两次受控试验均用固定输出制造首轮错误。清理源码、重启调度器后，真实 Codex 在第二轮仅替换 JSON 中一个值，真实 Docker 检查通过。源码修改和另一个新文件保留。模拟发布仅一次，Git 树一致。最终试验第二轮模型用量 18,380 个 token。GitHub API 由夹具模拟，尚未计为普通线上工单自动续修。
- 已合并至 [27e1e98](https://github.com/Dikkoo-s-Org/soulflow/commit/27e1e989ff06de3741a8a8a39d7450c76b8e3cfa)，[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49110381220) 通过 1,250 项，跳过 4 项。真实工作台仍使用设备执行，设备自动续修需要独立验证与授权。

### P03 第一部分 · [#449](https://github.com/Dikkoo-s-Org/soulflow/issues/449) → [#450](https://github.com/Dikkoo-s-Org/soulflow/pull/450)

- 真实工作台自动建单、设备开发、主机复验、草稿发布、实现与需求复核均完成。工作台运行 `148df02`，规划固定在 `6254afd`。三个获批文件在这两版之间没有变化。
- [提交 dd98d43](https://github.com/Dikkoo-s-Org/soulflow/commit/dd98d43e87bc6a98859f6adf128d5a17adcbaa7e) 的 14 项专项通过。工作台自动将 2 项测试归属 AC-1、5 项归属 AC-2，复核包 `2dd53c8e` 通过，未人工补证。[GitHub CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49109837113) 通过 1,249 项，跳过 4 项。
- 测试模拟 GitHub 清单查询与正文读取失败。正文不全时整轮停止，避免用残缺候选选单。连接恢复后用原计划重试，成员授权前没有认领。尚未定位历史选单失败的实际原因。P03 其余阶段诊断、重启回读和重复失败提示仍待验证。
- 同步 #448 后，#450 的[新提交 dae751e](https://github.com/Dikkoo-s-Org/soulflow/commit/dae751ec7c4329299b66077eee02d51f5979836a) 与此前通过 35 项组合测试的文件树 `11591c07` 一致。工作台因缺少新提交的证据拦截（`af7a122d`）。保留该记录，独立重跑 14 项专项、硬编码和类型检查，并核对[完整 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49110391377) 的文件树。实现和需求复核均通过（`e5f4b32b`，AC-1 两项、AC-2 五项），按维护者授权合并。该单计为接管合并。

| #449 工作台阶段 | 计入方式 | token |
| --- | --- | ---: |
| 五段规划 | 对话共享 | 399,387 |
| 候选选单 | 对话共享 | 50,313 |
| 拆单 | 对话共享 | 48,956 |
| 批次复核两次 | 对话共享 | 127,249 |
| 逐单源码复核 | 工单直接 | 37,461 |
| 设备开发 | 工单直接 | 40,489 |
| 实现复核 | 工单直接 | 27,896 |
| 需求复核 | 工单直接 | 29,850 |
| 原草稿阶段合计 | 13 条记录，无缺失 | 761,601 |

原草稿共享 625,905 个 token，占 82.2%。直接用量 135,696 个。共享用量仅计一次，推理输出已包含在总量中。换版后独立复核另计 57,718 个 token，未将工作台换版后自动复核用量计入原草稿。两次批次复核的必要性应先核对输入和结果，单个样本不足以估算节省幅度。

## 五份草稿合并回执 · 2026-12-13

五份 PR 依次同步当时的最新主干，通过 GitHub 必需检查后按复核的头提交合并。关联工单均已关闭。下表按合并顺序列出，各列可直接查看对应代码与检查。

| 工单与 PR | 交付内容 | 草稿提交 | 最终复核 | 合并提交 | 检查 |
| --- | --- | --- | --- | --- | --- |
| [#435](https://github.com/Dikkoo-s-Org/soulflow/issues/435) → [#437](https://github.com/Dikkoo-s-Org/soulflow/pull/437) | 生成工单测试标记 | [c1033f89](https://github.com/Dikkoo-s-Org/soulflow/commit/c1033f8959c3fed1d2ef35ea5881ed42c13f23f3) | [b95f76ec](https://github.com/Dikkoo-s-Org/soulflow/commit/b95f76ec704834f6313cdbbe55f29e4aeac8d758) | [f9ec4f74](https://github.com/Dikkoo-s-Org/soulflow/commit/f9ec4f7463044b0aca429e19f3332dd3eb76b30c) | [PR 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106126420/job/151055027796) · [主干通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106387063) |
| [#436](https://github.com/Dikkoo-s-Org/soulflow/issues/436) → [#438](https://github.com/Dikkoo-s-Org/soulflow/pull/438) | 核对测试归属和历史证据 | [7766439c](https://github.com/Dikkoo-s-Org/soulflow/commit/7766439c4e0e1ff8afbec8c74a898ce274f08895) | [7a527453](https://github.com/Dikkoo-s-Org/soulflow/commit/7a5274535ec280dce9c81236af39ee7c14587b41) | [8d079417](https://github.com/Dikkoo-s-Org/soulflow/commit/8d079417643e09aeef936d98f02f4fa40b0fb0e0) | [PR 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106395116/job/151055892226) · [主干通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106598904) |
| [#440](https://github.com/Dikkoo-s-Org/soulflow/issues/440) → [#443](https://github.com/Dikkoo-s-Org/soulflow/pull/443) | 保存并校验失败候选 | [56849f06](https://github.com/Dikkoo-s-Org/soulflow/commit/56849f0603a501d714c1f11952719e557c555ad8) | [9ac5a537](https://github.com/Dikkoo-s-Org/soulflow/commit/9ac5a537630428adc2c4473f5507eb5fabfd3d96) | [53453167](https://github.com/Dikkoo-s-Org/soulflow/commit/534531670ba0128fc835177bf3e958986241f1ee) | [PR 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106608854/job/151056580631) · [主干通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106765733) |
| [#445](https://github.com/Dikkoo-s-Org/soulflow/issues/445) → [#446](https://github.com/Dikkoo-s-Org/soulflow/pull/446) | 区分合并前验证和后续签收 | [562b1162](https://github.com/Dikkoo-s-Org/soulflow/commit/562b11627c2c1c4c661db8c76a40fdf93cacd288) | [9bdd069d](https://github.com/Dikkoo-s-Org/soulflow/commit/9bdd069d502b44daceade7d3178f65724a07951d) | [5436c9cb](https://github.com/Dikkoo-s-Org/soulflow/commit/5436c9cb4f949ab5ef438bd8f094605022acf593) | [PR 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106772682/job/151057110992) · [主干通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49106982183) |
| [#442](https://github.com/Dikkoo-s-Org/soulflow/issues/442) → [#444](https://github.com/Dikkoo-s-Org/soulflow/pull/444) | 提示规划字段长度并验证边界 | [2f72649b](https://github.com/Dikkoo-s-Org/soulflow/commit/2f72649bf573a7fcb066269dd4292f3728f748e8) | [6e88f8d9](https://github.com/Dikkoo-s-Org/soulflow/commit/6e88f8d95624cc934fa8377921e3710704dae72f) | [148df020](https://github.com/Dikkoo-s-Org/soulflow/commit/148df020a9c43076c54e83cee696363faef5e625) | [PR 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49107036188/job/151057907311) · [主干通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49107335697) |

### 真实试用与接管

- #444 由工作台交付草稿。同步主干后，接管者只给两组叶子测试加上验收项和工单号，未改断言。新提交 `6e88f8d` 的 37 项专项全部通过，其中 AC-1 归属 5 项、AC-2 归属 10 项。硬编码检查通过。
- 工作台在新提交上未收到匹配的运行记录，仍拦截两项需求。独立只读复核先识别出缺少全量证明，随后补入同一文件树的 GitHub CI 实测结果和跳过原因，实现、AC-1、AC-2 均通过。证据包为 `0488efa7eab28338eb958aeea1a1c29ffc59b58fd99248e6ab4ff632ca61d0a7`。本次由维护者授权合并，未改写工作台回执，未计作全自动交付成功。
- 最终提交的本地和 PR 全量检查均为 1,242 项通过，0 项失败，4 项跳过。3 项需要原生 Codex 测试开关，1 项需要特定 Git 历史。旧基线预检时一项 Git 续修测试失败，单独重跑和最终全量均通过，暂未确认偶发原因。
- 工作台和开发设备在主干 CI 通过、无运行任务时备份升级至 `148df02`。回读 180 个对话和 21 个请求，2,164 个原检查点均在，设备在线可用。
- R09 回归样本选 #444。更新 PR 后，需按新头提交、文件树和实际执行证明重新关联测试。禁止把旧头的通过记录迁到新提交。R03 已支持候选重建，真实模型能否续修仍由 R04 验证。

## 第二批交接 · 2026-12-13

| 任务 | 本次交付 | 接续条件 |
| --- | --- | --- |
| R03 候选保存 | [#440](https://github.com/Dikkoo-s-Org/soulflow/issues/440) → [#443](https://github.com/Dikkoo-s-Org/soulflow/pull/443) · `56849f0`。49 项专项通过。SQLite 关闭重开、删除原隔离源码后，能用原补丁与同基线新检出重建纯修改及混合候选 | 已有受控重建能力。原 `changes.patch` 必须保留。R04 负责让模型实际从恢复的代码继续 |
| P01 规划字段预算 | 工作台 [#442](https://github.com/Dikkoo-s-Org/soulflow/issues/442) → [#444](https://github.com/Dikkoo-s-Org/soulflow/pull/444) · `2f72649`。自动完成五段规划、选单、新建工单、设备编码与草稿交付，37 项专项通过 | 工作台需求复核仍拦截 AC-2。旧回执不自动作废。不用无关改码取得合并后才有的证据 |
| P02 区分产品验证与后续交付 | [#445](https://github.com/Dikkoo-s-Org/soulflow/issues/445) → [#446](https://github.com/Dikkoo-s-Org/soulflow/pull/446) · `562b116`。同一份 #444 证据包仅重跑需求侧，两项通过。缺真实集成证明的反例仍被拦截 | 本地回放不产生正式审批。保留 CI、授权和验收门槛。后续拆单也应避免给产品验收项附上交付收尾步骤 |

**集成历史。** #444 原基线缺少 #437 和 #438。按严格规则，原两组测试归属均为 0。补齐两处名称并重新验证后，实际归属为 5 和 10，详见上方回执。

**R04 接口。** 按原批准身份、轮次与 `failure.issueCandidateDigest` 定位 `issueCandidates` 中的唯一记录。使用 [readIssueCandidate](https://github.com/Dikkoo-s-Org/soulflow/blob/56849f0603a501d714c1f11952719e557c555ad8/src/execution/candidate/issue.mts) 在同基线新检出读取校验后的文件内容。重新核对当前创建许可、占用、模式、修订和工单状态。完整代码不进入公开回执。不能复用旧的“只修改”快照语义表示创建。只有候选引用与失败确实对应时才续修，已换版、目录丢失或权限不符则停下核对。

### 规划可靠性与成本控制

P01 和 P02 覆盖输入提示与复核的两个已知问题。以下两张为独立后续任务，先以测量为主。暂不改变模型、授权、验收或重试上限。

#### P03 · 区分选单失败阶段，避免无依据重跑

- AC-1 在候选清单查询、候选正文读取、冻结文件目录、选单模型调用、输出解析与质量复核分别模拟失败。工单内部记录发生阶段及受控错误分类。保留覆盖不足、资料缺失及原有可操作诊断，不把外部异常原文、路径、凭据或正文带入公开摘要。
- AC-2 重启回读旧记录和新版记录，缺少历史字段时标为未知。选单失败只重做现有选单入口，核对已完成的五份规划产物没有重新生成，不能重复建单。已批准、已发布和冻结资料变化仍按原规则处理。
- AC-3 同样失败重复出现时展示核对依据和下一步。无模型用量回执记为未知，不能推断模型从未调用。先查 `src/workbench/issue/dispatch.mts` 的 suggest、`src/planning/conversation/delivery-loop.mts`、`src/planning/github-selection.mts` 和 `src/workbench/conversation/delivery.mts` 的异常映射。

#### P04 · 按阶段核算规划用量

- AC-1 复用 `src/workbench/issue/usage.mts` 的直接和共享用量，逐段留存输入、缓存输入、输出、缺失与重试。跨工单共享的会话按原标识去重。未缓存输入按输入减缓存输入计算，不能再把推理输出加到总量。
- AC-2 固定同一需求、仓库版本、模型、候选、必要文件、授权和验收，单独改变上下文选取策略。比较完整规划次数、未缓存输入、输出量、耗时和合格交付。材料截断不能漏掉真实前置、验收编号或文件范围。
- AC-3 用重复样本证实节省后再讨论硬预算。实际 #442 记录 720,191 个 token，其中共享 590,681、直接 129,510。五段规划合计 435,760，其中未缓存输入 432,165。旧流程 950ba0 五段规划总量 1,795,231，未缓存输入 384,668。任务与缓存条件不同，未证明费用下降。

**#464 规划与执行**　计划 v1 用 4 份只读资料。五段规划 689,598，选单 51,323，草稿 50,511，批次复核 66,835，共享共 858,267。源码复核 84,083，设备开发 103,511，直接共 187,594。10 条回执均有用量，合计 1,045,861 tokens。首次编码前 942,350，含未缓存输入 626,412、缓存输入 304,512、输出 11,426。未含独立接管和复核。下次优先检查规划各段是否反复输入同一份材料，同时保留选单、源码复核和验收门槛。单个工单的 tokens 不能等同于结算费用。

**#462 规划与执行**　计划 v1 用 4 份只读资料，选单和源码复核各 1 次。五段规划 384,559，选单 51,324，草稿 50,379，批次复核 66,689，共享共 552,951。源码复核 83,626，设备开发 104,741，直接共 188,367。10 条回执均有用量，合计 741,318 tokens，首次编码前 636,577。未含独立接管和复核。与 #460 的任务范围和缓存不同，不能据此认定节省费用。

**#460 首次编码前的对照**　基线 `7f46071`。首版来源判断缺少执行器依据，第二版把执行器列为必读但实际资料未包含，第三版明确可直接采用的固定源码结论并保留 4 个只读路径，复核通过。未创建重复工单。工单模型 [draft.mts](https://github.com/Dikkoo-s-Org/soulflow/blob/7f46071a6484e749496bb47eed6c4bd12ed8a529/src/planning/tickets/draft.mts#L131) 单张最多 4 份只读资料。建议在规划前先清点必读文件数量，超限则明确哪些结论已由维护者核实、哪些需拆到前置工单，禁止静默截断。

| 工作台阶段 | 次数 | 总 tokens |
| --- | ---: | ---: |
| 五段规划 | 5 | 341,905 |
| 选单 | 3 | 152,155 |
| 拟单 | 4 | 201,260 |
| 共享源码复核 | 4 | 173,316 |
| 批次复核 | 4 | 260,155 |
| 本单直接源码复核 | 1 | 43,295 |

共 21 条回执，输入 1,148,451，含缓存 17,920，未缓存 1,130,531，输出 23,635，合计 1,172,086。首次编码前的成本以选单和多次复核为主。未做固定输入的对照试验，无法把全部额外消耗归因于路径上限。以上已计入本单总量，切勿重复相加。

## 第一批交接 · 2026-12-13

两份草稿的 [#437 检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49100241015) 和 [#438 检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49100621135) 是首次试跑记录，现均已合并。另见[试用进度](automated-development-progress.md)与[技术参考](#技术参考)。

| 任务 | 已取得的证据 | 仍需验证 |
| --- | --- | --- |
| R01 生成端 | [#435](https://github.com/Dikkoo-s-Org/soulflow/issues/435) → [PR #437](https://github.com/Dikkoo-s-Org/soulflow/pull/437)，本机和设备请求都包含当前工单号，4 项测试通过 | 真实模型是否按提示为叶子用例命名 |
| R01 复核端 | [#436](https://github.com/Dikkoo-s-Org/soulflow/issues/436) → [PR #438](https://github.com/Dikkoo-s-Org/soulflow/pull/438)，固定回答下，5 组样本只有正确工单、提交和验收项通过。旧通过留作历史，待确认的受管续修允许显式补审 | 用实际任务验证，留意旧回执补审量及更新 PR 后的证据关联 |
| R02 | [PR #431](https://github.com/Dikkoo-s-Org/soulflow/pull/431) 已合入，头提交 `aef546a` 的 25 项专项回归通过 | 真实重试是否收到可信诊断并修好，避免重复建单 |
| R03 | 临时 Git 仓库中，原快照能读纯修改。加入获批新文件后，新建树可生成，旧快照仍拒绝混合补丁。相关 25 项现有测试通过 | 先补混合补丁和清理后重建的失败测试。保留原有只修改文件的入口，单独校验创建权限与基线不存在 |

**真实工作台试用。** 在 `1bf46ba` 上，生成端流程 `950ba0` 完成五段规划后选单失败，重试一次仍失败，根因未定。复核端流程 `543d66` 在开发文档阶段遇到 `output-too-long`。两条流程都没进入自动编码。9 条规划回执合计 4,113,473 个 token，其中缓存输入 3,376,000 个，未计无回执步骤和接管成本。两份 R01 草稿由 Codex 接管。勿重新批准旧流程生成重复工单。

**原定试用的调整。** 工作台设备模式不能执行 R03 需要的获批新建文件路径。改用 P01 进行真实试用，R03 由 Codex 接续。详见第二批交接。
