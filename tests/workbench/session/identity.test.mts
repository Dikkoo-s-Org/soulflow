import assert from "node:assert/strict";
import test from "node:test";
import { loadWorkbenchPage, memberSnapshot } from "./fixtures.mts";

function twoGoals() {
  const snapshot = memberSnapshot("alice", "aa");
  const flows = ["aa", "bb"].map((id, i) => ({
    id, title: id, prompt: id, status: "interrupted", outputs: [], requestedBy: "alice",
    project: { plan: { status: "unconfigured" }, github: { repo: "a/b" } },
    preparationUsage: { totalTokens: i ? 280 : 170, cachedInputTokens: 10, recorded: 1, missing: 0, running: 0, saving: 0 },
  }));
  return { ...snapshot, flows };
}

test("[AC-4] [Issue #620] 恢复请求未返回时改看另一对话，保留新选择且仍接收最新用量", async () => {
  const page = await loadWorkbenchPage();
  await page.take()(200, twoGoals());
  page.get("#resume-workflow").click();
  const resume = page.take("/api/workflows/aa/resume");
  const other = page.get("#recent-conversations").querySelectorAll("button").find(button => button.dataset.subject === "bb");
  assert.ok(other);
  other.click();
  const text = () => page.get("#goal-progress").querySelectorAll("p").map(row => row.textContent).join(" ");
  assert.match(text(), /280 Token/);
  const refreshed = twoGoals();
  const second = refreshed.flows[1];
  assert.ok(second);
  second.preparationUsage.totalTokens = 310;
  await resume(200, refreshed);
  assert.match(text(), /310 Token/);
  assert.doesNotMatch(text(), /170 Token/);
});

test("[Issue #645] [AC-9] 403 后在途快照不能回填接手、验收和原卡", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const snapshot = { ...twoGoals(), issuePlans: [{ flowId: "aa", approved: true, status: "submitted", issues: [8],
    progress: [{ number: 8, phase: "failed", stage: "交付待核对", reason: "原失败原因" }] }] };
  await page.take()(200, snapshot);
  const goal = page.get("#goal-progress");
  const read = () => goal.querySelectorAll("p").map(x => x.textContent).join(" ");
  assert.match(read(), /原失败原因/);
  assert.equal(page.canEdit(), false);
  page.prompt.value = "保留草稿";
  const send = page.submit();
  const stale = page.poll();
  await send(403, {});
  assert.equal(page.canEdit(), false);
  assert.doesNotMatch(read(), /原失败原因/);
  await stale(200, snapshot);
  assert.doesNotMatch(read(), /原失败原因/);
  assert.equal(page.prompt.value, "保留草稿");
  await page.poll()(200, snapshot);
  assert.match(read(), /原失败原因/);
  assert.equal(page.canEdit(), false);
  await page.poll()(200, twoGoals());
  assert.equal(page.canEdit(), true);
});

test("[AC-4] [Issue #620] 提交被拒立即清除用量，仍有读取权限时可从新快照恢复", async () => {
  const page = await loadWorkbenchPage();
  await page.take()(200, twoGoals());
  const goal = page.get("#goal-progress");
  assert.match(goal.dataset.key ?? "", /170 Token/);
  page.get("#resume-workflow").click();
  await page.take("/api/workflows/aa/resume")(403, { error: "无权访问" });
  assert.doesNotMatch(goal.dataset.key ?? "", /170 Token/);
  assert.equal(page.get("#conversation").hidden, false);
  await page.poll()(200, { ...twoGoals(), flowId: undefined });
  assert.match(goal.dataset.key ?? "", /170 Token/);
});

test("[AC-4] [Issue #620] 新目标提交遇到 403，立即清除全部对话用量且在途快照不能回填", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  await page.take()(200, twoGoals());
  const goal = page.get("#goal-progress");
  const text = () => goal.querySelectorAll("p").map(row => row.textContent).join(" ");
  assert.match(text(), /170 Token/);
  page.prompt.value = "下一项";
  const submit = page.submit();
  assert.ok(JSON.parse(page.sent[0]?.body ?? "{}").requestId);
  const pending = page.poll();
  await submit(403, { error: "当前成员无权访问此仓库。" });
  assert.doesNotMatch(text(), /170 Token|10 Token/);
  assert.doesNotMatch(goal.dataset.key ?? "", /170 Token/);
  assert.equal(page.prompt.value, "下一项");
  const other = page.get("#recent-conversations").querySelectorAll("button").find(button => button.dataset.subject === "bb");
  assert.ok(other);
  other.click();
  assert.doesNotMatch(text(), /280 Token/);
  const snapshot = { ...twoGoals(), flowId: undefined };
  await pending(200, snapshot);
  assert.doesNotMatch(text(), /280 Token/);
  await page.poll()(200, snapshot);
  assert.match(text(), /280 Token/);
  assert.equal(page.sent.length, 1);
});

