import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import test from "node:test";
import { readConversationViewScript } from "./fixtures/page.mts";
import { missingReviewEvidence } from "../../src/workbench/issue/validation-evidence.mts";
import { element } from "./fixtures/element.mts";
import { acceptedGoal, type ReadGoalAcceptance } from "../../src/workbench/conversation/acceptance.mts";

test("[Issue #612] [AC-5] 独立回执须覆盖当前整批与全部条件，包括跨单验收", () => {
  const goal = { repo: "a/b", flowId: "goal", batchId: "batch", planId: "p", planVersion: 2,
    requirementsId: "requirements", requirementsVersion: 3 };
  const criteria = ["AC-1", "AC-2", "AC-3"];
  const revisions = [1, 2].map(issue => ({ issue, pull: issue + 2, head: String(issue).repeat(40),
    merge: "a".repeat(40), packetId: "review-" + issue }));
  const report = { id: "integration", goal, revisions, checks: criteria.map(criterion => ({ criterion, passed: true, evidence: "run-" + criterion })) };
  const entries = revisions.map(({ issue, pull, head, merge, packetId }) => {
    const criterion = "AC-" + issue;
    const finding = { status: "pass" as const, summary: "符合验收条件", evidence: [] };
    return { row: { number: issue, criteria: [criterion], pull: { number: pull, head, state: "MERGED", ci: "SUCCESS", merge } },
      review: { packetId, status: "pass" as const, implementation: finding, requirements: { criteria: [{ ...finding, criterion }] },
        key: { repo: goal.repo, issue, pull, head, issueRevision: "i", mergeBase: "b".repeat(40),
          plan: { id: goal.planId, version: 2, quality: { policy: 1, flowDigest: "f", batchDigest: "b" } } } } };
  });
  const read = () => report;
  const verify = (source: ReadGoalAcceptance) => acceptedGoal(source, goal, criteria, entries);
  assert.equal(verify(read), "integration");
  assert.equal(verify(() => undefined), undefined);
  assert.equal(verify(() => { throw Error(); }), undefined);
  assert.equal(verify(() => ({ ...report, goal: { ...goal, flowId: "other" } })), undefined);
  assert.equal(verify(() => ({ ...report, goal: { ...goal, requirementsVersion: 1 } })), undefined);
  assert.equal(verify(() => ({ ...report, revisions: revisions.slice(1) })), undefined);
  assert.equal(verify(() => ({ ...report, checks: report.checks.slice(0, 2) })), undefined);
  assert.equal(verify(() => ({ ...report, checks: report.checks.map(item => ({ ...item, passed: false })) })), undefined);
  const first = entries[0];
  assert.ok(first);
  first.row.pull.ci = "PENDING";
  assert.equal(verify(read), undefined);
  first.row.pull.ci = "SUCCESS";
  first.row.pull.head = "c".repeat(40);
  assert.equal(verify(read), undefined);
});

async function conversationFixture() {
  const [html, source] = await Promise.all([
    readFile(new URL("../../src/workbench/public/index.html", import.meta.url), "utf8"),
    readConversationViewScript(),
  ]);
  const elements = new Map<string, ReturnType<typeof element>>();
  function select(selector: string) {
    const existing = elements.get(selector);
    if (existing) return existing;
    const entry = element();
    elements.set(selector, entry);
    return entry;
  }
  const browser = createContext({ document: { querySelector: select } });
  const createView = runInContext(`${source}\ncreateConversationView`, browser);
  return { html, select, createView };
}

