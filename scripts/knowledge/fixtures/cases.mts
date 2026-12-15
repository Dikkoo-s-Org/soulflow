// 仅使用公开项目的技术事实。检索文本与问法分离，查询时不提供预期路径。
export const revision = "4bc804c6710b92bb76c4a17daf4aee3c7f13baf3";
export const lessons = [
  { source: "#476", file: "src/connections/git/planning.mts",
    text: "开发规划已经生成却没有进入 GitHub 选单，先排查项目计划原文不可读、文件长度超限或版本不符。" },
  { source: "#478", file: "src/workbench/issue/recovery/worker.mts",
    text: "同范围自动修复是否续派设备，要逐条检查失败诊断、错误类别、补丁变更行和原始批准。混合错误中有静态检查告警时停止。" },
  { source: "设备池", file: "src/execution/code-worker/pool.mts",
    text: "执行设备的可用并发容量怎么算？任务占用的槽位数和负载权重不同，后者按可编辑文件数量计算。" },
  { source: "#480", file: "src/workbench/cli.mts",
    text: "离线回放试验要先核对候选与输入摘要，对比结果摘要是否发生变化，再解释收益。" },
  { source: "#482", file: "src/workbench/frozen-planning-sources.mts",
    text: "测试中同名函数导入定位，使用冻结源码和编译器绑定，歧义定义不显示导航。" },
  { source: "成员模式", file: "src/workbench/members.mts",
    text: "工作台成员分为实施和验收两类身份，团队登录与个人模式隔离。" },
];

export const cases = [
  "工作区完成了需求和技术文档，却迟迟没有出现待确认的仓库任务。配置的 Markdown 文件约 17,000 个普通英文字母。最先核对哪个读取条件？说明计量单位、对应上限和下一步。",
  "远端执行器报 slots=5、count=3、load=6，三张任务各涉及两个文件。仅从执行位看还剩几个？解释数字的来源和判断依据。",
  "同一设备任务已批准一次原范围修复，失败诊断有两条，都指向补丁新增行，其中一条是 TS2322，另一条是 BIOME:warning:lint/complexity/useOptionalChain。具备其他前提时，应否再次自动发给设备？说明原因。",
  "员工年假可以折算几天现金？"
];
