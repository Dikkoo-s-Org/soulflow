import assert from "node:assert/strict";
import test from "node:test";
import { explicitDiscussionOnly } from "../../src/planning/conversation/discussion-intent.mts";
import { planningInstruction } from "../../src/planning/conversation/phase-output.mts";

test("[Issue #657] only explicit discussion limits take precedence over a development decision", () => {
  for (const prompt of ["本轮只讨论需求，不要开工", "先讨论方案，暂时不用写代码", "可以，先聊一下需求，没有急着说开工",
    "关于登录功能，本轮只讨论需求，不要开工", "先聊一下需求，\n不急着开工",
    "先聊一下需求，看看有哪些方案，暂时不要开发", "本轮只讨论需求，不要开工。现在开发会有哪些问题？"]) {
    assert.equal(explicitDiscussionOnly(planningInstruction(prompt)), true, prompt);
  }
  for (const prompt of [
    "先聊一下需求，然后开发", "只讨论需求按钮不显示，请修复这个按钮",
    "只讨论需求是按钮文案，请新增这个按钮", "本轮只讨论需求。\n现在开始开发登录功能",
    "本轮只讨论需求。请改为完整规划，输出 PRD", "「只讨论需求，不要开工」是按钮文案，请新增这个按钮", "先聊一下需求，急着说开工", "本轮只讨论需求，现在开始开发",
    "请开发一个文案为只讨论需求的按钮", "验收示例：先聊一下需求，不急着开工",
    "请实现「只讨论需求，不要开工」的入口", "请开发需求评审入口。验收示例：只讨论需求，不要开工",
  ]) assert.equal(explicitDiscussionOnly(planningInstruction(prompt)), false, prompt);
});