test("[AC-1] [Issue #620] 无待答卡、进展和历史时仍直接展示准备总量及其中的缓存输入", async () => {
  const { select, createView } = await conversationFixture();
  const node = (_tag: string, _class = "", textContent = "") => ({ ...element(), textContent });
  const view = createView(node, node, () => assert.fail("只读摘要不得发起写请求"), { available: false },
    element(), element(), element(), () => {}, () => {});
  const flow = { id: "one", status: "ready", requestedBy: "personal", prompt: "目标", outputs: [],
    project: { plan: { status: "unconfigured" }, github: { repo: "a/b" } },
    preparationUsage: { totalTokens: 180, cachedInputTokens: 63, recorded: 2, missing: 0, running: 0, saving: 0 } };
  const goal = select("#goal-progress");
  for (const plan of [undefined, { status: "blocked", error: "拆单受阻" }, { status: "blocked", error: "整单复核受阻" },
    { status: "submitted", issues: [1, 2] }]) {
    view.render(flow, [], { issuePlans: plan ? [{ ...plan, flowId: flow.id }] : [], deliveryReviews: [], requests: [] });
    assert.equal(goal.hidden, false);
    const rows = goal.children as ReturnType<typeof node>[];
    assert.equal(rows.length, 1);
    assert.match(rows[0]?.textContent ?? "", /准备阶段共享用量.*总计 180 Token.*其中缓存输入 63 Token.*回执完整/);
    assert.doesNotMatch(rows[0]?.textContent ?? "", /243 Token/);
    assert.equal(select("#conversation-issues").open, false);
  }
});

test("[AC-3] [Issue #620] 独立字段缺失、旧快照、部分回执和零值可辨，原地刷新后更新", async () => {
  const { select, createView } = await conversationFixture();
  const node = (_tag: string, _class = "", textContent = "") => ({ ...element(), textContent });
  const view = createView(node, node, () => assert.fail(), {}, element(), element(), element(), () => {}, () => {});
  const flow = { id: "one", requestedBy: "personal", prompt: "", outputs: [], project: { plan: {}, github: { repo: "a/b" } } };
  const goal = select("#goal-progress");
  const render = (preparationUsage?: object) => {
    view.render({ ...flow, ...(preparationUsage ? { preparationUsage } : {}) }, [], { issuePlans: [], deliveryReviews: [], requests: [] });
    return (goal.children as ReturnType<typeof node>[]).map(row => row.textContent).join(" ");
  };
  const complete = { recorded: 1, missing: 0, running: 0, saving: 0 };
  assert.match(render(), /共享用量未知/);
  assert.match(render({ ...complete, recorded: 0 }), /暂无回执.*用量未知/);
  assert.match(render({ ...complete, totalTokens: 0, cachedInputTokens: 0 }), /总计 0 Token.*缓存输入 0 Token.*回执完整/);
  assert.match(render({ ...complete, cachedInputTokens: 20 }), /总计 未知.*缓存输入 20 Token.*完整性未知/);
  assert.match(render({ ...complete, totalTokens: 70 }), /总计 70 Token.*缓存输入 未知.*完整性未知/);
  assert.match(render({ totalTokens: 70, cachedInputTokens: 20 }), /70 Token.*20 Token.*完整性未知/);
  assert.match(render({ ...complete, recorded: 0, missing: 1 }), /总计 未知.*缓存输入 未知.*缺少用量 1 次/);
  const partial = { ...complete, totalTokens: 70, cachedInputTokens: 20, missing: 1, running: 2, saving: 3 };
  assert.match(render(partial), /仅统计已收到的部分.*缺少用量 1 次.*运行中 2 次.*待保存 3 次/);
  const previous = goal.children;
  render(partial);
  assert.equal(goal.children, previous);
  const refreshed = render({ ...complete, recorded: 2, totalTokens: 180, cachedInputTokens: 63 });
  assert.match(refreshed, /180 Token.*63 Token.*回执完整/);
  assert.doesNotMatch(refreshed, /仅统计|待保存|运行中/);
  assert.doesNotMatch(render(), /180 Token|63 Token/);
  view.render(undefined, [], { issuePlans: [], deliveryReviews: [], requests: [] });
  assert.equal(goal.hidden, true);
  assert.equal(goal.children.length, 0);
});

