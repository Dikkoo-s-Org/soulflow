# 自动开发可靠性进度

[路线图与验收条件](automated-development-reliability-plan.md) · [效果报告](acceptance/automated-development-results.md) · [前八批交接记录](automated-development-reliability-plan.md#历史交接记录)

## 2026-12-28 单次请求只讨论

#658 在原输入框增加可选的[只讨论](requirements-workflow.md#从自然语言目标到工单)。开发指令也可能是讨论素材，因此由服务端按提交时的选择限制本次流程。普通委托仍可直接发送。两种模式恢复时均核对原提交。第二轮复核后补齐标记、需求来源和脱敏审计文本校验。[专项验证](acceptance/automated-development-results.md#只讨论与普通委托)通过，待本次修复后的全检和独立复审，尚未发布。

## 2026-12-22 收窄自研范围

[#655](https://github.com/Dikkoo-s-Org/soulflow/issues/655) 按[实际交付缺口](long-term-development-plan.md#旧计划逐项取舍)调整八阶段计划。现有入口、数据和在途恢复路径不变，取消通用调度与研究评分器排期。下一份图文先直接使用 Codex 和专业工具。未增加真实开发原单。

## 2026-12-22 开始个人内容运营

原生 Codex 直接开发 [#653](https://github.com/Dikkoo-s-Org/soulflow/issues/653)，[口述到文章](acceptance/content/README.md)复用工作台已有的只读会话与共享执行位。开发过程与产品内的成稿调用分别记录。第四阶段继续验收，真实开发原单数不变。

## 2026-12-22 归档轮询的偶发失败

原生 Codex 直接维护 [#618](https://github.com/Dikkoo-s-Org/soulflow/issues/618)。[受控回放](acceptance/automated-development-results.md#归档轮询的偶发失败)复现了临时响应副本被回收后原正文不可读。改由页面单次读取，测试从页面核对身份和答案。工作台运行逻辑不变。这次维护没有跨任务依赖，仍需用新业务目标验证协调收益。

## 2026-12-22 下一项先由 Codex 直接交付

[#650](https://github.com/Dikkoo-s-Org/soulflow/issues/650) 调整维护方式与验证顺序，未改变工作台运行行为。[直接交付对照](automated-development-reliability-plan.md#原生-codex-直接交付对照)尚未启动。下一项从新委托开始记录人工协调与接手，无需再派发 #620 或 #645。

## 2026-12-22 按验收起草与修订恢复

外部 Codex 完成 [#648](https://github.com/Dikkoo-s-Org/soulflow/issues/648) 和 [#647](https://github.com/Dikkoo-s-Org/soulflow/issues/647)。正式开发按缺口补齐需求和技术取舍，只在准备可执行批次时拆单。修订中断可复用仍有效的阻断意见。[隔离对照](acceptance/automated-development-results.md#从验收直接起草)未增加真实原单。下一张新目标观察准备耗时、实际用量、批次规模和首次通过率。

## 2026-12-22 原对话查看进展与接手

[#645](https://github.com/Dikkoo-s-Org/soulflow/issues/645) 复用当前授权快照，区分领取、开工、合并和整体验收，按工单显示实施及接手记录。工作台在建单前停止，外部 Codex 接手开发。[实测记录](acceptance/automated-development-results.md#原对话进度与接手)区分准备成本和实施结果。下一步优先避免同一目标重复拆单，并让未完成的修订可恢复。

## 2026-12-22 单机直接调度原生 Codex

外部 Codex 实现 [#643](https://github.com/Dikkoo-s-Org/soulflow/issues/643)。[两组 Astra 对照](acceptance/native-codex.md#单机与设备的同任务对照)验证 GitHub 开发入口可复用本机队列、隔离工具和收件箱，主机独立验收后生成与设备路径相同的文件树。GitHub API 为替身，未重派 #620。真实原单仍为 12/30。下一项用新需求核对实际认领、开发反馈、复核与交付，区分工作台自主完成与外部接手。

## 2026-12-22 原生开发会话让位与续做

外部 Codex 开发 [#641](https://github.com/Dikkoo-s-Org/soulflow/issues/641)。[两次真机隔离实验](acceptance/native-codex.md#单执行位协调两个原生开发会话)中，Souflow 用一个执行位启动两条独立原生线程，等待时补位，取得已知答案后原线程完成修改。普通设备入口保持原样。下一步用需要真实依赖结果的任务验证协调收益和中断恢复。未重派 #620，真实原单仍为 12/30。

## 2026-12-22 固定预算下的源码补查

[#636](https://github.com/Dikkoo-s-Org/soulflow/pull/636) 已合入，工作台升级至 `b9cc282c`。外部 Codex 处理 [#637](https://github.com/Dikkoo-s-Org/soulflow/issues/637)，[同版回放](acceptance/automated-development-results.md#源码补查对照)发现只沿导入链会漏掉独立入口。辅助路径有调用名佐证时改善明显，无提示时仍缺两个接口。下一步用未参与调参的任务核对答案和证据，#500 保持开放。未重派 #620，真实原单仍为 12/30。

## 2026-12-22 企业经验与个人记忆

外部 Codex 交付 [#632](https://github.com/Dikkoo-s-Org/soulflow/pull/632) 和 [#634](https://github.com/Dikkoo-s-Org/soulflow/pull/634)，分别在 `13316550` 与 `836245c2` 通过独立工程与需求复核、PR CI。第二项初版的旧主机兼容、普通受理跨轮和审批提示问题已复验。终版硬编码零违规，全检 2,484 项通过，14 项按环境跳过并逐名补验，原生及历史专项 52 项、PostgreSQL 30 项和 Python 6 项均通过。

[第一次升级](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50959465529)至 `ea062a77`。[第二次主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50962471328) 通过后，空闲备份升级至 `12f855d1`。五个执行位就绪，流程、派发、计划、检查点及产物回读无缺失。本仓取用短句的授权已启用，企业库复盘代审回读 v4。[隔离验证](acceptance/automated-development-results.md#企业经验与个人记忆)确认交接与撤回。未测得真实采用率，真实原单仍为 12/30。下一次相似任务按原目标核对摘录是否适用、是否改变验收结果，接续 #500 的入口发现与阻碍交回对照。

## 2026-12-22 多入口任务的执行边界

外部 Codex 组织 [#629](https://github.com/Dikkoo-s-Org/soulflow/issues/629) 隔离实验。[PR #630](https://github.com/Dikkoo-s-Org/soulflow/pull/630) 补齐首轮需求复核指出的重跑材料。修订版 `e3212e86` 经独立双审和 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50956253949) 通过。硬编码零违规，全检 2,478 项通过，按环境跳过 12 项。另跑原生等 49、PostgreSQL 28、Python 6 项，全部通过。

[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50956849219) 通过，空闲备份升级至 `3faff75e`。五个执行位就绪，流程、派发、计划、检查点和产物回读无缺失。企业知识库原复盘代审回读 v10，Obsidian 只留来源索引。[设备发现了不能改的入口](acceptance/automated-development-results.md#设备发现了不能改的入口)记录结论边界。接续验证不完整候选如何向原任务交回阻碍。实验未改变生产权限，真实原单仍为 12/30。

## 2026-12-22 原生工作区按改动交付

外部 Codex 交付 [#627](https://github.com/Dikkoo-s-Org/soulflow/issues/627) 和 [PR #628](https://github.com/Dikkoo-s-Org/soulflow/pull/628)。初审发现扩展汉字可能造成整文件回退。修订版 `08ce9230` 通过独立工程、需求复核及 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50952035345)。硬编码 0 违规，全检 2,478 项通过，12 项按环境跳过。补跑原生等 49 项、PostgreSQL 28 项和 Python 6 项均通过。

[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50952721029) 通过。工作台空闲时备份并升级到 `42c5c003`，5 个执行位就绪，264 个流程、100 条派发、225 份计划、3,426 个检查点和 279 项产物均保留。企业知识库代审回读 v8，Obsidian 严格检查通过。[工作区对照](acceptance/automated-development-results.md#原生工作区按改动交付)未新增真实原单，仍为 12/30。

## 2026-12-22 普通目标按需准备工单

[#625](https://github.com/Dikkoo-s-Org/soulflow/issues/625) 由外部 Codex 开发。[PR #626](https://github.com/Dikkoo-s-Org/soulflow/pull/626) 首轮双审拦截四个问题，修复后 `18a59d1` 通过独立工程与需求复核及 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50949285779)。主干 `8e84d828` 通过 [CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50949870615)，工作台空闲后完成备份升级，5 个执行位就绪。保留原地址、数据库和产物目录，264 个对话、100 条派发、225 份计划、3,426 条检查点和 279 个产物回读无缺失。

终版专项 165 项通过。全检通过 2,474 项，12 项按环境跳过，另跑 PostgreSQL 28 项、原生与历史等 45 项均通过并覆盖跳过项。Python 6 项通过，硬编码零违规。开发中项目计划一度超过 16,000 字符，已精简。旧一轮 #536 Biome 回执曾报基础设施故障，原因未确定，专项和终版全量通过。GitHub 对功能分支建分支和更新报告账号规则例外。未使用管理员合并。

[自然语言目标与编译反馈](acceptance/automated-development-results.md#自然语言目标与编译反馈)记录可复现实验边界。企业知识库原复盘已代审并回读 v6，项目 Obsidian 已核对。下一步观察无指定测试命令时的原生会话反馈，不重复派发 #620。真实原单仍为 12/30。

## 2026-12-22 直读验收与普通目标的边界

[#623](https://github.com/Dikkoo-s-Org/soulflow/issues/623) 由外部 Codex 直接开发。[#624](https://github.com/Dikkoo-s-Org/soulflow/pull/624) 的 `09858296` 通过独立工程与需求复核、[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50945097804)，合并为 `0d91fb51`。[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50945710844) 通过后，空闲工作台备份升级，原地址与 5 个执行位保留，264 个对话、100 条派发、225 份计划、3,426 个检查点和 279 个产物均未丢失。

专项 770 项通过。全检通过 2,469 项，12 项条件跳过均在独立环境补验通过，Python 6 项通过，硬编码零违规。企业知识库和 Obsidian 已更新原复盘。见[历史等价与自然语言边界](acceptance/automated-development-results.md#直读工单的验收来源)。下一步验证只凭原目标和同版源码能否查全入口、形成逐项验收并复用现有授权与恢复校验。不能把生成后的文件清单当作输入。真实原单仍为 12/30。

## 2026-12-22 原对话用量与验收表格

[#621](https://github.com/Dikkoo-s-Org/soulflow/pull/621) 已按受检提交 `7011be02` 合并，主干 `c5415232` 通过 [CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50935625907) 并完成备份升级。原对话、派发、计划与产物逐项回读无缺失。#620 已关闭，由外部 Codex 接手完成。

[#622](https://github.com/Dikkoo-s-Org/soulflow/pull/622) 由 Codex 直接开发，沿用 #619。受检提交 `1e5d88b5` 的独立工程复核、需求复核及 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50937876003) 通过，已合入 `a7933ad5`。专项 402 项，全检 2,470 项通过，跳过 8 项由隔离 PostgreSQL 28 项及原生 Codex 与 Docker 6 项覆盖。硬编码零违规，Python 6 项通过。见[真实输入对照](acceptance/automated-development-results.md#验收编号与设备反馈)。

[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50938578963) 通过。工作台空闲后备份并升级到 `a7933ad5`，原地址和数据目录未变。逐项回读 264 个对话、100 条派发、225 份计划、3,426 个检查点与 279 个产物，均无缺失。5 个执行位就绪。#620 原对话的共享准备调用 17 次、3,102,457 Token，缺失 0 次。未重派。

企业知识库已回读上游修订与设备反馈两条经验。项目 Obsidian 的第四阶段来源页、热点、目录及日志已同步。下一个获准的原生目标应记录交回前编译与复测、独立入口覆盖及接手情况，沿用现有验收条件。

### 原合并前记录

[#620](https://github.com/Dikkoo-s-Org/soulflow/issues/620) 是[第十二张真实原单](acceptance/automated-development-results.md#第十二单原对话准备用量)。工作台自行定位主要文件并开单，外部 Codex 修订上游计划格式并在两次设备检查失败后接手。[草稿 PR #621](https://github.com/Dikkoo-s-Org/soulflow/pull/621) 的 `f723e06f` 通过专项 41 项、全检 2,462 项和 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50865805282)。全检跳过的 8 项在隔离环境另跑，相关 35 项及 6 项通过。四种建单状态均用受控快照验证 Chrome 桌面及手机页面。

旧版工程复核发现独立新目标受理路径收到 403 后仍显示旧用量。维护者指示修复后，外部 Codex 在原 PR 补改 `src/workbench/public/conversation/composer.mjs`，普通提交和独立受理共用失权处理。提交 `7011be02` 通过同版独立工程及需求复核、专项 102 项、全检 2,464 项和 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50930891111)。全检跳过的 8 项已在隔离环境另跑通过。接续时核对合并授权和受检提交，主干 CI 成功且工作台空闲后再升级。当前主干和常驻工作台为 `f2036f30`，勿重派。

## 2026-12-22 拆单时按需读取固定版本

[#616](https://github.com/Dikkoo-s-Org/soulflow/issues/616) 由 Codex 实施。Souflow 原生拆单器用第一版真实目标做四轮隔离回放，没有派发原目标。[#617](https://github.com/Dikkoo-s-Org/soulflow/pull/617) 头提交 `fb9038cb` 双审复验通过。全检 2,442 通过，8 项环境专项另测通过。首次 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50840514517) 在归档身份切换断言失败，与 #611 曾见现象相同。原提交本机复测 3 次及 Linux 容器 16 次均通过，根因尚未定位。同版重跑通过，已登记 [#618](https://github.com/Dikkoo-s-Org/soulflow/issues/618) 未派发。[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50842133303) 通过后空闲升级至 `f2036f30`。263 条对话、100 条本机派发、224 条计划保留。103 个批次共 117 张工单的进度及原目标规划摘要均与升级前一致，5 个执行位可用。

## 2026-12-21 原目标协调

[#611](https://github.com/Dikkoo-s-Org/soulflow/pull/611) 补上调研评价的活动与结束记录。[#613](https://github.com/Dikkoo-s-Org/soulflow/pull/613) 合入 `c291d54f`，原对话可查逐单进展、原卡与回执。独立双审先后发现其他成员的答复副本、越权恢复、排队与续修归属错误、同 ID 身份切换残留，最终 `47b2fb45` 两项复核均通过。专项 230/230，全检 2,434 通过，12 项环境依赖另测通过。[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50820242452) 和[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50820893028) 均通过。

工作台先升级到 `c291d54f`，发现 5 张关单还在提示自动接续。[#615](https://github.com/Dikkoo-s-Org/soulflow/pull/615) 在 `f87245de` 通过两路独立复核、50 项定向验证和[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50822673792)，全检通过 2,435 项，沿用 #613 的 12 项环境专项结果。[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50823309307) 通过后空闲升级到 `ca9fc6e3`，5 个执行位可用。回读保留 263 条对话、100 条本机派发和 224 条计划，3,401 个原检查点及 277 项 GitHub 产物目录记录未丢失。 [验收条件、限制与截图](acceptance/goal-coordination.md)。

## 2026-12-21 跨工单诊断与反馈时机

[#609](https://github.com/Dikkoo-s-Org/soulflow/pull/609) 合入 `4d50639b`。Codex 完成只读报告，Souflow 原生设备承担[三组隔离对照](acceptance/recurring-diagnostics.md)。工程复核用反例发现主机评审诊断可能误入设备候选，`e13d213a` 修正并拒绝未知检查点版本，历史回查结果未变。同版独立双审、[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50806868605) 与本地全检通过，2,426 通过、12 项环境依赖另测通过。前一提交的真机自检一次只观测到值 2，复测观测到预期 7，未证实波动根因。

21:12 [主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50807568613) 通过后，空闲工作台备份并升级至 `4d50639b`。设备 5 位就绪。回读 262 条对话、100 条派发、223 份计划、3,382 条检查点及 277 个原产物目录项，未发现缺失。升级后报告与修订版逐字节一致，项目经验已代审回读。下一步用一次真实委托检验多个会话的协作与整体验收。

## 2026-12-21 负责人只交代一次目标

[#607](https://github.com/Dikkoo-s-Org/soulflow/pull/607) 合入 `c30629a3`。这次只完成[设备多目标配置与重复输入精简](acceptance/automated-development-results.md#2026-12-21-两张原生工单的隔离验证)。[决策复盘](task-driven-architecture.md#从负责人目标到多个会话)已区分产品与维护工具。独立工程与需求复核和 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50799561888) 通过。全检 2,421 项通过、12 项依赖环境的测试另行补跑通过。下一项按[完整目标](long-term-development-plan.md#第四阶段剩余工作的优先级)验证真实交付与人工协调负担。

合并后[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50800094522) 通过。20:28 工作台及设备升级至 `c30629a3`，5 个执行位空闲，原有 262 条对话、100 条派发、223 份计划和 3,382 条检查点无缺失。未扩大原生授权或重派历史工单。

## 2026-12-21 原生 Codex 开发模式

[#605](https://github.com/Dikkoo-s-Org/soulflow/pull/605) 合入 `e6f3c977`。设备可为指定公开提交和工单启用[原生模式](architecture.md#设备端原生-codex-开发)。同一会话内看源码、改副本、试错，独立检查并保留默认补丁路径。终态早到、连接中断和取消不能把并发写入的副本当成可交付结果。

独立工程与需求复核通过。[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50796186302) 通过。本地全检 2,419 项通过，12 项按环境补跑通过。真机专项 4/4。真实设备代码、容器及模型处理本地样例到 tested，Git 传输与调度为模拟。[三组对照](acceptance/native-codex.md) 尚不足以支持全局切换。

合并后的[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50796782580) 通过。20:09 常驻工作台及设备切换到 `e6f3c977`，5 个执行位空闲就绪，原有 262 条对话、100 条派发、223 份工单计划和 3,382 条检查点均可回读。原生模式没有全局启用。

## 2026-12-21 指定工单直读与行为回归

[#602](https://github.com/Dikkoo-s-Org/soulflow/pull/602) 仅合并同连接、同编号、同时发生的资料预读。审批与认领独立核实。[#603](https://github.com/Dikkoo-s-Org/soulflow/pull/603) 按实际行为次数逐项核对两轮试验，缺证不再掩盖其他规则的回归。工作台和设备已升级至 `257df71e`。

[效果报告](acceptance/automated-development-results.md#第十和第十一单指定工单直读与行为回归)记录两单分工、用量、代码撤回与恢复。已验证报告能提示复核。仍须在实际代码健康问题上验证自动发现、候选对照、交付和上线后收益。

## 2026-12-21 个人与实施成员共用受理队列

[#596](https://github.com/Dikkoo-s-Org/soulflow/pull/596) 和 [#599](https://github.com/Dikkoo-s-Org/soulflow/pull/599) 通过同提交独立双审、PR 与主干 CI。工作台和设备已升级至 `7c9f9536`，原地址、数据库和产物沿用，设备 5 位就绪。个人与成员共用发送、排队、同键重试和回执，权限保持原约束。[使用说明](requirements-workflow.md#查询受理与开工) · [实测与接手记录](acceptance/automated-development-results.md#第八和第九单统一工作流受理)

终版全量 2,402 项通过，10 项依赖环境的用例另以临时 PostgreSQL、原生 Codex 本地回环和 Git 历史补跑，相关 47 项全通过。网页由 Souflow 续修，后端由 Codex 接手。未证明全程无人推进。

## 2026-12-21 个人工作台复用完整工单

[#593](https://github.com/Dikkoo-s-Org/soulflow/pull/593) 的 `3cf09087` 通过独立工程与需求复核、[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50745199903)，合并至 `d8e316c7`，[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50750297641) 通过。工作台和设备空闲后升级，沿用原地址、数据库、产物和设备。两份 SQLite 快照检查正常，3,313 个检查点编号无丢失，256 个对话、217 份计划、100 条派发记录按编号回读，5 个执行位就绪。

[第七单](acceptance/automated-development-results.md#第七单个人入口复用完整工单)由 Souflow 生成候选，Codex 接手修正测试。个人仅提交「开发 #42」时可复用完整冻结工单。[适用条件和示例](requirements-workflow.md#查询受理与开工)说明如何保留风险判断与执行审批。生产环境的节省量待新单验证。

## 2026-12-21 设备全检诊断

[#591](https://github.com/Dikkoo-s-Org/soulflow/pull/591) 合并至 `4d004e60`，[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50718646847) 通过。设备复用主机的报告解析，在本次改动范围内给出位置或缺失原因。[第六单](acceptance/automated-development-results.md#第六单设备全检诊断)由 Souflow 开发到草稿 PR，Codex 在原提交补证并合并。工作台原需求复核保留拦截，外部独立双审通过。

工作台与设备空闲后升级，沿用原地址、数据库、产物目录和设备身份。升级前后数据库快照均通过检查，3,301 个检查点编号无丢失。255 个对话、216 份计划、100 条派发记录按编号回读，设备 5 个执行位就绪。下次真实失败先查同次运行的诊断，再决定如何恢复。

## 2026-12-21 代码健康与首批五单

[#589](https://github.com/Dikkoo-s-Org/soulflow/pull/589) 于 `b14209b8` 合并，#584 至 #588 均关闭。独立双审、PR 与[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50713817867) 通过。工作台空闲后沿用原地址、数据库、产物和设备接入，主机和设备已升级。两份 SQLite 备份通过检查，3,287 个检查点编号无丢失。254 个对话、215 份计划、100 条派发记录按编号回读。设备 5 个执行位就绪。

[首批实测](acceptance/automated-development-results.md#首批五单的结果)累计 5/30，全部有接手。工作台能回读五单合并与接手结束，项目经验的交付事实接口未列出 #589。三条经验由维护端记录并经 Agent 代审通过，不能据此声称工作台能自动收录接手交付。

接续时核对实际主干与工作台，沿用这批分母。优先对照个人入口是否能直接复用完整工单，补全质量检查缺失的诊断依据。用真实回调验证快照收益，关联候选、采用理由与可恢复版本。不要重复派发 #584–588。

## 2026-12-20 按缺口开工与取源码恢复

Codex 主导 [#579](https://github.com/Dikkoo-s-Org/soulflow/pull/579)，[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50645248831)通过后常驻工作台和设备均升级至 `afba678e`。沿用原访问地址、数据库、接入身份和产物。启动时新旧仓库同一性校验曾失败，守护进程重试成功，两条地址随后均回读到仓库 1453734843。两份数据库备份通过检查，3,205 个检查点编号无丢失，247 条对话、208 份工单计划和 100 条派发记录一致，设备 5 个执行位就绪。三条项目经验回读为待审。

参见[最终头的回放与覆盖范围](acceptance/automated-development-results.md#原派发恢复与开工前判断)。下一次从新工单观察误拦、漏拦和实际恢复次数，核对首次补丁与无人接手交付，不重派 #577。

## 2026-12-20 失败定位与一次续修

[设备续修 #572](https://github.com/Dikkoo-s-Org/soulflow/pull/572) 识别新增测试中的两类组合诊断。授权仍有效且证据完整时，可按原基线续派一次。[主机全检 #573](https://github.com/Dikkoo-s-Org/soulflow/pull/573) 从本次测试取得断言位置，不能可靠定位时保留失败并说明原因。见[使用边界](architecture.md#主机向指定设备派发代码工单)和[运行对照](acceptance/automated-development-results.md#续修次数与主机失败定位)。

两单都有 Codex 接手。主干检查见 [e57cb7b9](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50635125805) 和 [bf6e652e](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50636341776)。下轮优先验证设备遇到无法定位的失败时，能否说明原因，并将接手后新提交的专项回执自动交给复核。另跟踪归档身份切换测试的间歇失败。

## 2026-12-20 自动补证与重大冲突提问

[全量统计 #567](https://github.com/Dikkoo-s-Org/soulflow/pull/567) 把当前提交的完整检查数字交给两路复核，保留按验收编号核对的要求。[冲突提问 #568](https://github.com/Dikkoo-s-Org/soulflow/pull/568) 在原生工具漏发时补发结构化问题，原委托人回答后重做当前阶段。见[补证边界](trusted-verification.md#先看复核已经收到的检查结果)、[核对规划提问](requirements-workflow.md#核对规划提问)和[本轮试验](acceptance/automated-development-results.md#补证与冲突提问对照)。

两单均由工作台执行到设备产出补丁，均由 Codex 接手交付。主干检查可查 [`dfe6482d`](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50625980807) 和 [`2133a4e1`](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50627256122)。下轮先保留设备检查失败的具体用例与诊断，再用新工单核对复核是否仍需人工补证。连续记录误问、漏问、接手原因和负责人实际花费的时间。

## 2026-12-20 按已有材料准备开发

[复用完整草稿](https://github.com/Dikkoo-s-Org/soulflow/pull/561)与[原请求和定向工单](https://github.com/Dikkoo-s-Org/soulflow/pull/564)都已合并。保留原有调研、复核、授权和恢复入口。实际两单均由 Souflow 开始，均有 Codex 接手。#558 登记结束受同步主干影响未闭合，#562 登记已结束。两版固定题的首份补丁均为 2/2 通过。参见[同题对照和失败样本](acceptance/automated-development-results.md#依据复用与首份补丁)。

[使用说明 #565](https://github.com/Dikkoo-s-Org/soulflow/pull/565) 已合并。[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50598366376)通过后工作台升级至 `878dab73`，保留地址、数据库和产物目录。重启前后 240 条对话、202 份工单计划、55 条交付复核记录与 100 条派发记录的编号一致，1 台设备就绪。两单均已在 GitHub 关闭，#558 在工作台仍保留复核阻断记录，独立复核与合并证据见 PR。六条项目经验已逐条回读，均为第 1 版待本人审核。接下来先验证已实现行为是否能在开发前识别，以及取源码失败后能否恢复原任务。

## 2026-12-20 自主决策与提问统计

常驻工作台从两条独立委托生成 [#556](https://github.com/Dikkoo-s-Org/soulflow/issues/556) 和 [#557](https://github.com/Dikkoo-s-Org/soulflow/issues/557)，两份首轮设备补丁均通过隔离检查。维护端补齐了工作台需求复核缺少的旧版失败记录或同提交测试统计。经复审和 CI 验证，已合入[规划阶段自主选择](https://github.com/Dikkoo-s-Org/soulflow/pull/559)和[按委托统计提问](https://github.com/Dikkoo-s-Org/soulflow/pull/560)。详见[试用记录](acceptance/automated-development-results.md#自主决策与实际发卡)和[核对规划提问](requirements-workflow.md#核对规划提问)。

下次先让复核能直接拿到对应提交、验收编号和完整检查结果，核对能否消除本批的人工补证。再用连续任务抽查哪些问题本可省去、哪些冲突应问却未发卡，分别统计返工和负责人实际投入。

## 2026-12-20 定向选单与隔离诊断

两张原工单均由 Souflow 规划和派发，均登记了 Codex 接手及结束。工作台已回读两张工单关闭、PR 合并和检查通过。参见[效果报告与下一轮对照](acceptance/automated-development-results.md#定向选单与诊断缺失)。

- [#547 · PR #550](https://github.com/Dikkoo-s-Org/soulflow/pull/550) 复核 `45b97e0a`，合入 `4f490fab`，[主干检查通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50590928595)。普通对话明确要求执行一张同仓工单时，按编号核对候选，未点名仍走默认推荐。#544 的原请求已模拟回放。
- [#546 · PR #551](https://github.com/Dikkoo-s-Org/soulflow/pull/551) 复核 `eb0fde5c`，合入 `8c76e2d2`。诊断不完整时区分条数、字节、范围、解析和无位置。旧回执不推测原因，不完整时保持暂停。两次独立 AI 复核分别覆盖工程与需求，联合专项 96/96，硬编码 0 处，全检 2,100 项通过、8 项条件跳过，另在对应环境补测通过。

[主干检查通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50591179917)后，常驻工作台及执行设备从 `0bc0c491` 升至 `8c76e2d2`，原地址与五个执行位可用。对照升级前的工作台备份，2,982 个检查点标识均保留，235 条流程、100 条派发、15 份决策、376 份提案和 110 份发布记录逐条一致。首次校验时设备还在重连。升级前另备份的设备库属于旧实例，重启后按进程实际打开的库和在线设备标识补备份。实际库修改时间早于重启，完整性检查通过，无待处理任务。以后升级前先核对进程实际使用的文件。

下次先查最新工作台和原请求，选择下一张获准的真实单记录首次开工、首份补丁和无接手交付。四条经验在「项目经验 → 审核与管理」待本人审核，未授权自动引用。无需重新派发历史工单。

## 2026-12-20 首次开发前的源码选择

[#544](https://github.com/Dikkoo-s-Org/soulflow/issues/544) 经 [PR #545](https://github.com/Dikkoo-s-Org/soulflow/pull/545) 合并为 `0bc0c491`。规划时可直接在问题中点名顶层函数和计算结果，例如「`createCodexTicketSourceReviewer` 的 `outputMaxBytes` 如何随引用长度改变？」。工作台在已读源码中优先追查这些计算引用的相对导入，选材不扩大编辑范围。见[对照方法和限制](acceptance/automated-development-results.md#首次开发前的源码选择)。

实际工作台完成规划，冻结的八张候选没有 #544，最终选单为空，未派发设备。Codex 沿用原 Issue 接手。下一步复验明确指定的开放工单在候选列表外时，如何定向读取、校验与去重。不要重新派发 #544。

[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50585891150)通过后，工作台从 `7a3cdb4f` 升至 `0bc0c491`。升级前已校验两份数据库备份，升级后原地址、数据库及产物目录不变，设备重新就绪。按标识逐项比对，20 条请求、233 条流程、196 条工单计划、51 条交付复核和 100 条派发记录均与升级前一致。

## 2026-12-20 自动续修与复核证据

三单已合并，GitHub 主干与常驻工作台均为 [7a3cdb4f](https://github.com/Dikkoo-s-Org/soulflow/commit/7a3cdb4fb90ea914ce42a0863bd6884b855e6983)。原地址和数据库未换。升级前备份工作台和设备数据库，升级后比对 232 个对话、20 个请求、195 个工单计划、51 份交付复核和 100 条派发记录的标识，产物目录未变。设备在线，5 个执行位空闲。三单均已关闭，各有一次已完成的 Codex 接手。

| 已交付 | 受检 PR 提交及 CI | 合并后主干 CI |
| --- | --- | --- |
| [#538 同提交回放证据](https://github.com/Dikkoo-s-Org/soulflow/pull/538) | [63aa7eae](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49776573080) | [b1ab3bae](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49783019419) |
| [#539 设备 useConst 续修](https://github.com/Dikkoo-s-Org/soulflow/pull/539) | [c59b144a](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50577246050) | [6fb2e9ae](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50577815035) |
| [#540 原 PR 一次性返修](https://github.com/Dikkoo-s-Org/soulflow/pull/540) | [4c373cad](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50578129015) | [7a3cdb4f](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/50578389533) |

详见[接手和验收边界](acceptance/automated-development-results.md#2026-12-20-续修与复核证据)、[续修设置](delivery.md#设备首次失败与原-pr-返修)及[证据说明](trusted-verification.md#同一提交的回放)。下一轮先检查不完整诊断的来源，再验证获准测试 PR 的一次性返修。不要重新派发 #497、#531、#533 或本批三单。

## 2026-12-16 接手原因与后续规划

工作台与远端主干均为 `5d3cab53`。已完成[接手原因复验](acceptance/automated-development-results.md#2026-12-16-接手原因复验)。三条需求已有开发计划，独立调研内容评价均未完成。保留原始状态，不将调研报告计为已核实依据。原工单 #531、#533 已关闭，本轮未授权写入 GitHub。

| 原规划主题与后续工单 | 接续时核对 |
| --- | --- |
| 新增声明触发 useConst 后自动续修一次 · [#536](https://github.com/Dikkoo-s-Org/soulflow/issues/536) | 验证真实列号、同一行多条诊断、分开声明和赋值时安全修复不生效、重启只续派一次。复检仍失败不发布。 |
| 同提交回放证据复用 · [#535](https://github.com/Dikkoo-s-Org/soulflow/issues/535) | 在旧验收包基础上区分原提交和集成后代。用两路实际输入核对版本和覆盖范围，不提升部分结果。 |
| 明确授权后返修原 PR · [#537](https://github.com/Dikkoo-s-Org/soulflow/issues/537) | 对照 #531 前六轮和末轮。区分仍有实现缺陷与仅缺证，确认授权、当前提交、重复派发保护和返修后的独立复核。 |

先回读各对话的最新草案和审查结果，复用已完成的规划。证据与返修可能修改相同复核入口，执行前核对路径。没有新增真实经验授权。

## 2026-12-16 设备续修与开发计划引用

从主干 `2cc7067d` 继续，沿用原工单，未重派 #497、#525 或 #529。两张任务分支均保留原提交，GitHub 提示账号对任务分支创建或更新适用规则例外，未强推或修改保护规则。两项均经独立工程与需求 AI 复核、同提交 CI 和已授权合并。

- [#531](https://github.com/Dikkoo-s-Org/soulflow/issues/531) 经 [PR #532](https://github.com/Dikkoo-s-Org/soulflow/pull/532) 合入 [56429f36](https://github.com/Dikkoo-s-Org/soulflow/commit/56429f3672232457ea306892a0722d8b36622821)，[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49764102589) 通过。新增路径只处理整批均能核实的新增 Promise.withResolvers 兼容错误。原件、位置或语法无法证明，或者混有其他诊断时留待核对。
- [#533](https://github.com/Dikkoo-s-Org/soulflow/issues/533) 经 [PR #534](https://github.com/Dikkoo-s-Org/soulflow/pull/534) 合入 [5d3cab53](https://github.com/Dikkoo-s-Org/soulflow/commit/5d3cab53f24f6f02fab7a9f98b2fbfd2f4a7c35b)，[主干检查](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49764912212) 通过。开发计划引用按个人、单仓、公开文件、提交和版本单独许可。[启用、撤销与回退](https://github.com/Dikkoo-s-Org/soulflow/blob/5d3cab53f24f6f02fab7a9f98b2fbfd2f4a7c35b/docs/project-knowledge.md)。

工作台及本机设备同步至 `5d3cab53`，原地址、SQLite 和产物目录沿用。重启前后核对 229 条对话、20 条提问、192 份工单计划、51 组交付复核和 100 条派发的标识。5 个执行位恢复可用。未在常驻经验库建表，真实经验授权为零。

下一步用新工单跟踪真实自动续修，并改善工作台复核对隔离试验证据的读取。见[本批效果](acceptance/automated-development-results.md#设备续修与开发计划引用)。

## 2026-12-16 经验参与调研的交付

[#497](https://github.com/Dikkoo-s-Org/soulflow/issues/497) 经 [PR #530](https://github.com/Dikkoo-s-Org/soulflow/pull/530) 合并到 [2cc7067d](https://github.com/Dikkoo-s-Org/soulflow/commit/2cc7067d526402c933160fb6b2664434d9ce0d37)。单仓个人模式可对已批准版本另行授权一个公开文件。检索只补充本轮调研的源码，修订、撤回、单独撤销或换提交后不沿用。技术验证仅用隔离样本，未给真实经验授权。

工作台初次选单缺少脚本上下文。在原对话修订为 v2 后通过审查，15:11:48 派发一次，15:17:29 设备检查失败。工作台外 Codex 核对 11 个文件的候选，复现两处 TS2550。当前编译目标不支持候选测试中的 Promise.withResolvers，该错误码也不在原范围续修列表。保留目标版本，用已有事件通知方式修复。接管还补齐了本地向量检索、公开提交核验、许可记录和发送前复验。

首版工程复核发现等待数据库时仍可换仓。将本机仓库核实移到取锁和查询之后，再同步检查来源、版本并发送。最终提交 `9c48049a` 通过两位独立 Astra 复核员的工程与需求复核及 [PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49745115972)。技术证据见[效果报告](acceptance/automated-development-results.md#经验调研与委派开销)。

**上线核对**　[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49745562079) 与 PR CI 均为硬编码零违规、Node 1,950 项通过、7 项跳过，Python 6 项通过。跳过的 3 项原生 Codex、历史基线 1 项、隔离库 3 项均已另跑通过。Mac 全量检查 1,943 通过、6 失败、1 取消、7 跳过，#464、#517 和 #436 所在四份测试文件一起串行复跑 23/23 通过。保留 [#477](https://github.com/Dikkoo-s-Org/soulflow/issues/477) 排查线索，未证明这些失败同因。

工作台和设备空闲后备份两份 SQLite，快检均通过。原址升级至 `2cc7067d`，逐一比对 226 个对话、20 个请求、100 条派发、190 份计划和 50 组复核的标识，全部一致。设备在线，5 位空闲。工作台原单显示已关闭、PR 已合并和接手完成。仅按锁文件离线安装可选依赖，禁用安装脚本。常驻库未建许可表，已批准条目 0，未正式启用。待验收的 #525 保持开放，#529 未派发。

## 2026-12-16 经验参与调研的首次规划

工作台与远端主干均为 `722a6404`。[#497](https://github.com/Dikkoo-s-Org/soulflow/issues/497) 是本次唯一原单。14:50 首次请求的验收说明含有“补真实只调研对照”，工作台把它当成本轮指令。14:56 仅调研结束，没有认领或派发。用原版本的 `selectPlanningRound` 复现，给“只调研”加引号后可进入完整规划。已记入 [#529](https://github.com/Dikkoo-s-Org/soulflow/issues/529)，另行排期。

选单目录的 240 项中缺少两份经验测试。保留原单验收，补充 11 份实施与测试文件和 7 份只读参考，复跑目录生成器确认全部可见。14:57 的对话 读取新版工单摘要 `b221c4c8`。后续核对该对话及原单回执，不用全局刷新。见[对照基线](acceptance/automated-development-results.md#经验调研与委派开销)。

## 2026-12-16 两条主线的首个回放样本

按[第四阶段优先级](long-term-development-plan.md#第四阶段的两条主线)，两个 P0 共用 [#513](https://github.com/Dikkoo-s-Org/soulflow/issues/513) → [PR #521](https://github.com/Dikkoo-s-Org/soulflow/pull/521) 和[续修 #522](https://github.com/Dikkoo-s-Org/soulflow/issues/522) 的历史记录。原 PR 已合并，以下为待验证工作，不重新派发原单。

- **自动化开发**　首次续修修好了启动占位成功、设备记录写入失败后原请求不能重试的问题。后续补测遇到类型错误，Codex 接手。先复现这次中断，检查诊断从检查命令到续修入口在哪一步丢失，再验证能否在原权限内修复并完整复验。结合 [#494](https://github.com/Dikkoo-s-Org/soulflow/issues/494) 核对换提交后的逐项证据。分别回放真实缺陷、复核器看不到外部实测、并发判断被独立实测反驳三种情况。
- **经验积累**　验证能否自动串起上述尝试、接管、最终提交 `7cfbac0`、工作台拦截和维护者接受单 Mac 技术补审的决定。保留各次结论和适用范围，不能用合并覆盖拦截。按[效果报告](acceptance/automated-development-results.md#如何衡量两条主线的效果)只计一张原工单，标记有自动修复、有外部接手，不能计入独立完成。

### 两项 P0 开工记录

2026-12-16，常驻工作台在[主干 d2643916](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49706737037) 上并行受理两个开发请求。两项分别跟踪诊断修复和失败、接管与解决记录。从原对话核对选单和授权，不重复提交需求。

**修复前对照**　Node 22.17.1 下运行 `tests/candidate/snapshot.test.mts`、`tests/repair/continuation.test.mts`、`tests/quality/isolation-evidence.test.mts`、`tests/github/workbench/visibility.test.mts`，57 项通过。候选复验测试直接注入结构化诊断。另用相同的模拟 TS2322 输出和退出码 2 调用 `issueCheckFailure`，省略文件清单时只有退出码和诊断不完整标记，传入获准路径后返回文件、行列和错误码。需经 `createRepairCandidateInspector` 复验实际传参。该对照只能说明一处可复现的丢失路径，尚不能认定 #522 的所有错误都出于同一原因。

**诊断修复**　维护端在原快照夹具中用真实 tsc 复现了非安装检查漏传批准文件清单。修订到计划 v3 后，工作台创建 [#523](https://github.com/Dikkoo-s-Org/soulflow/issues/523) 和[草稿 PR #524](https://github.com/Dikkoo-s-Org/soulflow/pull/524)。首版 `733f8cd5` 的[CI 通过](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49718697701)，独立复核拦下实际隔离入口及同一候选贯穿修复输入的测试缺口。维护端四文件专项 87 项通过，硬编码零违规。另用 Node 22.17.1 容器运行真实隔离入口，获批路径保留 TS2322，空清单、未提供清单和越界均隐藏定位。本机全检遇到 [#477](https://github.com/Dikkoo-s-Org/soulflow/issues/477) 的同名失败，单跑该文件 5 项通过。

**自动续修**　[修复单 #525](https://github.com/Dikkoo-s-Org/soulflow/issues/525) 沿用 #524。首份修复候选在 `tests/repair/continuation.test.mts:515:12` 断言失败。工作台保留候选并自动启动下一轮。审计中 `review-fix-failed` 后面的启动和连接事件都带有这次旧失败，只计一次。原工单经过维护端补充定位和修订范围，不计全程独立完成。

**合并与复验**　#524 在 `921910be` 上通过实现与测试质量、需求两项复核及 Astra 定向复查。[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49720644089) 全检 1926 项通过、6 跳过。维护端另跑四文件 89 项、硬编码检查及真实 Docker 四种清单，均符合预期。首版 Mac 全检 8 项失败、2 项取消，最终提交串行复跑所涉五文件 37 项通过，Mac 并发全检稳定性待验证。已合并到 [71e10788](https://github.com/Dikkoo-s-Org/soulflow/commit/71e10788cf7676f57b6dcc2ad15f1642869a0cf7)，#523 已关闭，#525 待验收成员确认。

**接管记录**　原只读方案无法证明接手者身份，范围复核阻止建单。负责人明确新增回执后，首个对话仅完成调研，后续对话完成技术选型。目标是 Codex 接手时自动提交回执，人工接手可登记。工作台核对归属、关联 PR 和提交，区分登记声明、核实结果和解决依据。无证明时保留未知。

**换提交补证**　原对话选中已有 [#494](https://github.com/Dikkoo-s-Org/soulflow/issues/494)。修复前证据及轮询两文件 24 项通过。前两版规划的源码目录缺两份测试。在原单补充实现与测试路径后，目录覆盖 10/10，已在原对话重新规划。仍需验证真实换提交、补证和双审。

### 71e10788 运行版本和接续入口

[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49721314610) 通过后，待工作台和设备空闲，备份两份 SQLite 并分别通过完整性快检。沿用原地址、数据库与产物目录升级到 `71e10788`。重启前后回读 221 个对话、20 个请求、100 条派发、186 份工单计划和 50 组复核。设备重新在线，5 个执行位可用。

两条规划均在开发文档阶段返回 `output-too-long`。旧对话记录为 `failed`，恢复请求返回 409。当前 `src/planning/conversation/flow.mts` 的恢复入口只接受 `interrupted`。旧对话均未派发。后续应允许从已完成的技术选型继续压缩超长产物，并核验版本和权限，以免重复调研。

2026-12-16 13:01（新加坡时间），升级后的工作台按原验收范围重新规划。下表按工单跟踪后续核对事项。接续前核对当前状态，勿重复派发。

| 目标 | 接下来核对 |
| --- | --- |
| #494 换提交补证 | 只复用 #494。用该单草稿 PR 实际换提交，核对缺项、补证、双审和截图。 |
| [#526 失败、接管与解决回执](https://github.com/Dikkoo-s-Org/soulflow/issues/526) | 计划 v2 通过源码复核，工作台建单认领。13:18 设备确认开工。验证真实 CLI 接手自动登记和人工登记，核对归属、声明与实证、重启去重及解决依据。 |

### 2026-12-16 规划恢复和开发前对照

**文档超长暂排 P1。** 截至新加坡时间 13:10，工作台近七天的 `flow.finished` 共 158 条，覆盖 137 个对话。其中 4 条的 `reason` 为 `output-too-long`。这是结束事件数，同一对话可以多次结束，不能当成工单失败率。13:01 的两条规划保留验收范围，缩短重复背景和文档长度后均完成拆单。本轮继续两个 P0。后续用这两次超长失败验证能否只重做失败步骤、复用同版本产物并避免重复派发。

**#494 选单恢复。** 原对话的复核要求增补只读源码。按当时原单正文，`trusted-verification.mts` 未进入前 240 个文件。补入该路径及 `checked-recovery.mts` 后，两份文件均在目录内。旧对话仍保留正文摘要 `ca1140f9`，计划 v3、v4 选单均为空，未派发。13:19 接续对话已核对完整正文 `64ca763e`，原三项验收和十个可编辑文件未变。选单未返回明确的空结果原因。

**改动前对照。** 在 `71e10788` 的隔离副本上用 Node 22.17.1 运行 `tests/delivery/review/evidence.test.mts` 和 `tests/github/workbench/poll/reconciliation.test.mts`，24 项通过。另跑 `tests/github/workbench/visibility.test.mts` 和 `tests/github/workbench/claim-recovery.test.mts`，7 项通过。两组均无跳过，尚不能验证新增行为。

**规划复核。** #494 的验收项来自获准计划和工单，现有材料没有逐条用例名清单。按当前验收项和测试文件核对实际运行的叶子用例，按同一提交归集可信来源，保留单次补验许可和中断保护。回执方案须新增专用 Codex 事件入口，普通续修不能算作接手。现有 PR 差异从分叉点起算，核实接手期间的改动须另行比较起止两个精确提交。

### 13:30 两项 P0 并行开发

- **#494**　新版正文、十份编辑文件及七份只读文件通过派发前复核。原工单已认领，13:29 设备开工，派发 `27d11463`。与 #526 在独立工作区运行，合并前核对两项改动是否都涉及 `src/workbench/issue/contracts.mts`。
- **#526**　首次派发 `390a124d` 的候选改了 14 个文件。设备报告 10 条 TypeScript 诊断。工作台外 Codex 在原提交隔离副本中核对补丁和改前改后摘要，复现全部 10 条。包括对可迭代对象直接调用数组方法、未收窄记录类型以及接管类型不匹配。`TS18047` 和 `TS2375` 不在[原版允许自动修复的错误码](https://github.com/Dikkoo-s-Org/soulflow/blob/71e10788cf7676f57b6dcc2ad15f1642869a0cf7/src/workbench/issue/recovery/worker.mts#L33-L60)中，诊断完整仍不符合自动续派条件。
- **指定轮次恢复**　核对原审批、分支、文件、失败回执与远端工单，空闲后备份校验工作台数据库。按原任务恢复配置指定 #526 这一次失败，沿用原版本 `71e10788`。重启后回读 224 个对话、21 个请求、100 条派发、189 份计划、50 组复核。工作台记录一次重派，设备收到 `4d20db52` 并开工。原失败仅计一次，重派属于工作台外 Codex 介入。旧配置只匹配首次失败，后续恢复从最新回执核对。

### 14:02 接手与复核

- **#526**　设备第二轮 `4d20db52` 停在 Biome 的 `noImplicitAnyLet`，第三轮 `dcd701e0` 停在 TS2345。工作台外 Codex 核对候选摘要，在 GitHub 隔离分支继续第三份候选，提交[草稿 PR #527](https://github.com/Dikkoo-s-Org/soulflow/pull/527)。未改写工作台的失败记录。此次接手发生在回执功能上线前，不能事后补成已核实的自动回执。
- **首轮独立复核**　在 `0bc5b47` 复现三个问题。开始时没有 PR，创建后刷新再结束会返回 409。换头后同步和通过记录仍指向原版本。本轮读取账号失败，可能误报上轮测试失败。`7ef1c234` 按起始回执结束登记，保留原发布目标，单列当次提交及当轮失败原因。15 项专项通过，0 失败、0 跳过，硬编码 0 违规。真实本地 Git 比较覆盖中途改动又还原的文件。HTTP 和 CLI 使用受控 GitHub 适配器与代表性事件，尚无真实成员接手验收。
- **#494**　首轮补丁无变化，自动纠正时第 31 项替换匹配多处。第二轮 `6115be46` 产生十文件候选，证据版本与既有类型不兼容，测试夹具也未过类型检查。核对原工单和失败回执后指定本轮恢复，设备已启动 `f57ca654`。本轮沿用原审批和原单。
- **操作影响**　恢复期间一次全局刷新触发历史工单复核。审计查到 17 次实现复核和 17 次需求复核完成。未发现因此派发历史改码任务。这些复核不计入两张 P0 的样本。后续核对特定工单只读状态和回执，等调度器按单处理，不使用全局刷新催办。

### 接手回执和换提交复核

**[#526](https://github.com/Dikkoo-s-Org/soulflow/issues/526)**　第三次候选仍有 TS2345，工作台外 Codex 核对候选并接手。[PR #527](https://github.com/Dikkoo-s-Org/soulflow/pull/527) 在 `2b755b52` 通过独立工程和需求复核，专项 16 项通过。[PR CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49731540238) 和[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49732161400) 通过。合并到 `35f41783` 并升级常驻工作台。认领人能从 `GET /api/github/issues` 的 `recoveryHistory` 看到三轮失败。上线前的接手没有回执，保留未知。

**如何登记**　人工接手通过 `POST /api/github/issues/takeover` 登记开始和结束。经授权的 Codex 会话将事件流接入 `--record-codex-takeover` 后自动登记，参数见 [PR #527 使用说明](https://github.com/Dikkoo-s-Org/soulflow/pull/527)。普通聊天不会自动被监听。核对原工单、账号、关联 PR 和起止提交间的改动。声明不能单独证明谁写了代码，缺凭据或断流也不能推定已经解决。

**[#494](https://github.com/Dikkoo-s-Org/soulflow/issues/494)**　首轮补丁定位有歧义，后两轮均未通过类型检查。Codex 在 `35f41783` 上接续第三轮候选。负责人同意额外修订两份直接受影响的测试。未换提交且只有部分外证时保持零次补跑。换提交后，已有当版精确许可且缺项确实未运行才按批准文件自动补验一次。重复通知、重启、同版迟到记录均不能再次执行。损坏回执应核对来源和版本，即使外证完整也不放行。

**独立复核**　[PR #528](https://github.com/Dikkoo-s-Org/soulflow/pull/528) 的 `0c7f3ab6` 修复了损坏回执导致的重复双审。工作台外的工程复核和需求复核均通过，见[换提交实测](acceptance/automated-development-results.md#换提交实测与接管统计)。

### 722a6404 工作台回读和接续

[#528 合并提交](https://github.com/Dikkoo-s-Org/soulflow/commit/722a6404f5710523a68dc4b056f08c6d7a3c3ae9) 的[主干 CI](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49735162080) 通过。等待设备和工作台空闲，备份两份 SQLite 并通过完整性快检。沿用原地址、数据库和产物目录升级，逐一核对原有标识。升级前后均为 224 个对话、20 个请求、100 条派发、189 份计划、50 组复核。设备在线，5 个执行位可用。

#523 的旧版阻塞和通过意见仍保存在历史中。按新版的逐项归属规则，旧版通过不计为当前通过，已合并工单没有自动重跑。#525 仍开放，保留给验收成员核对。升级后读到的历史双审调用数与升级前相同。

下一项优先核对 [#497](https://github.com/Dikkoo-s-Org/soulflow/issues/497)，按本人单独批准的公开源码路径做调研对照。仅批准经验不会自动授权引用路径。对下一次实际接手，在会话开始时接入事件管道，核对从起始声明到最终提交的真实回执。无需重派上述三张原单。

## 自动规划上线后的首批交付

2026-12-15，主干与工作台均为 [4bc804c](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49475317403)。[#475、#369、#478、#479 的交付与验收](acceptance/automated-development-20261215.md#交付检查)已逐项记录。R06 能核对清单内测试的首跳定义，R08 已做历史回放和六组续派对照。仍需验证真实修复和成员验收。

1. 优先让开发请求在项目计划无法读取时说明原因，见 [#483](https://github.com/Dikkoo-s-Org/soulflow/issues/483)。并行定位 [#477](https://github.com/Dikkoo-s-Org/soulflow/issues/477) 的本机全检问题，单独核对回执验证用例。
2. 沿用 #426 的公式样本追踪常量及计算函数。用 R07 比较有无同类实现与测试依据时的返工，结合 [#366](https://github.com/Dikkoo-s-Org/soulflow/issues/366) 做同条件回放。
3. 持续记录获准且符合条件的真实续派和补验。单列静态检查失败，维持现有权限。#455、#459 已复核相关实现，先核对成员验收再处置原单。

## #474 合并时的基线与原建议

**2026-12-15 核对结果**　远端主干和常驻工作台均为 [ee26c07](https://github.com/Dikkoo-s-Org/soulflow/commit/ee26c075f889d6664c92e3f88841e551d81f3fa6)。R10 的按许可补验已合并。仍缺足够的真实工单来验证自动修复和整段交付的效果。第四阶段整体仍待验收。

## 下一步

1. **先查失败能否在原权限内修复。** 用 [#469](https://github.com/Dikkoo-s-Org/soulflow/issues/469) 的类型错误和 [#471](https://github.com/Dikkoo-s-Org/soulflow/issues/471) 的断言失败做隔离对照。分别保留不授权、授权且符合条件、诊断落在未改动行三种情况。核对是否只在允许时多派发一次，改码后是否保留原测试意图。不要重派已结束的工单。
2. **补齐开发前的源码依据。** 用 [#426](https://github.com/Dikkoo-s-Org/soulflow/issues/426) 的预算公式核对 R06。先验证能从调用点找到定义，再测模型能否据此改对。R07 复用同一入口，比较给出相关实现和测试前后的重复代码与返工。
3. **连续记录真实交付。** 固定观察范围和截止时间，纳入失败、阻塞和未完成项。遇到只缺验证的 PR，先检查是否有对应许可和可复用结果。按[同一口径](acceptance/automated-development-results.md#下一批怎样记录)更新报告。

以上是建议顺序。开工前重新核对 GitHub、工作台和实际授权。此次检查未发现开放 PR，[#455](https://github.com/Dikkoo-s-Org/soulflow/issues/455)、[#459](https://github.com/Dikkoo-s-Org/soulflow/issues/459) 仍开放，关联的 [#454](https://github.com/Dikkoo-s-Org/soulflow/pull/454)、[#458](https://github.com/Dikkoo-s-Org/soulflow/pull/458) 已合并。先核对原阻塞是否仍存在，避免仅凭工单状态重复派发。

## 各项能力与剩余验证

| 任务 | 已有证据 | 还要核对什么 |
| --- | --- | --- |
| [R01 测试归属](automated-development-reliability-plan.md#r01) | [#437](https://github.com/Dikkoo-s-Org/soulflow/pull/437)、[#438](https://github.com/Dikkoo-s-Org/soulflow/pull/438) 已合并。生成端提示工单号，复核端按工单、提交和验收项核对。 | 持续记录模型漏标、错标和旧记录不匹配。 |
| [R02 断言位置](automated-development-reliability-plan.md#r02) | [#431](https://github.com/Dikkoo-s-Org/soulflow/pull/431) 已合并。Node 断言定位有专项及容器对照。 | 核对真实重试是否收到可信位置并修好原问题。 |
| [R03 保留候选](automated-development-reliability-plan.md#r03) | [#443](https://github.com/Dikkoo-s-Org/soulflow/pull/443) 已合并。重启和清理后可在相同基线上重建修改及新建文件。 | 统计应保留的失败候选中有多少可完整重建。 |
| [R04 从候选续修](automated-development-reliability-plan.md#r04) | [#448](https://github.com/Dikkoo-s-Org/soulflow/pull/448) 已合并。受控首次失败后，真实模型和容器完成第二轮，发布使用模拟接口。 | 验证自然发生的失败能否走到真实 PR。 |
| [R05 质量诊断](automated-development-reliability-plan.md#r05) | [#452](https://github.com/Dikkoo-s-Org/soulflow/pull/452)、[#454](https://github.com/Dikkoo-s-Org/soulflow/pull/454) 已合并。支持新增重复代码、TypeScript 与 Biome 诊断的范围核对。 | 区分能定位、符合修复授权、最终修复成功三个结果。 |
| [R06 定义追踪](automated-development-reliability-plan.md#r06) | [#426](https://github.com/Dikkoo-s-Org/soulflow/issues/426) 有编译器定位试验，见[原基线](automated-development-reliability-plan.md#已有基线)。 | 尚缺开发流程自动提取定义和据此修正的完整证据。 |
| [R07 复用依据](automated-development-reliability-plan.md#r07) | 已有[固定版本源码读取](../src/workbench/frozen-planning-sources.mts)和 [#470](https://github.com/Dikkoo-s-Org/soulflow/pull/470) 的测试清单。 | 还需验证能从报错或需求主动找到同类实现、调用约束和反例。 |
| [R08 受控修正](automated-development-reliability-plan.md#r08) | [#448](https://github.com/Dikkoo-s-Org/soulflow/pull/448)、[#468](https://github.com/Dikkoo-s-Org/soulflow/pull/468)、[#472](https://github.com/Dikkoo-s-Org/soulflow/pull/472) 分别覆盖本机续修、设备失败前态和可选的一次同范围修复。 | 仍需真实获准工单的失败、修正、完整复验及停止条件记录。 |
| [R09 版本与证据](automated-development-reliability-plan.md#r09) | [#458](https://github.com/Dikkoo-s-Org/soulflow/pull/458)、[#461](https://github.com/Dikkoo-s-Org/soulflow/pull/461)、[#463](https://github.com/Dikkoo-s-Org/soulflow/pull/463)、[#465](https://github.com/Dikkoo-s-Org/soulflow/pull/465) 覆盖本机、设备及 PR 续修。普通与集成续修均有隔离回放。 | 补真实线上自动续修和发布的完整轨迹。 |
| [R10 自动补验](automated-development-reliability-plan.md#r10) | [#467](https://github.com/Dikkoo-s-Org/soulflow/pull/467) 已合并。历史回放和隔离运行通过，桌面显示缺项。 | 实测获准的开放 PR，另做连续工单效果评估。 |

**规划相关工作**　P01 的字段长度提示和 P02 的复核时序分别见 [#444](https://github.com/Dikkoo-s-Org/soulflow/pull/444)、[#446](https://github.com/Dikkoo-s-Org/soulflow/pull/446)。P03 已通过 [#450](https://github.com/Dikkoo-s-Org/soulflow/pull/450) 区分候选清单查询与正文读取失败，后续阶段及重启诊断仍需核对。P04 有分阶段用量样本，仍需核对共享用量去重、重试与缺失记录。[#474](https://github.com/Dikkoo-s-Org/soulflow/pull/474) 已实现[按证据选择规划步骤](requirements-workflow.md#自动选择规划步骤)，不能由此推断 P03 和 P04 全部通过。

## 第八批之后的交付

下列五项于 2026-12-15 合入主干。提交链接指向各自的主干 CI。验收范围以对应工单和 PR 为准。

| 工单 → PR | 主干提交与 CI | 行为与边界 |
| --- | --- | --- |
| [#466](https://github.com/Dikkoo-s-Org/soulflow/issues/466) → [#467](https://github.com/Dikkoo-s-Org/soulflow/pull/467) | [495a81c](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49444419951) | 优先复用可信结果。确实缺执行结果时，仅对精确获准的 PR 版本补验。默认关闭，不授予改码或合并权限。 |
| [#412](https://github.com/Dikkoo-s-Org/soulflow/issues/412) → [#468](https://github.com/Dikkoo-s-Org/soulflow/pull/468) | [c36891a](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49449818273) | 记录设备失败前确认的状态。相同回执返回 200，原因不一致返回 409，保留原记录。 |
| [#469](https://github.com/Dikkoo-s-Org/soulflow/issues/469) → [#470](https://github.com/Dikkoo-s-Org/soulflow/pull/470) | [8f563f6](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49451615970) | 本机与设备收到本轮可编辑的专项测试清单，只读资料不取得编辑权。 |
| [#471](https://github.com/Dikkoo-s-Org/soulflow/issues/471) → [#472](https://github.com/Dikkoo-s-Org/soulflow/pull/472) | [282362f](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49460812637) | 原审批可勾选一次同范围修复，默认关闭。每张符合条件的独立设备工单最多额外派发一次，含补丁纠正最多调用模型两次。旧审批不追授。 |
| [#473](https://github.com/Dikkoo-s-Org/soulflow/issues/473) → [#474](https://github.com/Dikkoo-s-Org/soulflow/pull/474) | [ee26c07](https://github.com/Dikkoo-s-Org/soulflow/actions/runs/49466139536) | 首次调研同时判断深度。支持只调研、合并步骤和完整流程。保留文档引用、独立复核和授权。 |

每次相关开发结束，更新对应行的事实、证据和剩余验证。只有实际合并后才登记合并提交。部署版本和使用效果分别回读，未合并或失败的尝试也进入效果记录。
