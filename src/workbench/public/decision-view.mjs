export function pendingDecisions(requests, member, selectedFlow) {
  const pending = requests.filter(request => request.status === "pending"
    && (!member || (request.kind === "code-review") === (member.id === "reviewer")));
  return selectedFlow ? pending.sort((a, b) => Number(b.flowId === selectedFlow) - Number(a.flowId === selectedFlow)) : pending;
}

export function createDecisionView(node, actionButton, post, { detail, feedback, dialog, queue, select }) {
  const list = document.querySelector("#requests");
  const count = document.querySelector("#count");
  let renderedDetail;
  let renderedQueue;
  const template = document.querySelector("#detail-template");
  const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const drafts = new Map();
  let submission;

  function resetSubmission() {
    if (!submission) return;
    const { button, label } = submission;
    submission = undefined;
    button.textContent = label;
    button.disabled = false;
  }

  function leave() {
    resetSubmission();
    feedback.textContent = "";
  }

  function renderDetail(current, live, answerMaxLength) {
    const fragment = template.content.cloneNode(true);
    fragment.querySelector(".ticket-key").textContent = current.session;
    fragment.querySelector(".ticket-title").textContent = current.title;
    fragment.querySelector(".source-message").textContent = current.prompt;

    const form = fragment.querySelector("form");
    const actions = fragment.querySelector(".actions");
    const questions = fragment.querySelector(".questions");
    fragment.querySelector(".history summary").dataset.subject = current.id;
    const path = ["/api/decisions", current.id].join("/");
    const draft = drafts.get(current.id) ?? new Map();
    drafts.set(current.id, draft);
    const readers = current.questions.map(question => addQuestion(questions, question, draft, answerMaxLength));
    const authorization = current.questions.find(question => question.id === "authorization");
    let repair;
    if (current.kind === "github-authorization" && authorization?.allowSameScopeRepair === true) {
      const label = node("label", "option");
      repair = node("input");
      repair.type = "checkbox";
      repair.name = "allowSameScopeRepair";
      repair.checked = draft.get(repair.name) === true;
      repair.addEventListener("change", () => { draft.set(repair.name, repair.checked); });
      label.append(repair, node("strong", "", "允许一次同范围修复"),
        node("span", "option-description", "检查失败且能定位到本次改动时，每张独立设备工单可额外派发一次。含补丁纠正，这次修复最多调用 Codex 两次。"));
      questions.append(label);
    }
    const send = actionButton(current.kind === "code-review" ? "提交验收" : current.kind === "github-authorization" ? "确认交付决定" : "发送回答", "button-primary");
    send.dataset.track = "send-answer";
    send.dataset.subject = current.id;
    actions.append(send);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (submission || !dialog.open || !detail.contains(form)) return;
      const answers = Object.fromEntries(current.questions.map((question, index) => [question.id, readers[index]()]));
      if (repair?.checked && answers.authorization === authorization.options[0].label) answers.allowSameScopeRepair = true;
      const operation = { button: send, label: send.textContent };
      submission = operation;
      // 成功快照可能自动前进，操作归属只在主动离开或成员重置时失效。
      const owns = () => submission === operation && dialog.open;
      feedback.textContent = "";
      send.disabled = true;
      send.textContent = "正在提交…";
      try {
        const accepted = await post(`${path}/answer`, answers, owns);
        if (!accepted || !owns()) return;
        feedback.textContent = current.kind === "code-review" ? "验收已记录。" : "回答已提交。";
        if (!dialog.contains(document.activeElement)) detail.querySelector('[tabindex="-1"]')?.focus();
      } finally {
        if (owns()) resetSubmission();
      }
    });
    if (!live) {
      const disconnect = actionButton("模拟断线", "disconnect", () => void post(`${path}/disconnect`));
      disconnect.dataset.track = "simulation-disconnect";
      disconnect.dataset.subject = current.id;
      actions.append(disconnect);
    }
    const timeline = fragment.querySelector(".timeline");
    for (const entry of current.timeline) {
      const row = node("li");
      const stamp = node("time", "", clock.format(new Date(entry.at)));
      stamp.dateTime = entry.at;
      row.append(node("b", "", entry.label), stamp);
      timeline.append(row);
    }
    detail.replaceChildren(fragment);
  }

  function addQuestion(container, question, draft, answerMaxLength) {
    const current = draft.get(question.id) ?? { choice: "", text: "", optionIds: new Map() };
    draft.set(question.id, current);
    const fieldset = node("fieldset", "question");
    const legend = node("legend", "", question.prompt);
    fieldset.append(legend);
    const options = node("div", "options");
    const choices = question.options.map(option => option.label);
    const hasFreeText = choices.length === 0;
    const custom = node("input", "custom-answer");
    custom.type = "text";
    custom.maxLength = answerMaxLength;
    custom.value = current.text;
    custom.placeholder = "填写你的回答";
    custom.setAttribute("aria-label", `${question.prompt} 自定义回答`);
    custom.addEventListener("input", () => { current.text = custom.value; });

    const showCustom = () => {
      const visible = hasFreeText || current.choice === "custom";
      custom.hidden = !visible;
      custom.required = visible;
    };

    for (const [index, label] of choices.entries()) {
      options.append(choiceRow(String(index), label, question.options[index].description));
    }
    if (question.allowCustom && !hasFreeText) options.append(choiceRow("custom", "其他", ""));
    if (!hasFreeText) fieldset.append(options);
    if (question.allowCustom || hasFreeText) fieldset.append(custom);
    showCustom();
    container.append(fieldset);
    return () => hasFreeText || current.choice === "custom" ? current.text : choices[Number(current.choice)];

    function choiceRow(value, label, description) {
      const row = node("label", "option");
      const radio = node("input");
      radio.type = "radio";
      radio.name = question.id;
      radio.value = value;
      if (!current.optionIds.has(value)) current.optionIds.set(value, crypto.randomUUID());
      radio.dataset.track = "select-option";
      radio.dataset.subject = current.optionIds.get(value);
      radio.required = true;
      radio.checked = current.choice === value;
      radio.addEventListener("change", () => {
        current.choice = value;
        showCustom();
      });
      row.append(radio, node("strong", "", label));
      if (description) row.append(node("span", "option-description", description));
      return row;
    }
  }

  function renderQueue(pending, selected, total = pending.length) {
    if (count.textContent !== String(total)) count.textContent = String(total);
    const queueKey = JSON.stringify(pending.map(request => request.id));
    if (queueKey !== renderedQueue) {
      renderedQueue = queueKey;
      queue.hidden = !pending.length;
      const focused = list.contains(document.activeElement) ? document.activeElement.dataset.subject : undefined;
      list.replaceChildren(...pending.map(decisionRow));
      if (focused) [...list.querySelectorAll("button")].find(button => button.dataset.subject === focused)?.focus({ preventScroll: true });
    }
    for (const button of list.querySelectorAll("button")) {
      if (button.dataset.subject === selected) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }

    function decisionRow(request) {
      const item = node("li");
      const button = node("button", "request-button");
      button.type = "button";
      button.dataset.track = "select-decision";
      button.dataset.subject = request.id;
      button.addEventListener("click", () => {
        select(request.id);
      });
      const summary = node("span");
      summary.append(
        node("strong", "request-title", request.title),
        node("span", "row-key", `${request.session} · ${request.questions[0]?.prompt ?? "待回答"}`),
      );
      const arrow = node("span", "row-arrow", "›");
      arrow.setAttribute("aria-hidden", "true");
      button.append(summary, arrow);
      item.append(button);
      return item;
    }
  }

  function updateDetail(current, live, answerMaxLength, pinned = false) {
    // 另一会话收到回执时，保留当前会话表单的焦点及正在输入的文字。
    const detailKey = current ? `${current.id}:${current.timeline.length}` : pinned ? "inactive" : "empty";
    if (detailKey === renderedDetail) return;
    renderedDetail = detailKey;
    if (!current) {
      const empty = node("p", "muted", pinned ? "这张卡已不再等待答复，请回原对话核对结果。" : "目前没有待决策事项。");
      empty.tabIndex = -1;
      detail.replaceChildren(empty);
      return;
    }
    renderDetail(current, live, answerMaxLength);
  }

  return {
    renderDetail: updateDetail,
    renderQueue,
    leave,
    clear() {
      leave();
      drafts.clear();
      renderedDetail = undefined;
      renderedQueue = undefined;
    },
    retain(pending) { for (const id of drafts.keys()) if (!pending.has(id)) drafts.delete(id); },
  };
}