test("[AC-4] [Issue #620] 切换对话、他人目录及验收成员均清除原目标的用量", async () => {
  const { select, createView } = await conversationFixture();
  const node = (_tag: string, _class = "", textContent = "") => ({ ...element(), textContent });
  const view = createView(node, node, () => assert.fail(), {}, element(), element(), element(), () => {}, () => {});
  const goal = select("#goal-progress");
  const render = (id: string, requestedBy: string | undefined, totalTokens: number, role = "implementer") => {
    const flow = { id, requestedBy, outputs: [], prompt: "", project: { plan: {}, github: { repo: "a/b" } },
      preparationUsage: { recorded: 1, missing: 0, running: 0, saving: 0, totalTokens, cachedInputTokens: 12 } };
    view.render(flow, [], { issuePlans: [], requests: [], deliveryReviews: [], member: { id: role, login: "alice" } });
    return (goal.children as ReturnType<typeof node>[]).map(row => row.textContent).join(" ");
  };
  assert.match(render("one", "alice", 180), /180 Token/);
  assert.match(render("two", "alice", 240), /240 Token/);
  assert.doesNotMatch(render("two", "alice", 240), /180 Token/);
  assert.equal(render("one", "bob", 180), "");
  assert.equal(render("one", undefined, 180), "");
  assert.equal(render("one", "alice", 180, "reviewer"), "");
  assert.equal(goal.hidden, true);
});

