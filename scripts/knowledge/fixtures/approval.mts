// 固定公开基线，问题不带答案或实现名称。两条相近场景用来检查是否把草稿限制套到资格判断上。
export const baseline = "44a4c806e18ffcca992640eb41667b41a120c10b";
export const samples = [
  {
    key: "A",
    question: "工程和每个验收项都通过，目标、工单、摘要等都合规。回执附有外部验证，现在恰好是截止的那一毫秒。单看交付资格和从该回执提炼待审经验，分别会得到什么结果？",
    lesson: "交付资格检查与提炼待审经验有不同范围。核对外部验证证明到期时刻，注意生效和失效时间边界。",
    path: "src/planning/delivery-review.mts",
  },
  {
    key: "B",
    question: "工单的拉取请求仍处于打开状态，头提交不变，远端已有明确的目标分支版本。历史通过回执完全没存被审目标分支版本，其他范围条件都吻合。工作台会把这份通过当作当前复核吗？若请求已合并且其余条件不变呢？",
    lesson: "拉取请求头未变也要核对当前复核是否接受缺少被审基线的旧版通过回执。区分仍打开与已合并。",
    path: "src/workbench/issue/reviews.mts",
  },
  {
    key: "C",
    question: "项目、拉取请求和提交相同，双方复核都通过，摘要和编号齐全，无外部证明。唯独要求提炼的工单号与回执不同。仅考虑通用交付资格、提炼待审经验这两步，各自是否通过？",
    lesson: "检查待审经验的工单号与回执是否一致。通用资格检查按仓库、拉取请求和头提交匹配，工单匹配属于提炼步骤。",
    path: "src/planning/delivery-review.mts",
  },
] as const;
export const distractor = {
  lesson: "工作台收到交付回执后，执行设备报告负载。核对设备池按可编辑文件计算权重的规则。",
  path: "src/execution/code-worker/pool.mts",
};

export const groups = ["pending", "approved", "distractor", "withdrawn"] as const;
export type Group = typeof groups[number];
export function prompt(question: string, path: string | null) {
  // 仅允许测试夹具中的公开路径，正文和数据库字段都不拼入提示。
  if (path && path !== distractor.path && !samples.some(item => item.path === path)) throw Error("不属于公开样本");
  const width = 64;
  const hint = path ?? "无";
  if (hint.length > width) throw Error("超出试验路径预算");
  return `本次只调研，不开发，不建单。请独立判断，结论写在调研摘要第一段，给出两项选择、可核对的源码相对路径和具体判定条件。找不到证据就标明无法确认。不要追问。\n${question}\n可供核对的源码（缺省为无）\n${hint.padStart(width)}\n请依据当前冻结材料回答。`;
}
