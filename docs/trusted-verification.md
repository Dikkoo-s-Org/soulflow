# 维护者核验的运行验收证据

## 先看复核已经收到的检查结果

在 [#567](https://github.com/Dikkoo-s-Org/soulflow/pull/567) 之后，复核输入中的 `verification:commands` 可以直接显示 Node 全量测试的通过、失败、取消、跳过、待办、总数、套件和耗时。它来自当前提交唯一一次成功的 `npm run check` 命令记录，要求末尾的顶层 TAP 统计完整且自洽。旧回执缺字段、提交不符、统计异常或另有 Jest 记录时不补这行。缺统计不能推断为零。

据此可以省去手工摘抄全检数字。检查某条验收条件时，仍要核对本工单、本验收编号的专项通过记录。全量通过不能补齐缺失或跳过的专项，也不能代替运行验收。确实需要补充同一提交的运行证据时，再按下文准备。

## 同一提交的回放

从 [#538](https://github.com/Dikkoo-s-Org/soulflow/pull/538) 起，可通过下方相同的启动配置加载 `version: 2`。沿用 v1 的工单、计划、PR、有效期和文件摘要绑定，把顶层的 `environment` 移到每条 `results` 内。在原有验收编号、摘要、事实、结果和文件之外，每项补齐下列信息。

| 字段 | 记录方式 |
| --- | --- |
| `testedCommit` | 实际受检提交，须等于 `head` 或 `integration` |
| `runType` | 真机用 `physical`，隔离回放用 `isolated-replay`，替身用 `substitute`，外部接手用 `external-takeover` 并填写 `source` |
| `commands`、`environment` | 记录可公开的命令数组和环境说明 |
| `coverage`、`scope`、`limitations` | 区分 `complete` 和 `partial`，明确实际覆盖和未验证部分 |

两路复核可看见相同的事实和局限。仅在集成后代运行或使用替身得到的通过结果只能作参考。某项验收有部分覆盖或失败记录时，即使另有普通测试通过，该项也不能判为通过。换头、过期或材料摘要变化后需要重新核对。回放清单不能授权返修、合并或读取真实经验。

## 启动配置与原有格式

双机、截图或审计验收不能仅凭测试名称认定通过。维护者先核对实际结果，把可公开的材料放进受控本地目录，再配置 `SOULFLOW_GITHUB_VERIFICATION_EVIDENCE={"path":"/absolute/evidence/manifest.json","sha256":"清单文件的 SHA-256"}`。配置只在启动时读取；模型、PR 和 HTTP 请求均不能创建或批准此包。自定义启动入口可用同样的 `issueDelivery.verificationBundle` 配置。

同一工作台需要加载多份证明时，为同一配置传入非空 JSON 数组，每项保留原有的 `path` 和 `sha256`。工作台按清单里的仓库名和工单号匹配证明。任一项无效，或两项绑定同一仓库和工单，启动会失败并报告对应项的序号。补证时只更新该工单的清单和配置摘要，重启后仅该单因证明更新而重新复核，其他工单继续使用各自的证明。改回原单对象并重启即可恢复单份配置，无需迁移数据库。

清单使用以下结构；占位符不是验收数据，不能直接用作真实结论：

```json
{
  "version": 1,
  "repo": "owner/repository",
  "issue": 1,
  "issueRevision": "原批准 Issue 正文摘要",
  "pull": 2,
  "head": "原 PR 业务提交，40 位 SHA",
  "plan": {
    "id": "原计划 ID",
    "version": 1,
    "quality": { "policy": 1, "flowDigest": "原需求摘要", "batchDigest": "原批次摘要" }
  },
  "integration": "实际运行的集成提交，40 位 SHA",
  "observedAt": "实际执行时间，ISO 8601",
  "expiresAt": "本次证据有效期，ISO 8601",
  "verifiedBy": "核对事实的维护者",
  "environment": "实际机器、应用版本和运行方式的公开说明",
  "publicSafe": true,
  "files": [{ "path": "evidence/observations.md", "sha256": "文件 SHA-256" }],
  "results": [{
    "criterion": "AC-1",
    "criterionDigest": "该项原内容、验证步骤和预期的摘要",
    "outcome": "partial",
    "facts": "已验证的事实与仍未完成的步骤，引用实际结果，不填预期结果代替实测",
    "files": ["evidence/observations.md"]
  }]
}
```

`criterionDigest` 用 `src/workbench/trusted-verification.mts` 的 `verificationCriterionDigest` 对正常复核范围中的 `{ criterion, text, procedure, expected }` 计算。计划、质量摘要和验收条件均取原批准版本，不能自行改写。`integration` 必须是工作台可信本地 Git 仓库已有的提交，程序验证它的祖先包含业务 `head`。这只证明代码来源；实际运行、机器和结果由维护者根据原审计、提交与截图核对，不把 Git 关系冒充实测。

每个验收项只写一条结果。`pass` 表示维护者已核对完整步骤与预期；`partial` 保留实际的部分事实；`fail` 保留失败事实。后两者会进入复核材料，但即使模型引用其它带同一 AC 编号的普通测试，也不能将该项报成完整通过。没有列出的 AC 仍须有其它真实完整验证证据。两类模型复核仍独立判断，包内的 `pass` 不会直接写成复核通过。

材料路径相对清单目录，必须是无链接的普通文件，不能越出目录或指向隐藏目录。支持 `md/txt/json/png/jpg/jpeg/webp`，最多 16 个文件、单个 8 MiB、合计 32 MiB。`publicSafe: true` 表示维护者已检查全部材料可公开；程序不会替代图片隐私检查。模型只收到经过既有脱敏的事实、相对文件名和摘要，不收到原文件内容、图片或视频原件。

启动时固定清单及 SHA；页面状态使用文件元数据缓存，真正复核开始和返回后强制重验文件摘要、有效期与绑定。缺文件、篡改、过期、PR 提交或原计划/验收变化都会停用此证明，旧通过记录不再标为当前。失效包不会阻塞正常复核：新复核仍可用当前代码、规则和真实测试证据，缺少实际验收材料时如实拦截。补证后重新核验并更新清单及配置摘要，再重启工作台。同一业务头会因新包摘要产生一次新的正常复核；重复轮询和重启不会重复执行已完整取得的复核。回执保存包摘要、集成提交和有效期，旧回执只追加保留，可区分当前与历史；不手写成功回执、不修改原业务数据库。
