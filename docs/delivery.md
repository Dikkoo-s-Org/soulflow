# 交付与收尾

Issue 记录目标，PR 记录当前差异和验收，GitHub 回执记录合并。只有影响产品行为、权限、共享契约或验收的疑问才需要先找人确认。授权覆盖的本地实现、验证和草稿 PR 可以连续完成。

## 设备首次失败与原 PR 返修

[设备续修 #539](https://github.com/Dikkoo-s-Org/soulflow/pull/539) 沿用工单原有的设备修复授权。若首次隔离检查只有 Biome 的 `lint/style/useConst` 警告，工作台从原补丁和固定提交恢复受检文件，核对每处警告是否指向新增的真实 `let` 声明。原失败仍可追溯。回执不全、混合错误或授权变化时暂停。复检再次失败后停止，不能把执行过修改算作复检成功。

[原 PR 一次性返修 #540](https://github.com/Dikkoo-s-Org/soulflow/pull/540) 默认关闭。维护者在受信任的启动配置 `SOULFLOW_GITHUB_REVIEW_FIX` 中指定 `mode` 为 `once`，同时填入以下字段。旧手动模式及关联修复确认卡仍可用。

| 绑定对象 | 所需字段 |
| --- | --- |
| 原工单 | `repo`、`issue`、`issueRevision`，正文摘要取自原批准记录 |
| 原 PR | `pull`、`head`、`base`、`baseRevision`，分别固定编号、源提交、目标分支和目标提交 |
| 本轮限制 | `expiresAt` 使用以 Z 结尾的 UTC 时间，`files` 是原批准文件的非空子集 |

两侧复核须齐全。每项阻塞意见都要能引用本轮批准文件的实际增删行，意见只提供修复线索。涉及缺证、测试材料、跨行引文或意见矛盾时可能暂停，请先核对实际改动和[受检证据](trusted-verification.md)。拒绝记录不会因切换配置失效。一次性尝试在准备前记账，错误补丁不再启动第二轮模型，推送结果不明时只回读原 PR。新提交需要新的双审和 CI。移除配置可阻止新尝试，已消耗的尝试仍保留。

## GitHub 工单的 Token 回执

认领成员可在工作台「GitHub 工单」展开「Token 回执」。本单用量包括工单核验、已发布草稿的逐单源码复核、上游交接复核、本机或设备开发、重试、PR 续修和交付后的两类复核。关联修复使用原工单的回执。对话级规划、选单、拆单、批次复核和最终未发布的草稿复核归入对话共享用量。统计多张工单时，同一对话的共享用量只计一次。

每轮以 Codex App Server 同一线程、同一轮次的最后有效累计回执为准。缓存输入和推理输出分别包含在输入、输出中。每次重试单独记一轮。中断、旧版本或模型没有回报时显示缺回执或暂无记录。GitHub API、CI 和合并自身不计模型用量。工作台回执只显示实际记录到的 token 数。

设备回执随原派发保存，可重放同一回执。工作台重启后，原设备可补报中断派发的用量，原交付状态仍以已保存的校验和发布回执为准。旧设备可以继续接单，升级后产生的用量才能回传。回退到旧主干时界面暂时没有入口，已写入的工作台记录可供新版读取。

## 从原对话查看交付复核

工作台发现关联 PR 后，分别启动两个只读 Codex 会话，固定 Issue 正文版本、PR 头提交、比较起点和已批准的计划。代码质量结论引用该提交的代码或测试差异。需求结论逐项引用对应验收条件，判为通过时必须引用与该编号对应的实际测试回执。

对采用仓库标准 Node 检查脚本的工单，交付主机会先在隔离环境中运行本工单改动的测试文件，再执行硬编码与全量检查。工作台记录成功命令的退出结果、专项实际通过的验收用例、全量跳过数及测试声明提供的原因，并随工单和发布头提交保存。复核只接收当前头且仍在改动与授权范围内的专项用例。命令回执用于核对验证过程，跳过、待办、未运行或其他工单的同号用例都不算业务验收通过。未识别的脚本沿用原质量检查，专项证据由维护者补充。历史回执仍可回读。

原对话的「交付复核」可展开两侧结论和引文。新 PR 提交进入新一轮复核，旧结果仍可回查。当前提交缺少验收回执时，界面保留阻塞或证据不足状态。GitHub 的 CI、评审、合并和成员验收按现有流程处理。在首版真机流程中，#107 的续修持续更新原 PR #145，最终提交通过两类复核与 CI。两种复核分别拦截的反例、原对话记录和历史修复单可从验收工单回查。[双维复核验收 #70](https://github.com/DikkooXie/souflow/issues/70) · [首版技术验收与截图](acceptance/issue107-auto-delivery/README.md#首版技术验收结果)

首次复核拦截经批准后，工作台为具体问题创建修复 Issue。同一 PR 在已批准文件范围内继续修复时，待决策优先提供复用原修复单。每轮仍固定本轮提交、复核回执、问题和授权，追加评论之前保存写入意图，回执不明时按同轮标记回读。发起人可为可以单独验收的问题选择另开一张修复单；新增文件范围须另行授权。

PR 合并且最终提交的 CI 和两类复核均通过后，验收成员可在「交付复核」确认。工作台按该次验收核对修复回执与最终提交，只关闭已验证包含修复结果的关联 Issue。升级前已有修复单的交付沿用原收尾流程。

[验收确认入口](acceptance/repair-issue-lifecycle/01-reviewer-acceptance.png)和[关单回执](acceptance/repair-issue-lifecycle/02-repair-closed.png)采集自隔离 Chromium 工作台，后端使用固定样例回执。自动化回归另覆盖修复单复用、评论和关单响应丢失后的回读，以及最终提交不含修复结果时保留工单。

[隔离样例截图](acceptance/delivery-review/01-two-axis-history.jpg)展示代码质量拦截、需求项通过及旧提交历史的回读界面。样例的复核材料使用固定测试数据。

## 首版双机单账号试用

使用两台实体电脑和同一个已登录的 Codex 账号。选择同一个真实仓库里的两张不同工单，分别在各自机器的本地会话与独立 Git 工作区完成开发和测试，提交可追溯到对应 Issue 的 PR。至少验证一次通过 GitHub 的跨机交接：上游 PR 合并后，下游电脑从合并后的提交开始或继续其工单。保存两台电脑各自的执行或测试截图，以及关联 Issue、PR、提交和 CI，核对负责人和工单没有串单。此试用以各自机器本地启动执行，GitHub 承载协作和交接。

[B6 局域网双机实测与截图（PR #42）](https://github.com/DikkooXie/souflow/pull/42)记录 Mac 接入包、两台实体 Mac 在线、只读核验在断线后从 `1/3` 恢复到 `3/3`，以及单次领取。它提供设备接入和恢复的证据。后来用两台 Mac 和同一 Codex 账号实测了不同工单的开发，以及从上游合并提交开始的代码交接。[首版双机验收](acceptance/two-mac-code-handoff.md)。单机同账号多会话已有[实测证据](acceptance/session-account.md)。单机跨账号的[接入和测试记录](acceptance/codex-account-dispatch.md)作为以后多机多账号试验的参考。

## 主干保护

单维护者阶段由维护者按[贡献约定](../CONTRIBUTING.md)核对当前提交的 CI 和复核结论，并作出合并决定。需要接受遗留问题时，在 PR 记录所审阅的提交和理由。souflow 的代码质量与需求兑现复核保留各自的结论。

仓库当前按上述方式合并。若决定启用 GitHub 强制检查，管理员先核对已有规则和 `Quality` workflow 的 `check`，再应用 [main 规则模板](../.github/rulesets/main.json)。模板要求 PR、当前提交的 GitHub Actions 检查和讨论解决，禁止强推、删除和绕过。单维护者阶段所需批准数为零。恢复多人维护后，再启用当前提交的独立批准规则。管理规则和自动删除分支需要仓库管理员权限。

```sh
gh api repos/DikkooXie/souflow/rules/branches/main
gh api --method POST repos/DikkooXie/souflow/rulesets --input .github/rulesets/main.json
gh api --method PATCH repos/DikkooXie/souflow -F delete_branch_on_merge=true
gh api repos/DikkooXie/souflow/rules/branches/main
gh api repos/DikkooXie/souflow --jq .delete_branch_on_merge
```

重复配置前核对已有同名规则，选择更新原规则。PR 合并后本地仍可核对任务分支。

## 低风险合并试点

先用 `python3 -B scripts/delivery.py pilot 26` 查看资格。主干规则生效后，经授权者可给调用加 `--apply`。入口只接受同仓库指向 `main` 的非草稿 PR，差异只含验收文档或追加回归测试。GitHub 必须确认当前提交符合已启用的合并条件，仍有要求修改的评审时停止。命令以该提交 SHA 创建 merge commit，保留 PR 的原始提交。涉及权限、调度、CI 或生产状态的代码改动仍走普通评审。

试点先把批准与点击合并分开。团队如需免逐单批准，要再确定适用范围和可由平台执行的策略。已经开放的 #26 不会被预览命令合并。

## 单机多仓派发

在启用 GitHub 认领的 Codex 工作台设置 `SOULFLOW_GITHUB_REPOSITORIES`。每个仓库绑定一个本机 Git 工作区、各成员的 GitHub 账号，以及对话交付所用的仓内计划路径。工作台校验工作区的拉取与推送地址。代码交付仍沿用各仓的规划、质量复核与授权。

```json
[
  {
    "repo": "owner/first",
    "workspace": "/absolute/first",
    "planPath": "docs/plan.md",
    "members": { "implementer": "github-login" }
  },
  {
    "repo": "owner/second",
    "workspace": "/absolute/second",
    "planPath": "docs/plan.md",
    "members": { "implementer": "github-login" }
  }
]
```

`GET /api/github/repositories` 返回当前成员获准访问的仓库。工作台的 `/api/` 请求用 `?repo=owner%2Fsecond` 选择仓库。例如读取该仓工单用 `GET /api/github/issues?repo=owner%2Fsecond`，启动该仓对话用 `POST /api/workflows?repo=owner%2Fsecond`。现有页面默认进入 `SOULFLOW_PROJECT_GITHUB_REPO`，未指定时使用配置中的第一个仓库。

同号工单、审批和执行记录随仓库分别存储，各仓共享本机 Codex 并发上限。从已有单仓库工作台启用多仓时，先让 `SOULFLOW_PROJECT_GITHUB_REPO` 保持为原工作台的仓库。成功启动后，工作台会保存旧数据库的仓库归属。以后更换默认仓库仍能分别读回原有记录。

每仓可用 `verificationBundle` 配置该仓的可信验收凭据，格式与 `SOULFLOW_GITHUB_VERIFICATION_EVIDENCE` 相同。旧的单仓凭据及恢复设置绑定原仓库。

项目使用仓内 Node 子包时，维护者可为该仓配置 `"repositoryJest": {"packagePath":"tests/e2e","testFile":"report_utils.test.js"}`。工作台使用固定提交中的包清单和锁文件，在独立目录禁用安装脚本后取得依赖，再断网、只读运行该文件的 Jest 专项。验收回执记录包目录、测试文件、通过数和对应 PR 提交。配置仅供本机多仓交付使用。未配置的仓库沿用根目录检查。

多仓认领请求须在正文同时提供 `requestId` 和 `repo`。重试沿用原请求的仓库和标识，保证更换默认仓库后不会把旧请求写到另一个仓库。

## 按批准计划自动补单

`SOULFLOW_GITHUB_STAGE_BACKFILL_FILE` 指向由维护者核准的本机 JSON 文件。批准绑定仓库、阶段、Git 计划原文摘要、建单账号、有效期及任务清单。摘要可用 `git show HEAD:docs/plan.md | shasum -a 256` 计算。将下例的摘要和有效期替换成当前值。

```json
{
  "id": "stage-2-approval",
  "repo": "owner/first",
  "stage": "stage-2",
  "planSha256": "<64 位摘要>",
  "approvedBy": "github-login",
  "expiresAt": 1893456000000,
  "targetQueueDepth": 1,
  "tasks": [
    { "id": "handoff", "title": "补齐交接验收", "body": "完成计划中的交接验收。" },
    { "id": "audit", "title": "补齐审计回读", "body": "已登记原工单。", "issue": 12 }
  ]
}
```

`targetQueueDepth` 默认是 1。候选和等待工单低于该值时，每轮最多补一张。已有工单通过 `issue` 关联，曾自动创建的工单通过其稳定发布标记和本机回执回读。一个仓库只在一台主机运行一个补单控制器。该主机在用户目录的 `.souflow/stage-backfill/` 保留已提交意图，切换阶段或更换工作台审计库时仍使用原记录。批准文件删除、内容变化、到期、计划摘要不符或来源读失败时暂停后续建单。批准更新后重启工作台加载批准。建单后沿用正常工单发现和授权流程。

切换阶段前先核对仓库内尚未确认的建单请求。旧批准撤销后仍可只读补录已创建的工单。旧请求未能核对时暂停新建单。

## 无人合并

`SOULFLOW_GITHUB_AUTO_MERGE` 默认关闭。启用后，工作台只考虑已由授权交付流程提交的非草稿 PR，并核对同一提交的两项评审、目标分支、必需 CI 和 GitHub 的合并状态。遇到无法读取的保护规则、未知检查或不匹配的评审时暂停。

```json
{"repo":"owner/first","base":"main","account":"merge-login","rulesAccount":"rule-reader","branchRestricted":true}
```

`branchRestricted` 表示仓库管理者已在 GitHub 强制限制该专用账号只能向配置的目标分支合并，且该账号不能绕过该分支的保护规则。工作台以 merge commit 保留 PR 的原始提交。GitHub 的合并接口只原子校验头提交 SHA，因此目标分支需启用严格的必需状态检查，并禁止强制推送。配置前在隔离仓库或专用测试分支验证允许和拒绝合并的行为，再核对生产目标分支的规则。工作台在发起请求前再次读取 PR 的目标分支和提交。

如果受限合并账号无法查看经典分支保护，`rulesAccount` 可指定能读规则的本机 `gh` 账号。该账号仅用于读取规则。工作台仍以 `account` 查询工单和 PR、检查状态和发出合并请求。

已有单仓工作台遇到 GitHub 仓库转移时，保留原 `origin`、`SOULFLOW_PROJECT_GITHUB_REPO` 和自动合并的 `repo`，将新地址填入 `SOULFLOW_GITHUB_TRANSFERRED_REPO`。启动时核对新旧地址解析出的 GitHub 仓库 ID 一致。工作台继续从原仓库标识的记录回读历史和合并意图，GitHub 操作使用核验后的新地址。该设置用于单仓工作台。

工作台先保存意图，再标记提交请求。重启后可继续核对尚未提交的意图。已进入提交状态后通过 GitHub 回读合并结果。已合并的 PR 按 GitHub 返回的实际操作者记录。请求结果不确定且 PR 仍开放时保留记录供维护者核对。

## 合并后收尾

```sh
python3 -B scripts/delivery.py closeout 25
python3 -B scripts/delivery.py closeout 25 --config .souflow/delivery.local.json --apply
```

默认预览读取真实的合并提交和主干 CI。写入使用可信本机 JSON，配置从命令或 `SOULFLOW_DELIVERY_CONFIG` 指定，并绑定仓库与 PR。可选项目按需填写。用已合并提交中的截图和 Markdown，收尾不会把未提交的工作区变动发布出去。

```json
{
  "repo": "DikkooXie/souflow",
  "pr": 25,
  "cleanup": true,
  "evidence": "docs/acceptance/example.md",
  "docs": [
    {
      "url": "https://team.feishu.cn/wiki/DocId",
      "title": "交付验收",
      "summary": "本轮通过的行为及边界。",
      "screenshots": [
        {"path": "docs/acceptance/example/result.png", "caption": "验收页面和结果"}
      ]
    }
  ],
  "board": {
    "base": "baseId",
    "table": "tableId",
    "record": "recordId",
    "identityField": "需求名称",
    "identity": "[B5] 需求名称",
    "prField": "关联 PR",
    "evidenceField": "验收证据",
    "before": {"关联 PR": null, "验收证据": null},
    "flowField": "流程",
    "beforeFlow": "需求开发中",
    "expectedFlow": "需求测试中"
  },
  "obsidian": {
    "vault": "/path/to/souflow_knowledge",
    "sourceNote": "wiki/sources/souflow-b5-github-trial.md",
    "cli": "/path/to/claude-obsidian.py"
  }
}
```

- **分支**。仅清理同仓库合入的任务分支。分支产生新提交、被 worktree 使用或合并树对不上时，返回待核对。
- **飞书**。以合并 SHA 定位原页章节，重试时复用。核对回读链接和修订，下载截图并比对 SHA-256。看板回读记录身份与旧值后写入 PR 和证据链接。配置 `beforeFlow` 后，可在旧阶段匹配时将需求推进至测试。部分原生流程需要飞书工作流或界面动作，读回未到目标时入口返回待处理状态。团队验收仍由负责人确认。
- **Obsidian**。在配置的同步目标回读通过后，用已有 LLM Wiki 工具将精简回执追加到现有来源页并登记原件。没有可复用证据的交付可省略此项。

## 为什么这样做

Anthropic 建议把仓库特有知识和验证入口留在短规则里，可执行的约束交给权限、hook 或 CI。OpenAI 建议为强模型删除过细步骤，以按需链接、完成条件和权限边界替代。souflow 用 GitHub 规则约束合并，用 CI 验证行为，用可重试的命令同步证据。
[Claude Code 官方最佳实践](https://code.claude.com/docs/en/best-practices) · [OpenAI 的 GPT-6 Astra 实践](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra) · [GitHub Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