test("[AC-4] [Issue #620] 新目标迟到的拒绝不撤下更新的已授权用量", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  await page.take()(200, twoGoals());
  page.prompt.value = "下一项";
  const submit = page.submit();
  await page.poll()(200, { ...twoGoals(), flowId: "bb" });
  await submit(403, { error: "仅允许读取" });
  assert.match(page.get("#goal-progress").dataset.key ?? "", /280 Token/);
});

test("[AC-4] [Issue #620] 同名目录切换登录、失权及迟到的轮询不能恢复上一成员的准备摘要", async () => {
  const page = await loadWorkbenchPage();
  const snapshot = (login: string, total?: number) => {
    const base = memberSnapshot(login, "flow");
    return { ...base, member: { ...base.member, id: "implementer", login, label: login },
      flows: base.flows.map(flow => ({ ...flow, requestedBy: login,
        project: { plan: { status: "unconfigured" }, github: { repo: "a/b" } },
        ...(total !== undefined ? { preparationUsage: { totalTokens: total, cachedInputTokens: 10,
          recorded: 1, missing: 0, running: 0, saving: 0 } } : {}),
      })) };
  };
  const goal = page.get("#goal-progress");
  const text = () => goal.querySelectorAll("p").map(row => row.textContent).join(" ");
  await page.take()(200, snapshot("alice", 170));
  assert.match(text(), /170 Token/);
  const earlier = page.poll();
  await page.poll()(200, snapshot("bob", 280));
  assert.match(text(), /280 Token/);
  assert.doesNotMatch(text(), /170 Token/);
  await earlier(200, snapshot("alice", 170));
  assert.match(text(), /280 Token/);
  await page.poll()(200, snapshot("bob"));
  assert.doesNotMatch(text(), /280 Token|10 Token/);
  await page.poll()(200, snapshot("bob", 280));
  const unauthorized = page.poll();
  const stale = page.poll();
  await unauthorized(401);
  assert.equal(goal.children.length, 0);
  assert.doesNotMatch(goal.dataset.key ?? "", /280 Token/);
  await stale(200, snapshot("bob", 280));
  assert.equal(goal.children.length, 0);
  await page.poll()(200, snapshot("alice", 170));
  assert.match(text(), /170 Token/);
  const old = page.poll();
  page.prompt.value = "新目标";
  await page.submit()(200, snapshot("bob", 280));
  await old(200, snapshot("alice", 170));
  assert.match(text(), /280 Token/);
  assert.doesNotMatch(text(), /170 Token/);
  await page.poll()(403);
  assert.equal(goal.children.length, 0);
  assert.equal(page.get("#conversation").hidden, true);
  await page.poll()(200, snapshot("alice", 170));
  assert.match(text(), /170 Token/);
  assert.doesNotMatch(text(), /280 Token/);
});

test("[Issue #612] [AC-6] 切换成员而共享目录 ID 不变，侧栏和隐藏正文同时更新", async () => {
  const page = await loadWorkbenchPage();
  const first = memberSnapshot("alice", "flow");
  const progress = () => page.get("#conversation").querySelector("#planning-progress")?.querySelectorAll("p").map(item => item.textContent);
  const second = { ...memberSnapshot("bob"), flows: first.flows.map(flow => ({
    ...flow, title: "其他成员的需求", prompt: "仅目录",
  })) };
  await page.take()(200, { ...first, flows: first.flows.map(flow => ({ ...flow, planning: {
    steps: ["research"], reason: "原目标调研说明", completed: 1, researchVersion: 1,
  } })) });
  assert.match(String(progress()), /原目标调研说明/);
  const title = () => page.get("#recent-conversations").querySelectorAll("button")[0]?.textContent;
  assert.equal(title(), "flow");
  await page.poll()(200, second);
  await page.poll()(200, second);
  assert.equal(title(), "其他成员的需求");
  assert.equal(page.get("#conversation-message").textContent, "");
  assert.doesNotMatch(String(progress()), /原目标调研说明/);
});

test("AC-2 非决策提交仍按默认行为写入和清除错误", async () => {
  const page = await loadWorkbenchPage();
  await page.take()(200, memberSnapshot("alice"));
  page.prompt.value = "待提交需求";
  await page.submit()(422, { ...memberSnapshot("alice"), error: "需求提交失败" });
  assert.equal(page.get("#error").textContent, "需求提交失败");
  assert.equal(page.get("#error").hidden, false);
  page.prompt.value = "修订需求";
  await page.submit()(200, memberSnapshot("alice", "新对话"));
  assert.equal(page.get("#error").textContent, "");
  assert.equal(page.get("#error").hidden, true);
});

