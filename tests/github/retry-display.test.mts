import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { discoveryWorkbench } from "../fixtures/github/workbench.mts";

test("AC-2 单仓入口用同仓参数读回工单，并拒绝其他仓库", async t => {
  const workbench = await discoveryWorkbench(t);
  const endpoint = `${workbench.url}/api/github/issues`;
  const selected = encodeURIComponent(workbench.repo.toUpperCase());
  const response = await fetch(`${endpoint}?repo=${selected}`);
  assert.equal(response.status, 200);
  const snapshot = await response.json();
  assert.equal(snapshot.repo, workbench.repo);
  assert.deepEqual(snapshot.items.map((item: { number: number }) => item.number), [1]);
  assert.equal((await fetch(`${endpoint}?repo=example%2Fother`)).status, 403);
  assert.equal((await fetch(`${endpoint}?repo=${selected}&repo=${selected}`)).status, 422);
});

class Element extends EventTarget {
  open = false;
  hidden = false;
  disabled = false;
  textContent: string;
  href = "";
  children: Element[] = [];

  constructor(text = "") {
    super();
    this.textContent = text;
  }

  showModal() { this.open = true; }
  close() { this.open = false; }
  contains() { return false; }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  querySelectorAll() { return []; }
}

type GithubRequest = { method: string; url: string; body: string | undefined };
type GithubResponse = { ok: boolean; json(): Promise<unknown> };

async function createPanel(respond: (request: GithubRequest) => GithubResponse | Promise<GithubResponse>) {
  const elements = new Map<string, Element>();
  const get = (selector: string) => {
    const value = elements.get(selector) ?? new Element();
    elements.set(selector, value);
    return value;
  };
  const requests: GithubRequest[] = [];
  const storage = new Map<string, string>();
  let timer: (() => void) | undefined;
  const node = (_tag: string, _className?: string, text?: string) => new Element(text);
  const source = await readFile(new URL("../../src/workbench/public/github-issues.mjs", import.meta.url), "utf8");
  const panel = runInNewContext(`${source.replace(/^import .*;\n/gm, "").replace("export function", "function")}\ncreateGithubPanel(node, () => {});`, {
    node, URL, AbortSignal, document: { querySelector: get, createTextNode: (text: string) => new Element(text) },
    crypto: { randomUUID },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setTimeout(callback: () => void) { timer = callback; return 1; },
    clearTimeout() { timer = undefined; },
    fetch: async (url: string, options: { method?: string; body?: string } = {}) => {
      const request = { method: options.method ?? "GET", url, body: options.body };
      requests.push(request);
      return respond(request);
    },
  }) as { showIssues(repo: string, numbers: number[]): void };
  return {
    panel, get, requests,
    click(selector: string) {
      const button = get(selector);
      assert.equal(button.hidden, false);
      assert.equal(button.disabled, false);
      button.dispatchEvent(new Event("click"));
    },
    poll() {
      const callback = timer;
      assert.ok(callback, "面板应注册自动刷新回调");
      timer = undefined;
      callback();
    },
  };
}

const defaultRepo = "example/first";
const targetRepo = "example/second";

function issue(repo: string, number: number, title: string,
  options: { progress?: string; branch?: string; pull?: number } = {}) {
  const { progress = "开发或测试失败", branch, pull } = options;
  return { number, title, url: `https://github.com/${repo}/issues/${number}`, state: "OPEN", assignees: [],
    mode: "delivery", progress,
    ...(branch === undefined ? {} : { target: { branch } }),
    pulls: pull === undefined ? [] : [{ number: pull, url: `https://github.com/${repo}/pull/${pull}`, state: "OPEN", ci: "SUCCESS" }],
  };
}

function snapshot(repo: string, items: (ReturnType<typeof issue> & { retryCount?: number })[], canClaim = false) {
  return { ok: true, json: async () => ({ repo, items, canClaim, conversationEnabled: !canClaim }) };
}

function requestedRepo(url: string) {
  return new URL(url, "http://localhost").searchParams.get("repo");
}

function issueRows(items: Element) {
  return items.children.flatMap(row => {
    const link = row.children[0]?.children[0];
    return link ? [{ title: link.textContent, href: link.href }] : [];
  });
}

