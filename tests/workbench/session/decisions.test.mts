import assert from "node:assert/strict";
import test from "node:test";
import { loadWorkbenchPage, decisionCard, decisionSnapshot } from "./fixtures.mts";

test("[Issue #612] [AC-2] 原卡失效后不会自动打开另一目标或同目标的下一张卡", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const other = { ...decisionCard("other"), flowId: "two" };
  const first = { ...decisionCard("first"), flowId: "one" };
  const next = { ...decisionCard("next"), flowId: "one" };
  const snapshot = (cards: typeof first[]) => ({ ...decisionSnapshot(cards), flowId: "one",
    flows: [{ id: "one", title: "目标", prompt: "目标", status: "ready", outputs: [] }] });
  await page.take()(200, snapshot([other, first, next]));
  const buttons = page.get("#goal-progress").querySelectorAll("button");
  assert.equal(buttons.length, 2);
  buttons[0]?.click();
  assert.equal(page.dialog.open, true);
  const stale = page.decision();
  await page.poll()(200, snapshot([other, next]));
  assert.equal(page.detail.querySelectorAll("form").length, 0);
  stale.enter();
  assert.deepEqual(page.calls, []);
  assert.equal(page.get("#count").textContent, "2");
});

for (const [kind, label] of [
  ["github-authorization", "确认交付决定"], ["clarification", "发送回答"], ["code-review", "提交验收"],
] as const) {
  test(`AC-1 ${label}立即显示进度，重复点击及键盘提交只调用一次 post`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a", kind);
    const reviewer = kind === "code-review";
    await page.take()(200, decisionSnapshot([card], "alice", reviewer));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("保留填写内容");
    page.feedback.textContent = "旧的成功提示";
    assert.equal(current.button.textContent, label);
    current.button.click();
    assert.equal(current.button.textContent, "正在提交…");
    assert.equal(current.button.disabled, true);
    assert.equal(page.feedback.textContent, "");
    current.button.click();
    current.enter();
    const path = "/api/decisions/a/answer";
    const answers = { choice: "同意", note: "保留填写内容" };
    assert.deepEqual(page.calls, [{ path, answers }]);
    assert.deepEqual(page.sent, [{ path, method: "POST", body: JSON.stringify(answers) }]);
    assert.equal(page.feedback.textContent, "");
    assert.equal(current.button.disabled, true);
    assert.equal(current.button.textContent, "正在提交…");
    await page.take(path)(200, decisionSnapshot([], "alice", reviewer));
    assert.equal(page.feedback.textContent, reviewer ? "验收已记录。" : "回答已提交。");
  });
}

test("原 GitHub 审批卡的修复复选框", async t => {
  for (const scenario of ["checked", "unchecked", "unavailable"] as const) {
    await t.test(`[AC-1] [Issue #471] 决策详情只提交实际勾选的修复授权 ${scenario}`, async () => {
      const page = await loadWorkbenchPage("", { decisions: true });
      const card = decisionCard("repair", "github-authorization");
      const questions = card.questions.map(question => question.id === "choice"
        ? { ...question, id: "authorization", allowSameScopeRepair: scenario !== "unavailable" } : question);
      await page.take()(200, decisionSnapshot([{ ...card, questions }]));
      page.open();
      const checkboxes = [...page.detail.querySelectorAll("input")].filter(input => input.type === "checkbox");
      assert.equal(checkboxes.length, scenario === "unavailable" ? 0 : 1);
      const checkbox = checkboxes[0];
      if (checkbox) {
        assert.equal(checkbox.checked, false);
        const explanation = checkbox.parent?.querySelector(".option-description").textContent;
        assert.match(explanation ?? "", /每张独立设备工单可额外派发一次.*最多调用 Codex 两次/);
        checkbox.checked = scenario === "checked";
      }
      const details = page.decision();
      details.choose();
      details.fill("原卡决定");
      details.enter();
      const path = "/api/decisions/repair/answer";
      const answers = { authorization: "同意", note: "原卡决定",
        ...(scenario === "checked" ? { allowSameScopeRepair: true } : {}) };
      assert.deepEqual(page.calls, [{ path, answers }]);
      await page.take(path)(200, decisionSnapshot([]));
    });
  }
});