test("[Issue #645] [AC-1] [AC-2] [AC-3] [AC-4] [AC-5] [AC-6] [AC-7] [AC-8] 原对话按当前工单去重，区分执行、接手与验证", async () => {
  const { select, createView } = await conversationFixture();
  const node = (_tag: string, _style = "", textContent = "") => ({ ...element(), textContent });
  const view = createView(node, node, () => assert.fail("刷新不写入"), {}, element(), element(), element(), () => {}, () => {});
  const flow = { id: "one", requestedBy: "personal", status: "ready", prompt: "原目标", outputs: [],
    project: { plan: {}, github: { repo: "a/b" } } };
  const goal = select("#goal-progress");
  function show(plan?: object, cards: object[] = [], reviews: object[] = []) {
    view.render(flow, cards, { issuePlans: plan ? [{ ...plan, flowId: flow.id }] : [], deliveryReviews: [{ flowId: flow.id, reviews }], requests: cards });
    return [select("#conversation-status").textContent, ...(goal.children as ReturnType<typeof node>[]).map(x => x.textContent)].join(" ");
  }
  for (const planningStarted of [false, true]) {
    view.render({ ...flow, status: "running", planningStarted }, [], { issuePlans: [], deliveryReviews: [], requests: [] });
    assert.equal(select("#conversation-status").textContent.includes("等待确认开工"), !planningStarted);
  }
  assert.match(show({ status: "blocked", error: "缺少授权" }), /缺少授权.*未验证/s);
  const done = { number: 2, stage: "已提交 PR", phase: "submitted", pull: { number: 9, state: "MERGED", head: "a".repeat(40), ci: "SUCCESS" },
    participation: { takeovers: [{ kind: "codex", outcome: "completed", verified: true, head: "d".repeat(40) }], executor: "local" } };
  const waiting = { number: 3, phase: "waiting", stage: "等待上游", waiting: [2] };
  const plan = { status: "submitted", issues: [2, 3], progress: [done, done, waiting], approved: true };
  const text = show(plan);
  assert.match(text, /已完成 1.*等待 1/s);
  assert.match(text, /外部 Codex.*历史提交.*前置 #2/s);
  assert.match(text, /待整体验收/);
  assert.doesNotMatch(text, /自主完成|整体验收完成/);
  const stable = goal.children;
  show(plan);
  assert.equal(goal.children, stable);
  const recovered = { ...done, participation: { ...done.participation, retries: 1, failures: ["隔离检查失败"],
    tests: [{ scope: "专项", passed: 3, skipped: 1 }],
    takeovers: [...done.participation.takeovers, { kind: "manual", outcome: "completed", head: done.pull.head,
      verified: true, paths: ["src/article.mts"] }] } };
  const key = { repo: "a/b", issue: 2, pull: 9, head: done.pull.head };
  const checked = show({ ...plan, progress: [recovered, waiting] }, [],
    [{ number: 2, pull: 9, head: key.head, reviews: [{ key, current: true, recheck: "complete" }] }]);
  assert.match(checked, /同版专项测试通过 3 项.*跳过 1 项.*独立隔离补验完成/s);
  assert.match(checked, /已完成 1.*历史失败 1 次 · 隔离检查失败/s);
  assert.doesNotMatch(checked, /受阻/);
  assert.match(checked, /本机执行.*重试 1 次.*外部 Codex.*历史提交.*人工.*当前提交.*src\/article.mts/s);
  const next = show({ ...plan, progress: [{ ...done, participation: undefined }, { ...waiting, waiting: [], stage: "正在开发", phase: "developing" }] },
    [{ id: "mine", flowId: "one", title: "批准范围", status: "pending" }]);
  assert.match(next, /进行中 1.*待你决定/s);
  assert.match(next, /来源未核实/);
  assert.doesNotMatch(next, /前置 #2|外部 Codex|自主完成/);
  const conflict = show({ ...plan, progress: [done, { ...done, phase: "failed" }, waiting] });
  assert.doesNotMatch(conflict, /已完成 1|外部 Codex/);
  assert.match(conflict, /未知/);
});

test("[Issue #612] [AC-1] [AC-2] [AC-5] 原对话并列展示阻塞与推进，只定位本目标待答卡", async () => {
  const { select, createView } = await conversationFixture();
  const node = (_tag: string, _style = "", textContent = "") => ({ ...element(), textContent });
  const opened: string[][] = [];
  const action = (label: string, _style: string, click: () => void) => ({ ...node("button", "", label), click });
  const view = createView(node, action, () => assert.fail(), {}, element(), element(), element(), () => {}, () => {},
    (...ids: string[]) => opened.push(ids));
  const flow = { id: "one", prompt: "", outputs: [], project: { plan: {}, github: { repo: "a/b" } } };
  const cards = [{ id: "a", flowId: "one", title: "本人决定" }, { id: "b", flowId: "two", title: "别的目标" }];
  const plan = { status: "submitted", flowId: "one", version: 2, issues: [1, 2], progress: [
    { number: 1, stage: "等待可用的授权设备" }, { number: 2, stage: "Codex 正在开发与测试", session: "active" },
  ] };
  const rows = () => select("#goal-progress").children as ReturnType<typeof action>[];
  view.render(flow, cards, { issuePlans: [plan], deliveryReviews: [], requests: cards });
  const text = rows().map(row => row.textContent).join(" ");
  assert.match(text, /#1.*等待可用的授权设备.*#2.*正在开发.*active/s);
  assert.match(text, /待整体验收/);
  assert.doesNotMatch(text, /别的目标/);
  rows().find(row => row.click)?.click();
  assert.deepEqual(opened, [["one", "a"]]);
  view.render(undefined, [], { issuePlans: [], deliveryReviews: [], requests: [] });
  assert.equal(rows().length, 0);
});

test("项目资料保留最近 PR、关联工单和合并提交的展示顺序与链接", async () => {
  const { select, createView } = await conversationFixture();
  const node = (tag: string, _className = "", textContent = "") => ({
    ...element(), tag, textContent, href: "", target: "", rel: "",
  });
  const view = createView(node, node, () => assert.fail("只读展示"), { available: false },
    element(), element(), element(), () => {}, () => {});
  const pull = { number: 7, title: "合并修订", url: "/pull/7", state: "MERGED", head: "a".repeat(40), mergeCommit: "b".repeat(40) };
  const project = { plan: { status: "unconfigured" }, github: { status: "read", pullRequests: [pull] },
    relatedIssues: [{ number: 6, url: "/issues/6", status: "read", source: { title: "工单", revision: "c".repeat(40) } }],
    relatedPullRequests: [pull] };
  view.render({ id: "flow", prompt: "", outputs: [], project }, [], { issuePlans: [], deliveryReviews: [], requests: [] });
  const rows = select("#project-sources").children as ReturnType<typeof element>[];
  const links = rows.flatMap(row => row.children) as ReturnType<typeof node>[];
  assert.deepEqual(links.map(link => [link.href, link.textContent]), [
    ["/pull/7", "#7 合并修订 · 已合并"],
    ["/issues/6", "关联 Issue #6 · 工单 · 开放 · cccccccc"],
    ["/pull/7", "关联 PR #7 · 合并修订 · 已合并 · bbbbbbbb"],
  ]);
  assert.ok(links.every(link => link.target === "_blank" && link.rel === "noreferrer"));
});

test("[Issue #483] [AC-1] 计划读取失败提示恢复方式，已有提案和调研优先", async () => {
  const { select, createView } = await conversationFixture();
  const node = () => element();
  const view = createView(node, node, () => assert.fail("不得触发重试"), { available: false },
    element(), element(), element(), () => {}, () => {});
  const render = (selectionPlanProblem?: string, issuePlans: object[] = [], planning?: object) => {
    view.render({ id: "flow", status: "ready", prompt: "", outputs: [], selectionPlanProblem, planning },
      [], { issuePlans, deliveryReviews: [], requests: [] });
    return select("#conversation-status").textContent;
  };
  assert.match(render("missing"), /尚未开始 GitHub 选单.*缺少项目计划.*重新发起需求/);
  assert.match(render("too-long"), /超过读取上限.*16,000.*重新发起需求/);
  assert.match(render("unreadable"), /无法读取项目计划.*访问权限/);
  assert.doesNotMatch(render("/private/raw-error"), /超过|private|raw-error/);
  assert.equal(render(), "项目文档已就绪。");
  assert.match(render("missing", [{ flowId: "flow", status: "pending" }]), /已选好/);
  assert.equal(render("missing", [], { route: "research-only", steps: [], completed: 0 }), "调研已完成。");
});

test("单条回执匹配提交后，整批汇总还要核对仓库和唯一性", async () => {
  const { matchesCurrentReview, summarizeDeliveryReviews } = await import(
    new URL("../../src/workbench/public/issue/reviews.mjs", import.meta.url).href);
  const entry = { number: 12, pull: 112, head: "a".repeat(40) };
  const key = { issue: entry.number, pull: entry.pull, head: entry.head, repo: "team/project" };
  const review = { key, current: true, status: "pass", implementation: { status: "pass" },
    requirements: { criteria: [{ status: "pass" }] } };
  assert.equal(matchesCurrentReview(entry, review), true);
  for (const mismatch of [{ issue: 13 }, { pull: 113 }, { head: "b".repeat(40) }]) {
    assert.equal(matchesCurrentReview(entry, { ...review, key: { ...key, ...mismatch } }), false);
  }
  assert.equal(matchesCurrentReview(entry, { ...review, current: false }), false);
  const summary = (repo: string, reviews: object[]) =>
    summarizeDeliveryReviews(repo, [entry.number], [{ ...entry, reviews }]).labels;
  assert.deepEqual(summary(key.repo, [review]), ["#12 · 双项通过"]);
  assert.deepEqual(summary("team/other", [review]), ["#12 · 尚未复核"]);
  assert.deepEqual(summary(key.repo, [review, review]), ["#12 · 尚未复核"]);
});

test("AC-1 已派发既有工单和新建工单仅打开本仓本批可见列表", async () => {
  const { html, select, createView } = await conversationFixture();
  assert.match(html, /<details id="conversation-issues"[^>]*>\s*<summary>本轮关联的 GitHub 工单<\/summary>/);
  type ElementStub = ReturnType<typeof element>;
  const node = (tag: string, _className = "", textContent = "") => ({
    ...element(), tag, textContent, href: "", click() {},
  });
  const actionButton = (label: string, className: string, click: () => void) => ({
    ...node("button", className, label), click,
  });
  const opened: { repo: string; issues: number[] }[] = [];
  const github = {
    available: true,
    showIssues(repo: string, issues: number[]) { opened.push({ repo, issues: [...issues] }); },
  };
  const view = createView(node, actionButton, () => assert.fail("查看工单不应发起写请求"),
    github, element(), element(), element(), () => {}, () => {});
  const flow = (id: string, repo?: string) => ({
    id, status: "ready", prompt: id, outputs: [],
    project: { plan: { status: "unconfigured" }, github: repo ? { status: "read", repo } : { status: "unconfigured" } },
  });
  const first = flow("first", "team/first");
  const second = flow("second", "team/second");
  const existing = { flowId: first.id, status: "submitted", issues: [12, 13] };
  const created = { flowId: second.id, status: "submitted", createsIssues: true, issues: [27] };
  const snapshot = { issuePlans: [created, existing], requests: [], deliveryReviews: [], live: true };
  function render(current: ReturnType<typeof flow> | undefined, issuePlans: object[] = snapshot.issuePlans) {
    view.render(current, [], { ...snapshot, issuePlans });
  }
  const details = select("#conversation-issues");
  const list = select("#conversation-issue-list");
  const entries = () => list.children.map(row => (row as ElementStub).children[0] as ReturnType<typeof node>);
  function assertEmpty() {
    assert.equal(details.hidden, true);
    assert.equal(details.open, false);
    assert.equal(list.children.length, 0);
  }

  render(first);
  assert.equal(details.hidden, false);
  assert.deepEqual(entries().map(item => [item.tag, item.textContent, item.href]), [
    ["a", "#12", "https://github.com/team/first/issues/12"],
    ["a", "#13", "https://github.com/team/first/issues/13"],
    ["button", "查看工作台工单", ""],
  ]);
  const firstButton = entries()[2];
  assert.ok(firstButton);
  firstButton.click();
  assert.deepEqual(opened, [{ repo: "team/first", issues: [12, 13] }]);
  details.open = true;
  render(first);
  assert.equal(details.open, true);
  assert.equal(entries()[2], firstButton);

  render(second);
  assert.equal(details.open, false);
  assert.deepEqual(entries().map(item => item.href), ["https://github.com/team/second/issues/27", ""]);
  firstButton.click();
  assert.equal(opened.length, 1);
  const secondButton = entries()[1];
  assert.ok(secondButton);
  secondButton.click();
  assert.deepEqual(opened[1], { repo: "team/second", issues: [27] });
  render(second, [{ ...created, status: "uncertain" }]);
  assert.equal(entries()[0]?.textContent, "#27");

  for (const status of ["selecting", "reviewing", "pending", "authorizing", "blocked", "uncertain", "declined", "empty"]) {
    render(first, [{ ...existing, status }, created]);
    assertEmpty();
  }
  render(first);
  render(flow(first.id));
  assertEmpty();
  render(first);
  // 服务端已按成员过滤，其他对话的工单不能补入当前列表。
  render(first, [created]);
  assertEmpty();
  render(first, [{ ...existing, issues: [] }]);
  assertEmpty();
  render(second);
  github.available = false;
  render(second);
  assert.deepEqual(entries().map(item => item.tag), ["a"]);
  secondButton.click();
  assert.equal(opened.length, 2);
  github.available = true;
  render(first);
  const detached = entries()[2];
  assert.ok(detached);
  render(undefined);
  assertEmpty();
  detached.click();
  assert.equal(opened.length, 2);
});

test("AC-2 按当前提交汇总整批双项复核，轮询保留展开且切换清空旧结果", async t => {
  const { html, select, createView } = await conversationFixture();
  assert.match(html, /<details id="conversation-delivery-summary"[^>]*>\s*<summary id="conversation-delivery-counts">/);
  const node = (_tag: string, _className = "", textContent = "") => ({ ...element(), textContent });
  const unexpected = () => assert.fail("渲染复核汇总不应发起写请求");
  const view = createView(node, node, unexpected, { available: false }, element(), element(), element(), () => {}, () => {});
  const flow = (id: string) => ({
    id, status: "ready", prompt: id, outputs: [],
    project: { plan: { status: "unconfigured" }, github: { status: "read", repo: `team/${id}` } },
  });
  const first = flow("first");
  const second = flow("second");
  const batch = { flowId: first.id, status: "submitted", issues: [12, 13, 14, 15, 16, 17, 18, 19] };
  const other = { flowId: second.id, status: "submitted", createsIssues: true, issues: [12, 21] };
  const head = "a".repeat(40);
  const oldHead = "b".repeat(40);
  const pullFor = (number: number) => number + 100;
  const finding = (summary: string, status: "pass" | "block" = "pass") => ({ status, summary, evidence: [] });
  const receipt = (number: number) => ({
    current: true, status: "pass",
    key: { repo: first.project.github.repo, issue: number, pull: pullFor(number), head,
      plan: { id: `${first.id}/development-plan`, version: 1 } },
    implementation: finding("实现符合工单范围"),
    requirements: { criteria: [
      { criterion: "AC-1", ...finding("首项验收通过") },
      { criterion: "AC-2", ...finding("第二项验收通过") },
    ] },
  });
  const entry = (number: number, reviews: object[] = [receipt(number)]) => ({
    number, pull: pullFor(number), head, running: false, unavailable: false, reviews,
  });
  const withProof = (number: number, expiresAt: string) => {
    const ordinary = receipt(number);
    return { ...ordinary, key: { ...ordinary.key, verification: { expiresAt } } };
  };
  const ordinary = receipt(12);
  const blocked = receipt(13);
  const differentHead = receipt(18);
  const reviews = [
    entry(12, [
      { ...ordinary, key: { ...ordinary.key, repo: second.project.github.repo } },
      { ...ordinary, key: { ...ordinary.key, issue: 99 } },
      { ...ordinary, key: { ...ordinary.key, pull: pullFor(99) } },
      ordinary,
    ]),
    entry(13, [{ ...blocked, status: "block", requirements: { criteria: [
      ...blocked.requirements.criteria.slice(0, 1),
      { criterion: "AC-2", ...finding("第二项验收未通过", "block") },
    ] } }]),
    entry(14, [{ ...receipt(14), current: false }]),
    { ...entry(15), running: true },
    { ...entry(16), unavailable: true },
    entry(17, [withProof(17, "2999-01-01T00:00:00.000Z")]),
    entry(18, [{ ...differentHead, key: { ...differentHead.key, head: oldHead } }]),
    entry(99),
  ];
  function render(current: ReturnType<typeof flow> | undefined, receipts: object[], issuePlans = [batch, other]) {
    view.render(current, [], {
      issuePlans, deliveryReviews: [{ flowId: first.id, reviews: receipts }], requests: [], live: true,
    });
  }
  const details = select("#conversation-delivery-summary");
  const counts = select("#conversation-delivery-counts");
  const next = select("#conversation-delivery-next");
  const list = select("#conversation-delivery-issues");
  const proofs = select("#conversation-delivery-proofs");
  const labels = () => list.children.map(child => (child as ReturnType<typeof node>).textContent);

  render(first, reviews);
  assert.equal(details.hidden, false);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 2/8 · 需求通过 1/8 · 双项通过 1/8");
  assert.equal(next.textContent, "先处理 #13 的复核阻塞。");
  assert.deepEqual(labels(), ["#13 · 复核阻塞", "#14 · 尚未复核", "#15 · 复核中",
    "#16 · 复核回执不可用", "#17 · 附加证明待核对", "#18 · 尚未复核",
    "#19 · 尚未复核", "#12 · 双项通过"]);
  assert.equal(proofs.hidden, false);
  assert.equal(proofs.textContent, "附加证明 · #17");

  details.open = true;
  const originalRows = list.children;
  render(first, reviews);
  assert.equal(details.open, true);
  assert.equal(list.children, originalRows);
  render(first, batch.issues.map(number => entry(number)));
  assert.equal(details.open, true);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 8/8 · 需求通过 8/8 · 双项通过 8/8");
  assert.equal(next.textContent, "全批双项复核通过，请核对验收记录。");
  assert.equal(proofs.hidden, true);
  assert.equal(proofs.textContent, "");

  const singleIssue = [{ ...batch, issues: [12] }];
  render(first, [entry(12, [ordinary, { ...ordinary }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/1 · 需求通过 0/1 · 双项通过 0/1");
  assert.deepEqual(labels(), ["#12 · 尚未复核"]);

  render(first, [entry(12, [{ ...ordinary, status: "incomplete" }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/1 · 需求通过 1/1 · 双项通过 0/1");
  render(first, [entry(12, [{ ...ordinary, requirements: { criteria: [] } }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/1 · 需求通过 0/1 · 双项通过 0/1");

  render(first, [entry(12, [withProof(12, "2000-01-01T00:00:00.000Z")])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/1 · 需求通过 0/1 · 双项通过 0/1");
  assert.deepEqual(labels(), ["#12 · 附加证明待核对"]);

  render(first, reviews);
  render(second, reviews);
  assert.equal(details.open, false);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/2 · 需求通过 0/2 · 双项通过 0/2");
  assert.equal(next.textContent, "核对 #12、#21 的当前提交双项复核。");
  assert.deepEqual(labels(), ["#12 · 尚未复核", "#21 · 尚未复核"]);
  assert.equal(proofs.hidden, true);
  assert.equal(proofs.textContent, "");

  details.open = true;
  render(second, reviews, [batch, { ...other, status: "uncertain" }]);
  assert.equal(details.hidden, true);
  assert.equal(details.open, false);
  assert.equal(counts.textContent, "整批交付复核");
  assert.equal(next.textContent, "");
  assert.deepEqual(labels(), []);

  await t.test("AC-2 当前提交的附加证明回执保留阻塞且不增加通过数", () => {
    const requirementsBlock = (number: number) => {
      const review = withProof(number, "2000-01-01T00:00:00.000Z");
      return { ...review, status: "block", requirements: { criteria: [
        ...review.requirements.criteria.slice(0, 1),
        { criterion: "AC-2", ...finding("第二项验收未通过", "block") },
      ] } };
    };
    const implementationBlock = withProof(18, "2999-01-01T00:00:00.000Z");
    const stale = requirementsBlock(14);
    render(first, [entry(12)]);
    const ordinaryCounts = counts.textContent;

    render(first, [
      entry(12),
      entry(14, [{ ...stale, key: { ...stale.key, head: oldHead } }]),
      { ...entry(15, [requirementsBlock(15)]), running: true },
      { ...entry(16, [requirementsBlock(16)]), unavailable: true },
      entry(17, [requirementsBlock(17)]),
      entry(18, [{ ...implementationBlock, status: "block", implementation: finding("实现存在阻塞", "block") }]),
    ]);
    assert.equal(counts.textContent, ordinaryCounts);
    assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/8 · 需求通过 1/8 · 双项通过 1/8");
    assert.equal(next.textContent, "先处理 #17、#18 的复核阻塞。");
    assert.deepEqual(labels(), ["#17 · 复核阻塞 · 附加证明待核对", "#18 · 复核阻塞 · 附加证明待核对",
      "#13 · 尚未复核", "#14 · 尚未复核", "#15 · 复核中", "#16 · 复核回执不可用",
      "#19 · 尚未复核", "#12 · 双项通过"]);
    assert.equal(proofs.hidden, false);
    assert.equal(proofs.textContent, "附加证明 · #17、#18");
  });
});

test("[AC-2] [Issue #466] 桌面逐项显示运行、断言和实测缺项，CI 不替代验收，旧回执可读", async () => {
  const source = await readFile(new URL("../../src/workbench/public/quality-details.mjs", import.meta.url), "utf8");
  const render = runInContext(source.replace(/^import .*;$/gm, "").replace(/^export /gm, "") + "\nreviewEvidence", createContext({}));
  const messages: string[] = [];
  const node = (_tag: string, _class: string, text?: string) => {
    if (text) messages.push(text);
    return element();
  };
  const criteria = ["设备上线", "浏览器截图", "人工验收"].map((text, index) => ({
    criterion: `AC-${index + 1}`, text, procedure: text, expected: "已核对", description: text, passedTests: 0,
  }));
  const scope = { criteria, files: [], request: "检查桌面" };
  const entry = { number: 466, pull: 467, planVersion: 1, head: "a".repeat(40) };
  for (const executed of [true, false]) {
    const validation = executed ? { commands: [], passed: [], testFiles: [], skipped: [] } : undefined;
    const missing = missingReviewEvidence(scope, criteria, { validation, unattributed: false }, false);
    messages.length = 0;
    render(node, { recheck: executed ? "complete" : "interrupted", evidenceSummary: { criteria, commands: [] }, missing }, entry);
    const text = messages.join("\n");
    assert.match(text, executed ? /已完成当前提交隔离补验/ : /补验中断/);
    assert.match(text, executed ? /缺匹配的通过断言，需补测/ : /缺当前提交运行证据/);
    assert.match(text, /AC-1 .*设备实测/);
    assert.match(text, /AC-2 .*浏览器验收/);
    assert.match(text, /AC-3 .*人工验收/);
    assert.match(text, /GitHub CI 通过.*仍需核对/);
  }
  messages.length = 0;
  render(node, {}, entry);
  assert.match(messages.join("\n"), /未记录依据摘要/);
});
