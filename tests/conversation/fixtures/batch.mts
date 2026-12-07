import type { IssueDetail } from "../../../src/connections/issue-tracker.mts";
import { validation } from "../../fixtures/planning-quality.mts";

export const makeIssue = (number: number, body = "实施并验证。"): IssueDetail => ({
  number, title: `工单 ${number}`, body, url: `https://github.com/a/b/issues/${number}`, assignees: [], pulls: [], state: "OPEN",
});

export const available = new Set(["src/main.mts", "tests/main.test.mts"]);

export const route = "src/route.mts";

export const readable = new Set([...available, route]);

export const up = { number: 1, reason: "首版校验", instructions: "修复校验。", files: ["src/main.mts"], dependsOn: [],
  criteria: ["AC-1"], validation, sourcePaths: [route] };

export const down = { ...up, number: 2, files: ["tests/main.test.mts"], dependsOn: [1] };