for (const advance of [true, false]) {
  test(`AC-2 成功快照${advance ? "自动前进至下一张卡" : "进入空列表"}后保留完成提示`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const first = decisionCard("a", "code-review");
    const remaining = advance ? [decisionCard("b", "code-review")] : [];
    await page.take()(200, decisionSnapshot([first, ...remaining], "alice", true));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("通过验收");
    current.enter();
    await page.take("/api/decisions/a/answer")(200, decisionSnapshot(remaining, "alice", true));
    assert.equal(page.feedback.textContent, "验收已记录。");
    assert.equal(page.detail.inert, false);
    assert.equal(page.get("#count").textContent, String(remaining.length));
    if (advance) {
      assert.equal(page.detail.querySelectorAll(".ticket-title")[0]?.textContent, "决策-b");
      assert.equal(page.decision().button.disabled, false);
      assert.equal(page.decision().button.textContent, "提交验收");
      assert.equal(page.decision().input.value, "");
    } else {
      assert.equal(page.detail.querySelectorAll("form").length, 0);
      assert.equal(page.detail.querySelectorAll("p")[0]?.textContent, "目前没有待决策事项。");
    }
    const focusTarget = page.detail.querySelectorAll('[tabindex="-1"]')[0];
    assert.ok(focusTarget);
    assert.equal(page.focused(), focusTarget);
  });
}

for (const status of [422, 0]) {
  test(`AC-2 ${status === 422 ? "服务端拒绝" : "网络异常"}后恢复按钮、保留草稿并允许重试`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a", "github-authorization");
    await page.take()(200, decisionSnapshot([card]));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("原始决定");
    current.button.click();
    const path = "/api/decisions/a/answer";
    await page.take(path)(status, { ...decisionSnapshot([card]), error: "请核对交付决定" });
    const retry = page.decision();
    assert.equal(retry.button.disabled, false);
    assert.equal(retry.button.textContent, "确认交付决定");
    assert.equal(retry.radio.checked, true);
    assert.equal(retry.input.value, "原始决定");
    assert.equal(page.feedback.textContent, "");
    assert.equal(page.error.hidden, false);
    assert.equal(page.error.textContent, status === 422 ? "请核对交付决定" : "发送失败，请刷新页面核对答复状态。");
    assert.equal(page.detail.inert, false);
    retry.enter();
    assert.equal(retry.button.textContent, "正在提交…");
    assert.equal(retry.button.disabled, true);
    assert.equal(page.calls.length, 2);
    assert.equal(page.sent.length, 2);
    assert.deepEqual(page.sent[1], page.sent[0]);
    assert.equal(page.sent[1]?.body, JSON.stringify({ choice: "同意", note: "原始决定" }));
    await page.take(path)(200, decisionSnapshot([]));
    assert.equal(page.feedback.textContent, "回答已提交。");
    assert.equal(page.error.hidden, true);
    assert.equal(page.error.textContent, "");
  });
}

