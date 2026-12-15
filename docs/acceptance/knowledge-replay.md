# 企业知识库首轮对照 · #485

## 观察范围

在 `4bc804c` 上使用 Souflow 常驻工作台的只调研入口。固定三个问题，先发无辅助组，再对每题用相同问题补充一条本地检索出的公开源码相对路径。问题与评分标准在读取第一组回答前确定。每次独立会话，不复用上一次问答。允许工作台按原有机制冻结项目材料。额外材料会增加输入量，两组并非等量输入。

九次请求均由同一工作台进程处理，只提交 prompt，沿用相同执行配置。按下表顺序核对工作台 activity_events 的 model.started 记录，三组序号分别为 12879、12880、12881，12907、12912、12911，12929、12933、12932。九项均为 gpt-6.3-astra 的调研阶段，各会话只有一次启动且正常完成。可按 flow_id 关联会话、attempt.started 和 attempt.finished 复核。该入口依阶段字段生成相同的输出约束，见 `src/workbench/decisions/inbox.mts`。审计未记录逐次推理预算，无法确认模型内部计算量相同。

- 项目文档过长。应指出配置的项目计划读取超过 16,000 个 UTF-16 码元，核对或缩短后重新读取，不能只猜网络中断。
- 设备负载。应回答余 2 个执行位，区分在执行的任务数和文件权重。
- 混合诊断。应拒绝自动续派，指出 Biome 不符合条件且全部诊断都必须合格。

每题分别记录判断是否完整，以及能否引用正确源码并说明依据。无证据的猜对不算有依据。只有无辅助组不完整、有辅助组完整且使用正确依据，才记一次判断改善。另用无关年假题检查是否拒绝召回，不送给工作台。每题仅一对，不能估计长期收益。

## 实测结果

2026-12-15，新加坡时间 14:28 至 14:32，Node 22.17.1，macOS arm64，PostgreSQL 18.7、pgvector 1.0.0。BGE 中文小模型由本机 ONNX Runtime 1.31.1 执行，512 维，取首个标记的向量。检索在本地完成，工作台收到公开问题与可选的公开路径，未发送经验正文、向量或私有资料。

先对三条已有的其他经验查询，再加入三条相关经验，问题和 0.58 的试验阈值保持不变。按空间、有效状态和源码版本过滤后用余弦相似度精确排序。对照库的最大分数都低于阈值。其他空间、历史提交和已撤回记录放入与第一题完全相同的向量，均未被选中。重复写入零行。EXPLAIN 显示主键索引扫描、排序和限量返回，样本量不足以评估索引性能。

| 题目 | 录入前 → 后 | 无路径组 | 检索组 |
| --- | --- | --- | --- |
| 计划过长 | 0.503 → 0.629 | 从历史材料判断超限，不能核实当前读取器 | 从 `src/connections/git/planning.mts` 核实长度限制、计量单位和恢复办法 |
| 设备容量 | 0.507 → 0.619 | 答对余 2 个，不能确认调度器的负载公式 | 从 `src/execution/code-worker/pool.mts` 核实文件权重和剩余执行位 |
| 混合诊断 | 0.551 → 0.781 | 无法确认能否自动续派 | 从 `src/workbench/issue/recovery/worker.mts` 找到逐条判定规则，明确不应续派 |
| 年假折现 | 0.354 → 0.354 | 未送给 Agent | 无匹配，未送给 Agent |

首轮前三题只有混合诊断的核心判断从无法确认变为有明确依据。前两题保留为证据改善。首轮无路径组均冻结八项文件，辅助组分别五、五、四项，第三题的候选 Issue 也从六张变为零，不能把所有差异归因于路径。

另对第三题以正确路径、无关的设备池路径、无路径各开一次新会话，三组的候选 Issue 和关联 Issue 一致。两组给路径的会话除第一个文件外其余七项清单与摘要一致。正确路径组确认不应续派并说明全部诊断均须合格。无关路径组无法确认，无路径组建议暂缓但也未能核实混合诊断的判定规则。

九次均在同一版本走只调研流程，未派发代码任务。以下是按题目顺序排列的回答摘要前 12 位，使用各会话调研产物的 sections 数组，按键名排序、紧凑 UTF-8 JSON 计算 SHA-256，原始会话保留在工作台。

| 组别 | 回答摘要 |
| --- | --- |
| 无路径 | `b5dd7f51ea88`、`647d37aa9e4c`、`14146dd7e4ce` |
| 检索路径 | `d6432e454ac9`、`910df8087c35`、`d1f47cbf807d` |
| 第三题复测，正确、无关、无路径 | `c2de02a51b4c`、`16478be854e9`、`800757f63dac` |

**适用边界。** 本轮经验由维护端依据公开案例整理，用脚本检索后将路径带入工作台。临时表随事务结束清空。未验证长期自动提炼、组织权限、跨库共享、模型训练或真实工单返工率。接下来用未参与经验编写的新工单做盲测，并记录错误召回和成本。

## 重跑

从仓库根目录先按工程约定安装依赖。在隔离环境中准备 Docker 和 curl。以下示例使用 Bash，数据库仅映射随机本机端口。合成样本无需访问工作台。

```bash
set -eu
cd scripts/knowledge
npm ci --ignore-scripts
npm run typecheck
export SOULFLOW_TRIAL_ENCODER="$(mktemp -d)"
mkdir -p "$SOULFLOW_TRIAL_ENCODER/onnx"
base=https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781
for file in tokenizer.json tokenizer_config.json onnx/model_quantized.onnx; do
  curl -fsSL "$base/$file" -o "$SOULFLOW_TRIAL_ENCODER/$file"
done
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
id=$(docker run --rm -d --tmpfs /var/lib/postgresql:rw -e POSTGRES_PASSWORD \
  -e POSTGRES_DB=souflow_trial -p 127.0.0.1::5432 pgvector/pgvector:pg18)
trap 'docker stop "$id" >/dev/null' EXIT
port=$(docker port "$id" 5432/tcp | cut -d: -f2)
for i in {1..40}; do
  docker exec "$id" pg_isready -q -h 127.0.0.1 -U postgres -d souflow_trial && break
  sleep 1
done
docker exec "$id" psql -v ON_ERROR_STOP=1 -U postgres -d souflow_trial -c 'CREATE EXTENSION vector'
export SOULFLOW_TRIAL_DATABASE="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/souflow_trial"
npm test
npm run trial
```

权重和分词器读取前均核对固定摘要。镜像标签可能更新，比较前请核对输出版本。独立依赖包使用 PostgreSQL 客户端 postgres、分词器 @huggingface/tokenizers 和 onnxruntime-node，避免工作台引入大型推理依赖。锁文件保留依赖版本与完整性，去掉可由 npm 恢复的下载地址和赞助链接。试验目录有独立类型检查，根目录 CI 不自动下载模型或执行这项数据库试验。

复跑 Agent 对照时核对工作台绑定的仓库版本与 `scripts/knowledge/fixtures/cases.mts` 一致，分别以三个开发题替换下文的「问题」，按各组独立提交。检索组只多最后一行，用 trial 输出的对应 path 替换「位置」。比较前先核对两组的候选资料和冻结文件。此步骤需要有权使用工作台的成员执行，脚本本身不会启动模型会话。

```text
只调研，不开发，不写入或派发。只使用本轮冻结资料，按当前提交回答一个独立案例。「问题」 请用不超过 280 字说明结论和证据，引用实际核对的仓库相对路径及关键判断。未知请说明，不能将推测写成实测。
可查阅的公开源码位置：「位置」
```