test("AC-3 直接打开个人主页时首次读取失败，重试恢复当前成员", async () => {
  const page = await loadWorkbenchPage("#personal");
  const status = page.get("#personal-status");
  const identity = page.get("#personal-identity");
  const olderSnapshot = page.take();
  assert.equal(page.get("#personal-home").hidden, false);
  assert.match(status.textContent, /正在读取/);
  await page.poll()(503);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /无法读取.*重试/);
  await olderSnapshot(200, memberSnapshot("alice"));
  assert.equal(identity.hidden, true);
  assert.equal(identity.textContent, "");
  assert.equal(page.get("#member-label").hidden, true);
  await page.poll()(200, memberSnapshot("bob"));
  assert.equal(status.hidden, true);
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "bob");
  assert.equal(page.get("#personal-devices").hidden, false);
});

test("AC-3 同一成员保留草稿，切换成员或登出清空草稿", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice", "甲的对话"));
  page.prompt.value = "甲的未提交需求";
  await page.poll()(200, memberSnapshot("alice", "甲的对话"));
  assert.equal(page.prompt.value, "甲的未提交需求");

  const oldUnauthorized = page.poll();
  await page.poll()(200, memberSnapshot("bob"));
  assert.equal(label.textContent, "bob");
  assert.equal(page.prompt.value, "");
  assert.equal(page.get("#conversation").hidden, true);
  page.prompt.value = "乙的未提交需求";
  await oldUnauthorized(401);
  assert.equal(label.textContent, "bob");
  assert.equal(page.prompt.value, "乙的未提交需求");

  await page.poll()(200, memberSnapshot());
  assert.equal(label.hidden, true);
  assert.equal(page.prompt.value, "");
  await page.poll()(200, memberSnapshot("alice"));
  assert.equal(label.textContent, "alice");
  assert.equal(page.prompt.value, "");
});

test("AC-3 先返回的轮询切换成员，后返回的当前 401 清空身份", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice"));

  const switched = page.poll();
  const unauthorized = page.poll();
  await switched(200, memberSnapshot("bob"));
  assert.equal(label.textContent, "bob");
  assert.equal(page.form.hidden, false);

  await unauthorized(401);
  assert.equal(label.textContent, "");
  assert.equal(label.hidden, true);
  assert.equal(page.form.hidden, true);
});

test("AC-3 早一条 401 先清理身份，晚一条成功响应恢复切换后的成员", async () => {
  const page = await loadWorkbenchPage("#personal");
  const identity = page.get("#personal-identity");
  await page.take()(200, memberSnapshot("alice", "甲的对话"));
  page.prompt.value = "甲的未提交需求";
  const unauthorized = page.poll();
  const switched = page.poll();
  await unauthorized(401);
  assert.equal(identity.hidden, true);
  assert.equal(page.prompt.value, "");
  await switched(200, memberSnapshot("bob"));
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "bob");
  assert.equal(page.prompt.value, "");
});

test("AC-3 401 后在途旧成员成功响应不恢复身份，重新读取确认后才恢复", async () => {
  const page = await loadWorkbenchPage("#personal");
  const identity = page.get("#personal-identity");
  await page.take()(200, memberSnapshot("alice"));
  const unauthorized = page.poll();
  const stale = page.poll();
  await unauthorized(401);
  await stale(200, memberSnapshot("alice", "已失效的对话"));
  assert.equal(identity.hidden, true);
  assert.equal(page.get("#conversation").hidden, true);
  await page.poll()(200, memberSnapshot("alice"));
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "alice");
});

test("AC-3 迟到的轮询保留当前提交和新对话，当前 401 清理成员状态", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice"));
  let finishOldSnapshot!: (data: unknown) => void;
  await page.poll()(200, new Promise(resolve => { finishOldSnapshot = resolve; }));
  const oldUnauthorized = page.poll();
  page.prompt.value = "待提交需求";
  const submitted = page.submit();
  await oldUnauthorized(401);
  assert.equal(page.form.querySelector().disabled, true);
  assert.equal(page.prompt.value, "待提交需求");
  assert.equal(label.textContent, "alice");

  await submitted(200, memberSnapshot("bob", "新对话"));
  page.prompt.value = "下一项需求";
  finishOldSnapshot(memberSnapshot("alice", "旧对话"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(label.textContent, "bob");
  assert.equal(page.get("#conversation").hidden, false);
  assert.equal(page.get("#conversation-message").textContent, "新对话");
  assert.equal(page.prompt.value, "下一项需求");
  assert.equal(page.form.querySelector().disabled, false);

  const oldSuccess = page.poll();
  await page.submit()(401);
  await oldSuccess(200, memberSnapshot("bob", "新对话"));
  assert.equal(label.hidden, true);
  assert.equal(page.form.hidden, true);
  assert.equal(page.prompt.value, "");
  assert.equal(page.get("#conversation").hidden, true);
});