for (const departure of ["切卡", "关闭重开同卡", "成员重置"]) {
  for (const status of [200, 422, 0]) {
    const outcome = status === 200 ? "成功" : status === 422 ? "422" : "网络异常";
    test(`AC-2 ${departure}后迟到的${outcome}不干扰当前决策`, async () => {
      const page = await loadWorkbenchPage("", { decisions: true });
      const cards = [decisionCard("a"), decisionCard("b")];
      await page.take()(200, decisionSnapshot(cards));
      page.open();
      const old = page.decision();
      old.choose();
      old.fill("旧操作草稿");
      old.button.click();
      const complete = page.take("/api/decisions/a/answer");
      assert.equal(old.button.disabled, true);
      if (departure === "切卡") page.select("b");
      else if (departure === "关闭重开同卡") {
        page.get("#close-decision").click();
        assert.equal(page.dialog.open, false);
        page.open();
      } else page.resetMember("bob");
      const current = page.decision();
      assert.equal(current.button.disabled, false);
      assert.equal(current.button.textContent, "发送回答");
      if (departure === "关闭重开同卡") {
        assert.equal(current.button, old.button);
        assert.equal(current.input.value, "旧操作草稿");
      } else assert.equal(current.input.value, "");
      current.choose();
      current.fill("当前草稿");
      page.setActionError("当前错误");
      page.feedback.textContent = "当前反馈";
      page.get("#open-decisions").focus();
      const capture = () => {
        const active = page.decision();
        return { error: page.error.textContent, hidden: page.error.hidden, feedback: page.feedback.textContent,
          label: active.button.textContent, disabled: active.button.disabled, draft: active.input.value,
          checked: active.radio.checked };
      };
      const before = capture();
      assert.deepEqual(before, { error: "当前错误", hidden: false, feedback: "当前反馈",
        label: "发送回答", disabled: false, draft: "当前草稿", checked: true });
      const focus = page.focused();
      // 有效快照仍应更新队列，旧操作的提示和焦点不能随之写回。
      const login = departure === "成员重置" ? "bob" : "alice";
      await complete(status, { ...decisionSnapshot([...cards, decisionCard("c")], login), error: "旧请求错误" });
      assert.deepEqual(capture(), before);
      assert.equal(page.decision().button, current.button);
      assert.equal(page.focused(), focus);
      assert.equal(page.detail.inert, false);
      assert.equal(page.get("#count").textContent, status === 0 ? "2" : "3");
    });
  }
}

test("AC-2 提交响应自身切换成员后不再写入原成员错误", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const card = decisionCard("a");
  await page.take()(200, decisionSnapshot([card]));
  page.open();
  const current = page.decision();
  current.choose();
  current.fill("甲的回答");
  current.enter();
  await page.take("/api/decisions/a/answer")(422, { ...decisionSnapshot([card], "bob"), error: "甲的错误" });
  assert.equal(page.get("#member-label").textContent, "bob");
  assert.equal(page.error.textContent, "");
  assert.equal(page.feedback.textContent, "");
  assert.equal(page.decision().input.value, "");
  assert.equal(page.decision().button.disabled, false);
});

for (const status of [200, 422]) {
  test(`AC-2 提交失败后重试返回 ${status} 并切换成员，原错误及草稿不残留`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a");
    await page.take()(200, decisionSnapshot([card]));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("甲的回答");
    current.enter();
    await page.take("/api/decisions/a/answer")(422, { ...decisionSnapshot([card]), error: "甲首次提交失败" });
    assert.equal(page.error.textContent, "甲首次提交失败");
    current.enter();
    const next = decisionSnapshot([card], "bob");
    await page.take("/api/decisions/a/answer")(status, status === 200 ? next : { ...next, error: "甲重试失败" });
    assert.equal(page.get("#member-label").textContent, "bob");
    assert.equal(page.error.textContent, "");
    assert.equal(page.get("#error").hidden, true);
    assert.equal(page.feedback.textContent, "");
    assert.equal(page.decision().input.value, "");
    await page.poll()(200, next);
    assert.equal(page.error.textContent, "");
    assert.equal(page.decision().button.disabled, false);
  });
}

test("AC-2 决策提交收到 401 时仍清理身份和草稿", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const card = decisionCard("a");
  await page.take()(200, decisionSnapshot([card]));
  page.open();
  const current = page.decision();
  current.choose();
  current.fill("失效成员的回答");
  current.enter();
  await page.take("/api/decisions/a/answer")(401);
  assert.equal(page.get("#member-label").hidden, true);
  assert.equal(page.form.hidden, true);
  assert.equal(page.feedback.textContent, "");
  assert.equal(page.detail.querySelectorAll("form").length, 0);
  await page.poll()(200, decisionSnapshot([card], "bob"));
  assert.equal(page.decision().input.value, "");
  assert.equal(page.decision().button.disabled, false);
});
