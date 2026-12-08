# 交付与收尾

Issue 记录目标，PR 记录当前差异和验收，GitHub 回执记录合并。只有影响产品行为、权限、共享契约或验收的疑问才需要先找人确认。授权覆盖的本地实现、验证和草稿 PR 可以连续完成。

## GitHub 工单的 Token 回执

认领成员可在工作台「GitHub 工单」展开「Token 回执」。本单用量包括工单核验、已发布草稿的逐单源码复核、上游交接复核、本机或设备开发、重试、PR 续修和交付后的两类复核。关联修复使用原工单的回执。对话级规划、选单、拆单、批次复核和最终未发布的草稿复核归入对话共享用量。统计多张工单时，同一对话的共享用量只计一次。

每轮以 Codex App Server 同一线程、同一轮次的最后有效累计回执为准。缓存输入和推理输出分别包含在输入、输出中。每次重试单独记一轮。中断、旧版本或模型没有回报时显示缺回执或暂无记录。GitHub API、CI 和合并自身不计模型用量。工作台回执只显示实际记录到的 token 数。

设备回执随原派发保存，可重放同一回执。工作台重启后，原设备可补报中断派发的用量，原交付状态仍以已保存的校验和发布回执为准。旧设备可以继续接单，升级后产生的用量才能回传。回退到旧主干时界面暂时没有入口，已写入的工作台记录可供新版读取。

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

先用 `python3 -B scripts/delivery.py pilot 26` 查看资格。主干规则生效后，经授权者可给调用加 `--apply`。入口只接受同仓库指向 `main` 的非草稿 PR，差异只含验收文档或追加回归测试。GitHub 必须确认当前提交符合已启用的合并条件，仍有要求修改的评审时停止。命令以该提交 SHA 执行 squash merge。涉及权限、调度、CI 或生产状态的代码改动仍走普通评审。

试点先把批准与点击合并分开。团队如需免逐单批准，要再确定适用范围和可由平台执行的策略。已经开放的 #26 不会被预览命令合并。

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
