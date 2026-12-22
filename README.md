# souflow

Souflow 为一人公司保管可核验的企业经验，记录已获授权的操作及结果，帮助中断的任务安全恢复。日常工作先直接交给 Codex 和现成工具。只有它们处理不了或自研确有成本优势的部分，才值得在这里维护。

**个人工作台现已支持[口述成文](docs/acceptance/content/README.md)。** 在单仓个人 Codex 工作台打开「内容运营」，用系统听写讲一次想法，核对原话、修改文章、预览并导出。工作台也支持对话、集中决策和 Codex 工单执行。

## 在本机体验

使用 Node.js 22.17.1 或更高版本，在仓库根目录启动演示工作台：

```sh
npm ci --ignore-scripts
npm run dev
```

打开 `http://127.0.0.1:4173`，输入「继续推进 souflow 首版开发」，体验从需求到规划文档的过程。点击「待决策」可以在同一处处理多个对话的问题。演示模式使用样例响应。

要让本机 Codex 实际工作，先停止演示服务，确认本机 Codex CLI 已登录，再运行 `npm run dev:codex`。此方式复用已有 Codex 登录。要让规划读取指定计划，可在本地 `.env` 用 `SOULFLOW_PROJECT_PLAN` 指向仓库中已提交的 Markdown 文件。模型、并发和成员身份的配置见[环境变量示例](.env.example)和[工作台运行说明](docs/architecture.md)。

## 目前已经实测的能力

在单仓个人工作台可选择启用[项目经验](docs/project-knowledge.md)。Souflow 整理待审候选，只有本人或获委托的本机 Agent 批准的当前有效版本可供本机检索。向模型发送摘录还需核对用途许可。配置独立的 PostgreSQL 库后再启用。