function renderedTexts(element: Element): string[] {
  return [element.textContent, ...element.children.flatMap(renderedTexts)];
}

const publishHint = "请先刷新工单状态，核对原分支及关联 PR，不要重复发起发布。";
const repairHint = "已有 PR 与 CI 可能属于上次提交，不能据此认定本次续修已通过。请刷新后核对最新提交及其 CI。";

function rowHints(items: Element) {
  return items.children.map(row => renderedTexts(row).filter(text => text === publishHint || text === repairHint));
}

function renderedLinks(element: Element): { title: string; href: string }[] {
  const own = element.href ? [{ title: element.textContent, href: element.href }] : [];
  return [...own, ...element.children.flatMap(renderedLinks)];
}

function holdResponse() {
  let release!: (result: GithubResponse) => void;
  const response = new Promise<GithubResponse>(resolve => { release = resolve; });
  return { response, release };
}

test("工单面板按实际累计次数显示重试，不把恢复描述为自动执行或补丁格式修复", async () => {
  const repo = "fixture/recovery";
  let retryCount = 1;
  const { click, get } = await createPanel(() => snapshot(repo, [{ ...issue(repo, 2, "下游工单"), retryCount }]));
  click("#open-github");
  await setImmediate();
  const items = get("#github-issues");
  assert.ok(renderedTexts(items).includes("已安排 1 次重试"));
  retryCount = 3;
  click("#refresh-github");
  await setImmediate();
  const texts = renderedTexts(items);
  assert.ok(texts.includes("已安排 3 次重试"));
  assert.doesNotMatch(texts.join("\n"), /自动重试|补丁格式修复/);
});

test("AC-1 普通列表按工单显示发布核对提醒，保留原链接、绿色 CI、手动同步和领取续办", async () => {
  const repo = defaultRepo;
  const branch = "feat/7-abcdef123456";
  const pending = [
    issue(repo, 7, "发布回执待核对", { progress: "待核对", branch, pull: 17 }),
    issue(repo, 8, "尚无关联 PR", { progress: "待核对", branch: "feat/8-123456abcdef" }),
    issue(repo, 9, "续修发布核对", { progress: "正在核对续修发布", pull: 19 }),
    issue(repo, 10, "正常发布", { progress: "已提交 PR", branch: "feat/10-abcdef123456", pull: 20 }),
    issue(repo, 11, "缺少目标", { progress: "待核对" }),
    issue(repo, 12, "无效目标", { progress: "待核对", branch: "feat/12-invalid" }),
    issue(repo, 13, "有目标的续修", { progress: "正在核对续修发布", branch: "feat/13-abcdef123456", pull: 23 }),
  ];
  const recovered = pending.map(item => ({ ...item, progress: "已提交 PR" }));
  let claimAttempts = 0;
  const { click, get, requests } = await createPanel(({ url }) => {
    if (url === "/api/github/issues/claim" && ++claimAttempts === 1) {
      return { ok: false, json: async () => ({ error: "领取回执未确认" }) };
    }
    return snapshot(repo, url === "/api/github/issues" ? pending : recovered, true);
  });
  const items = get("#github-issues");
  click("#open-github");
  await setImmediate();
  assert.deepEqual(rowHints(items), [[publishHint], [publishHint], [repairHint], [], [], [], [repairHint]]);
  assert.ok(renderedTexts(items).includes(`分支：${branch}`));
  assert.ok(!renderedTexts(items).includes("分支：feat/12-invalid"));
  assert.deepEqual(items.children.map(renderedLinks), pending.map(item => [
    { title: `#${item.number} · ${item.title}`, href: item.url },
    ...item.pulls.map(pull => ({ title: `#${pull.number} · 待合并 · CI 通过`, href: pull.url })),
  ]));
  assert.equal(get("#claim-github").hidden, false);
  assert.equal(get("#claim-github").disabled, false);
  assert.equal(get("#refresh-github").textContent, "同步 GitHub");
  click("#refresh-github");
  await setImmediate();
  assert.deepEqual(rowHints(items), recovered.map(() => []));
  assert.deepEqual(requests, [
    { method: "GET", url: "/api/github/issues", body: undefined },
    { method: "POST", url: "/api/github/issues/refresh", body: "{}" },
  ]);
  click("#claim-github");
  await setImmediate();
  assert.match(get("#github-status").textContent, /领取结果未确认/);
  const firstBody = requests[2]?.body;
  assert.ok(firstBody);
  const { requestId } = JSON.parse(firstBody);
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  click("#claim-github");
  await setImmediate();
  const claim = { method: "POST", url: "/api/github/issues/claim", body: JSON.stringify({ requestId, repo }) };
  assert.deepEqual(requests.slice(2), [claim, claim]);
  assert.equal(get("#github-error").hidden, true);
  assert.deepEqual(rowHints(items), recovered.map(() => []));
});

