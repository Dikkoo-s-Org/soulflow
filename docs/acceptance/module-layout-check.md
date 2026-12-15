# 验证目录检查的提示和边界

评审者用本页重放 #504 的目录检查，核对提示能否发现 #503 的原始迁移候选，并识别仍需人工判断的归属。此检查没有产品界面，证据为提交输入、结构化报告和测试结果。

## 固定真实仓库重放

输入为 #503/#504 登记时的 `66b1fc6a1190988c9a952661780785f306660844`。使用本次检查实现运行：

```sh
node scripts/check-module-layout.mjs --all 66b1fc6 --json
node --experimental-strip-types --test 'tests/modules/layout/*.test.mts'
```

2026-12-15 本机重放覆盖源码 240、测试 162、工程脚本 20、资产 8，共 430 个文本文件；422 个代码文件与旧检查的全量口径一致。根外排除 176，无二进制、大文件、链接或子模块排除项。报告 42 条提示，另有 173 条动态加载、资源路径或未分类字面量复核依据；检查主体耗时约 0.69 秒（不含 Node 启动），耗时仅作该机器的观察。普通路径字符串不会被当成调用图边，避免测试中的路径表和示例污染实际使用范围。

下表逐项核对 #503 的迁移前路径。`scattered-test` 的多个候选依据共同导入排序；它们不能直接代替 #503 的人工归属判断。

| 迁移前路径 | 提示 | 归属判断 |
| --- | --- | --- |
| `tests/device-wait.test.mts` | scattered-test | 共同导入偏向交付测试；`tests/worker` 需人工选定 |
| `tests/discovered-issue-planning.test.mts` | scattered-test | 建议包含 `tests/github/workbench`，有跨能力候选 |
| `tests/isolation-evidence.test.mts` | scattered-test | 建议偏向执行与交付；`tests/quality` 需人工选定 |
| `tests/issue-verification.test.mts` | scattered-test | 建议包含 `tests/github/delivery` |
| `tests/pre-pr-amendment.test.mts` | scattered-test | 建议包含 `tests/github/workbench`，有跨能力候选 |
| `tests/project-continuation.test.mts` | scattered-test | 建议包含 `tests/conversation` |
| `tests/ticket-plan.test.mts` | scattered-test | 尚无对应能力测试目录；`tests/planning/tickets` 需人工选定 |
| `tests/vertical-ticket-planning.test.mts` | scattered-test | 跨能力导入；`tests/planning/tickets` 需人工选定 |
| `tests/github/issue-claim.test.mts` | scattered-test | 建议包含 `tests/github/workbench` |
| `tests/github/retry-display.test.mts` | scattered-test | 建议包含 `tests/github/workbench` |
| `tests/fixtures/patch-diagnostics.mts` | dedicated-fixture | 使用者集中于 `tests/patch` |
| `tests/fixtures/github/delivery.mts` | dedicated-fixture | 使用者集中于 `tests/github/delivery` |
| `tests/fixtures/github/workbench.mts` | dedicated-fixture | 当前使用者含待迁移的 retry-display，公共祖先只能定位到 `tests/github`；更细归属需人工或迁移后再判 |
| `tests/fixtures/workbench/demo.mts` | dedicated-fixture | 含经辅助文件间接使用的 `tests/workbench` 场景 |
| `tests/fixtures/workbench/page.mts` | dedicated-fixture | 使用者集中于 `tests/workbench` |
| `tests/fixtures/workbench/element.mts` | dedicated-fixture | 使用者集中于 `tests/workbench` |
| `src/workbench/public/github-issues.mjs` | feature-neighbor | 指向 `public/issue`；保留 app 装配和 HTTP 路由证据 |
| `src/workbench/public/remote-workers.mjs` | feature-neighbor | 指向 `public/monitor`；动态加载和下载链接另需运行验证 |
| `src/execution/isolated-issue-check.sh` | feature-neighbor | 指向 `execution/issue`；挂载路径仍需实际隔离环境验证 |
| `src/execution/quality-diagnostics.mjs` | feature-neighbor | 指向 `execution/issue`；挂载路径仍需实际隔离环境验证 |

