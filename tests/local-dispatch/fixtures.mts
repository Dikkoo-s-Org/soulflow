import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const exec = promisify(execFile);

export const guide = "docs/guide.md";

export const draft = [
  { id: "T1", title: "核对版本", instructions: "读取版本规则", criteria: ["AC-1"], dependsOn: [], sources: [guide] },
  { id: "T2", title: "核对依赖", instructions: "读取依赖规则", criteria: ["AC-2"], dependsOn: [], sources: [guide] },
  { id: "T3", title: "汇总规则", instructions: "汇总前置报告", criteria: ["AC-3"], dependsOn: ["T1", "T2"], sources: [] },
];