test("AC-1 对话列表轮询恢复后清除两类提醒，切仓时迟到的旧响应不能恢复提醒", async () => {
  const pending = [
    issue(targetRepo, 7, "原仓发布", { progress: "待核对", branch: "feat/7-abcdef123456", pull: 17 }),
    issue(targetRepo, 8, "原仓续修", { progress: "正在核对续修发布", pull: 18 }),
  ];
  const recovered = pending.map(item => ({ ...item, progress: "已提交 PR" }));
  const other = issue(defaultRepo, 7, "新仓同号工单", { progress: "已提交 PR", branch: "feat/7-123456abcdef", pull: 27 });
  const oldRead = holdResponse();
  const newRead = holdResponse();
  let targetResponse: GithubResponse | Promise<GithubResponse> = snapshot(targetRepo, pending, true);
  const { panel, click, get, poll, requests } = await createPanel(({ url }) =>
    requestedRepo(url) === targetRepo ? targetResponse : newRead.response);
  const items = get("#github-issues");
  const readTarget = { method: "GET", url: "/api/github/issues?repo=example%2Fsecond", body: undefined };
  const readOther = { method: "GET", url: "/api/github/issues?repo=example%2Ffirst", body: undefined };

  panel.showIssues(targetRepo.toUpperCase(), [7, 8]);
  await setImmediate();
  assert.deepEqual(rowHints(items), [[publishHint], [repairHint]]);
  assert.deepEqual(renderedLinks(items), [
    { title: "#7 · 原仓发布", href: `https://github.com/${targetRepo}/issues/7` },
    { title: "#17 · 待合并 · CI 通过", href: `https://github.com/${targetRepo}/pull/17` },
    { title: "#8 · 原仓续修", href: `https://github.com/${targetRepo}/issues/8` },
    { title: "#18 · 待合并 · CI 通过", href: `https://github.com/${targetRepo}/pull/18` },
  ]);
  assert.equal(get("#claim-github").hidden, true);
  assert.equal(get("#claim-github").disabled, true);
  targetResponse = snapshot(targetRepo, recovered, true);
  poll();
  await setImmediate();
  assert.deepEqual(rowHints(items), [[], []]);
  assert.deepEqual(issueRows(items), recovered.map(item => ({ title: `#${item.number} · ${item.title}`, href: item.url })));

  targetResponse = snapshot(targetRepo, pending, true);
  assert.equal(get("#refresh-github").textContent, "刷新工单状态");
  click("#refresh-github");
  await setImmediate();
  assert.deepEqual(rowHints(items), [[publishHint], [repairHint]]);
  targetResponse = oldRead.response;
  poll();
  panel.showIssues(defaultRepo, [7]);
  assert.equal(items.children.length, 0);
  assert.deepEqual(requests, [readTarget, readTarget, readTarget, readTarget]);
  oldRead.release(snapshot(targetRepo, pending, true));
  await setImmediate();
  assert.equal(items.children.length, 0);
  assert.deepEqual(requests, [readTarget, readTarget, readTarget, readTarget, readOther]);
  newRead.release(snapshot(defaultRepo, [other], true));
  await setImmediate();
  assert.deepEqual(rowHints(items), [[]]);
  assert.deepEqual(renderedLinks(items), [
    { title: "#7 · 新仓同号工单", href: other.url },
    { title: "#27 · 待合并 · CI 通过", href: `https://github.com/${defaultRepo}/pull/27` },
  ]);
  assert.equal(get("#claim-github").hidden, true);
  assert.equal(get("#claim-github").disabled, true);
});