20 项均有提示，无路径级漏报；这不等于 20 项目标目录均可自动判定。其余 22 条中，三个 `scripts/check-*` 是独立命令，已确认是前缀启发式的误报，例外保留原命令入口及理由；另 19 条为其他源码与测试的复核候选，未认定为缺陷，也未移动。对这些候选的误报率尚无独立人工标注，不把未知项计作检测准确率。

共享反例实测：`tests/fixtures/planning-quality.mts`、`tests/fixtures/device-ticket-plan.mts`、`src/connections/issue-tracker.mts`、独立下载的 `src/workbench/public/souflow-worker.mjs` 均未出现归组提示。静态图不能证明所有公共契约都会被正确识别，例外判断仍应回到业务职责与实际入口。

## 迁移与增量回归

真实 #503 迁移提交 `5fa1e3c` 已用同一实现重放：`node scripts/check-module-layout.mjs --all 5fa1e3c --json`。源码、测试、脚本、资产仍分别为 240、162、20、8；根外文件随文档增加至 182。提示由 42 降为 20，#503 的 20 个迁移目标全部不再提示；另有 `tests/conversation/publication.test.mts` 和 `tests/github/workbench/stage-backfill.test.mts` 两条共同导入建议因调用图变化而消失。剩余 20 条中仍包含三个独立命令误报，其他项需人工判断。盲区依据为 177 条，主体耗时约 0.67 秒。静态提示消失不能替代 #503 的浏览器与容器验收。

`tests/modules/layout/fixtures.mts` 另固定 #503 的 20 个原始及目标路径，构造真实相对导入、间接夹具、装配入口和跨能力共享反例；不复制业务实现。专项测试先提交迁移前调用图，确认 20 项全部提示，再按目标路径重建并更新相对引用，确认这 20 项在迁移后均无提示。公共夹具、共享契约与下载程序均保留，作为不依赖迁移分支的长期回归。

浅检出测试创建分叉分支、改名、修改、新增、删除、目标分支自身改动，再生成合并提交并以 `--depth 2` 克隆。检查 `HEAD^1` 能区分新增提示与已存在提示，排除目标分支自己的未受影响点位；空格、百分号和换行路径的 GitHub notice 不会拆成额外指令。删除调用方而建议目录不变时，也会用基准侧的引用提示复核。以 `HEAD` 为基准时提示与盲区列表均为空。全仓模式仍列出未改动的历史候选。其他测试核对统计、二进制排除、动态 import、HTTP、挂载依据、例外失效、纯类型引用不重复计边及样例字符串不入图。

读取回归用受控 Git 入口记录 `cat-file` 输入：超过 1 MiB 的对象先按 `ls-tree -l` 尺寸排除，不进入读取命令；5 个各 1 MiB 的文本资产分为至少两批，另一个小源码仍完整计数。实现限制每批 4 MiB 与 128 个对象，避免在排除大资产前触发进程输出上限。

本次专项 7 项通过，硬编码检查 0 违规，类型与 lint 通过（基线有非阻断 info），新测试目录 lint 无诊断。完整 `npm run check` 的类型、lint、规模与查重通过，首次行为测试为 1440 项：1423 通过、11 失败、6 跳过，耗时约 572 秒。11 个失败均完成单文件复验：质量回归 6 项因工作树仅能从祖先目录解析依赖，临时夹具链接到不存在的本地 `node_modules` 而找不到 `jscpd`；用忽略目录链接复用已安装依赖后，该文件 6/6 通过。另 5 个创建交付用例在并发执行时触发 12 秒超时，单文件串行复验对应文件 75/75 通过。未把单文件复验冒充完整检查重跑通过，原有 6 个跳过项未扩大验证范围。

未安装或升级任何依赖，也未修改失败用例的超时或断言。原始完整记录、专项、单文件复验和真实仓库 JSON 报告保留在工作区外受控目录，随交付提供位置。此文档与工程质量说明一起随 PR 审阅，发布到外部知识库待合并后按授权处理。