要体验 GitHub 工单认领，可在 Codex 工作台启用 GitHub 连接，绑定本机 gh 账号。领取后可以在同一张工单上核对 GitHub 负责人、Codex 核验进度和关联 PR。[配置与操作](docs/architecture.md#在工作台认领-github-工单)

| 能力 | 实际观察与证据 |
| --- | --- |
| GitHub 工单认领 | 两个有写权限的账号在同一工作台同时领取真实 Issue，只有一位成为负责人，只派发了一次本机 Codex 核验。重启后保留原报告和关联 PR。[双账号实测与截图](docs/acceptance/b5-github.md) |
| 对话续推与规划 | 在固定的项目提交上读取计划和近期 PR，运行五阶段规划，处理澄清卡并归档产物。另一次只读工单试跑中，常规任务使用 Sol，跨模块任务使用 Astra，两者均产出报告。[项目续推与模型选择 · PR #11](https://github.com/DikkooXie/souflow/pull/11) |
| 本机并行与可视化 | 两张独立代码工单在本机 Codex 的独立会话和工作区生成补丁。调度面板另用两条并行核验会话实测，能查看正在运行的工单及等待前置报告的工单。[并行代码执行 · PR #8](https://github.com/DikkooXie/souflow/pull/8) · [调度面板 · PR #16](https://github.com/DikkooXie/souflow/pull/16) |
| 依赖与双成员验收 | 前置补丁等待验收时，下游代码工单保持等待。验收成员批准、实施成员继续派发后，下游使用指定版本的补丁。两位成员在同一台机器的独立浏览器环境中实测了权限、退回和最终验收。[依赖派发 · PR #14](https://github.com/DikkooXie/souflow/pull/14) · [成员验收 · PR #15](https://github.com/DikkooXie/souflow/pull/15) |
| 中断恢复 | 强制重启工作台后找回原批次和待验补丁；单独断开 App Server 后，旧澄清答复被拒，恢复时收到新问题。离线恢复数据库和产物目录后，两份补丁的摘要均与原记录一致。此轮规划响应和拆单固定，两张代码工单由本机真实 Sol 会话执行。[验收记录与三张截图](docs/acceptance/b4-recovery.md) |
| 操作审计 | 本机 SQLite 记录已提交的需求、决定和已登记的界面操作。演示场景中反复切换视图后，看板给出优化线索，重启后仍能查看历史。[审计看板 · PR #5](https://github.com/DikkooXie/souflow/pull/5) |
| 同一 Codex 账号的多会话 | 在同一个本机登录下，两张核验工单并行，第三张等到两份报告就绪后才启动。调度面板显示各自的会话和共同的账号标记，重启后仍可核对原工单。[实测与截图](docs/acceptance/session-account.md) |
| 局域网设备交接 | 两台实体 Mac 连接同一 Wi‑Fi。第二台接单后断线，工作台保留原工单和已回传的进度，重连后核验完成。[接入说明](docs/architecture.md#局域网接入设备) · [双机实测与截图](docs/acceptance/lan-device-handoff.md) |

![工作台重启后，验收成员查看恢复的批次并完成最终验收](docs/acceptance/b4/05-restored-final-acceptance.png)

## 首版怎样才算达标

验收从一句 **「继续推进 souflow 首版开发」** 开始。操作者已经确认开发计划，接下来由调度器决定做哪张工单、开几个会话、何时接续。整条链路以真实仓库和真实账号验证。

| 场景 | 通过条件 |
| --- | --- |
| 认领真实工单 | 识别续推意图，根据计划拆单、标明依赖。通过通用连接层，用有权限的 GitHub 账号主动认领一张无人负责的 Issue，回读 assignee 后派发。重复事件只启动一次；与真人同时认领时能识别冲突。 |
| 同账号多会话，优先验收 | 同一个 Codex 账号下，独立工单可同时开工，有依赖的工单等待。会话数随可开工工单和可用资源变化。页面能从设备查到账号、会话、工单与进度。 |
| 派发前质量校验 | PRD、开发计划和工单能追溯到同一轮需求和验收项。发现影响范围、可行性或验收的缺口时拦截派发并指出具体问题。计划改版后重新校验受影响的产物。[校验方式](docs/requirements-workflow.md#派发前质量校验) |
| 双机单账号代码协作 | 两台实体电脑各用同一 Codex 账号，在独立工作区完成不同的真实工单、测试和关联 PR。通过 GitHub 验证一次跨机交接。[首版试用条件](docs/requirements-workflow.md#首版双机单账号试用) |
| 从开发到 PR | 按工单调研、比较方案、实现、测试并打开关联 Issue 的 PR，附验收证据。单张工单的执行授权止于开 PR。上游合并后，调度器从合并后的代码自动唤醒下游；上游关闭且未合并时，保留等待原因。 |
| 集中决策与审计 | 影响需求、架构或验收的取舍集中提交给人，其他独立工单继续。用户输入、澄清、点击、页面切换、认领、派发、失败、重试及交付都有可关联的记录，能从一次请求追到对应 PR。 |

已用两张有依赖的真实 Issue 实测。从「继续推进 souflow 首版开发」出发，工作台读取首版计划，自主选单并标明依赖。确认待决策后，本机 Codex 在独立工作区完成上游工单，工作台开出关联 PR 并同步 CI。上游经评审合并后，下游自动唤醒，在另一个工作区完成开发和测试并开出关联 PR，中途无需人工重试或补交。[对话选单与接力实测](docs/acceptance/conversation-github-delivery.md#单句续推与自动接力复验) · [本机交付计划复验](docs/acceptance/b5-delivery.md)

2026 年 11 月 29 日，首版双机开发链路通过技术验收。原对话创建三张工单，两台 Mac 并行执行上游约 75 秒，上游合并后下游只启动一次。工作台对最终 PR 的同一提交分别复核实现质量和需求兑现。新人从受保护的个人主页配对自己的 Mac，浏览器经受信转发访问，设备通过 HTTPS 接单。团队业务验收、正式发布和真实多账号派发仍需单独验证。[双机技术验收与截图](docs/acceptance/issue107-auto-delivery/README.md#首版技术验收结果) · [设备接入实测](docs/acceptance/issue107-auto-delivery/pair-ui-evidence.json) · [账号调度验收](docs/acceptance/codex-account-dispatch.md)

日常维护本仓库默认直接使用 Codex。验证 Souflow 能否减少人工传话、切换会话和接手时，按[直接交付对照](docs/automated-development-reliability-plan.md#原生-codex-直接交付对照)衡量。体验工作台的跨对话并行、成员验收和审计回读，见[单 Mac 试用与验收步骤](docs/acceptance/single-mac-business-trial.md)。

## 每个模块如何选择方案

先试直接交付，找出负责人仍需反复处理的步骤，或原工具无法保障的结果。比如两个人同时认领同一张工单时，即使 GitHub 允许多人指派，也只应启动一次执行。能靠平台原有能力解决就用平台，确有缺口再做最小改动。把取舍写进已有工单或 PR，按风险补充权限、并发、恢复和回退验证。[开发质量规范](docs/engineering-quality.md) · [贡献指南](CONTRIBUTING.md)

## 企业知识怎样从真实开发中积累

复用前核对来源、版本、适用范围和授权。后续任务实际少了哪些返工，才是衡量经验价值的依据。企业经验被撤回或失效后停止引用。个人记忆、原始口述和未授权资料不自动进入项目库。详见[项目经验](docs/project-knowledge.md)和[工程知识入口](docs/wiki/Home.md)。

## 当前业务

个人内容运营先验证一份作者认可的图文。写作、排版、配图、选曲优先使用原生 Codex 与专业工具。发布权限尚未验证，现有工作台可改稿和导出。自动开发只维护已有交付和验收，不要求新业务先接入调度。查看[逐项取舍和验证依据](docs/long-term-development-plan.md)。