test("AC-1 非默认仓对话首次打开、轮询和手动刷新都只显示选中的工单", async () => {
  const other = issue(defaultRepo, 7, "默认仓同号工单");
  const selected = issue(targetRepo, 7, "目标仓选中工单");
  const unselected = issue(targetRepo, 8, "目标仓未选工单");
  const { panel, click, get, poll, requests } = await createPanel(({ url }) => requestedRepo(url) === targetRepo
    ? snapshot(targetRepo, [selected, unselected]) : snapshot(defaultRepo, [other]));
  function assertRead(count: number) {
    assert.equal(get("#github-dialog").open, true);
    assert.deepEqual({ count: requests.length, request: requests[count - 1], rows: issueRows(get("#github-issues")) }, {
      count,
      request: { method: "GET", url: "/api/github/issues?repo=example%2Fsecond", body: undefined },
      rows: [{ title: "#7 · 目标仓选中工单", href: selected.url }],
    });
  }

  panel.showIssues(targetRepo.toUpperCase(), [7]);
  await setImmediate();
  assertRead(1);
  poll();
  await setImmediate();
  assertRead(2);
  assert.equal(get("#refresh-github").textContent, "刷新工单状态");
  click("#refresh-github");
  await setImmediate();
  assertRead(3);
});

test("AC-2 普通列表保留同步与认领续办请求，切仓时忽略旧回包并补读新仓", async () => {
  const oldIssue = issue(defaultRepo, 7, "旧仓工单");
  const newIssue = issue(targetRepo, 7, "新仓工单");
  const oldRead = holdResponse();
  const newRead = holdResponse();
  let claimAttempts = 0;
  const { panel, click, get, requests } = await createPanel(({ url }) => {
    if (url === "/api/github/issues/claim" && ++claimAttempts === 1) {
      return { ok: false, json: async () => ({ error: "模拟认领回执未确认" }) };
    }
    const repo = requestedRepo(url);
    if (repo === defaultRepo) return oldRead.response;
    if (repo === targetRepo) return newRead.response;
    return snapshot(defaultRepo, [oldIssue], true);
  });
  const items = get("#github-issues");
  click("#open-github");
  await setImmediate();
  assert.deepEqual(issueRows(items), [{ title: "#7 · 旧仓工单", href: oldIssue.url }]);
  assert.equal(get("#refresh-github").textContent, "同步 GitHub");
  click("#refresh-github");
  await setImmediate();
  click("#claim-github");
  await setImmediate();
  assert.match(get("#github-status").textContent, /领取结果未确认/);
  const firstClaimBody = requests[2]?.body;
  assert.ok(firstClaimBody);
  const { requestId } = JSON.parse(firstClaimBody);
  assert.match(requestId, /^[a-f0-9-]{36}$/);
  click("#claim-github");
  await setImmediate();
  assert.equal(get("#github-error").hidden, true);
  const claim = { method: "POST", url: "/api/github/issues/claim", body: JSON.stringify({ requestId, repo: defaultRepo }) };
  assert.deepEqual(requests, [
    { method: "GET", url: "/api/github/issues", body: undefined },
    { method: "POST", url: "/api/github/issues/refresh", body: "{}" },
    claim,
    claim,
  ]);

  const oldRequest = { method: "GET", url: "/api/github/issues?repo=example%2Ffirst", body: undefined };
  const newRequest = { method: "GET", url: "/api/github/issues?repo=example%2Fsecond", body: undefined };
  panel.showIssues(defaultRepo, [7]);
  panel.showIssues(targetRepo, [7]);
  assert.deepEqual(requests.slice(4), [oldRequest]);
  assert.equal(items.children.length, 0);
  oldRead.release(snapshot(defaultRepo, [oldIssue]));
  await setImmediate();
  assert.deepEqual(requests.slice(4), [oldRequest, newRequest]);
  assert.equal(items.children.length, 0);
  newRead.release(snapshot(targetRepo, [newIssue, issue(targetRepo, 8, "新仓未选工单")]));
  await setImmediate();
  assert.deepEqual(issueRows(items), [{ title: "#7 · 新仓工单", href: newIssue.url }]);
});
