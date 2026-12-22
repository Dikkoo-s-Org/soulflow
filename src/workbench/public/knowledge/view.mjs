const byId = id => document.getElementById(`knowledge-${id}`);
const dialog = document.getElementById("knowledge");
const trigger = document.getElementById("open-knowledge");
const filter = byId("filter");
const list = byId("items");
const detail = byId("detail");
const message = byId("message");
const states = { pending: "待审核", approved: "已生效", withdrawn: "已撤回", rejected: "已退回" };
let repo;
let researchPathAvailable = false;
let planningAvailable = false;
let items = [];
let selected;
let search = false;
let deliveries = false;
let generation = 0;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(label, click, primary = false) {
  const control = node("button", label, primary ? "button button-primary" : "button");
  control.type = "button";
  control.onclick = click;
  return control;
}

function feedback(text, error = false) {
  message.setAttribute("role", error ? "alert" : "status");
  message.textContent = text;
}

async function request(path, command) {
  const result = await fetch(`/api/knowledge${path}`, {
    ...(command ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo, ...command }) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const data = await result.json();
  if (!result.ok) throw Object.assign(Error(data.error || "请重新打开项目经验。"), { status: result.status });
  if (repo && data.repo !== repo) throw Error("项目已切换，请重新打开。");
  return data;
}

function metadata(row) {
  return "v" + row.version + " · " + (row.author === "owner" ? "本人" : "Souflow") + " · " +
    new Date(row.at).toLocaleString("zh-CN") + (row.reason === row.source ? "" : ` · ${row.reason}`);
}

function label(row) {
  return row.available === false ? "来源失效" : states[row.status];
}

async function save(command) {
  const current = ++generation;
  detail.inert = true;
  try {
    const { entry } = await request("", command);
    if (current !== generation) return;
    selected = entry.id;
    filter.value = "";
    const referenceFeedback = { authorize: "已授权调研引用。", revoke: "已撤销调研引用，经验仍可检索。",
      "authorize-planning": "已授权开发计划引用。", "revoke-planning": "已撤销开发计划引用。" };
    await load(false, referenceFeedback[command.action]
      || (entry.status === "pending" ? "已保存，批准后才能检索。" : states[entry.status]));
  } catch (error) {
    if (current !== generation) return;
    feedback(error.message, true);
    if (error.status === 409 && command.action === "revise") await compare(command, current);
    if (error.status === 409 && command.action === "authorize-planning") await comparePlanning(command, current);
  } finally {
    detail.inert = false;
  }
}

async function compare(command, current) {
  try {
    const { history } = await request(`/${command.id}`);
    if (current !== generation || !history.length) return;
    const latest = history[0];
    const comparison = node("aside", "", "knowledge-comparison");
    comparison.append(node("h3", `最新版本 v${latest.version}`), node("p", `${latest.title} · ${latest.category}`),
      node("p", latest.body), node("small", metadata(latest)));
    detail.querySelector("aside")?.remove();
    detail.append(comparison);
    if (latest.version > command.version) {
      comparison.append(button(`以 v${latest.version} 为基础继续编辑`, () => {
        const { reason, ...content } = Object.fromEntries(new FormData(detail.querySelector("form")));
        edit(latest, { ...content, reason });
      }));
    }
    feedback("版本冲突，左侧保留你的输入。核对右侧最新内容后再决定。", true);
  } catch {
    if (current === generation) feedback("未能读取最新版本，输入已保留。请稍后再试。", true);
  }
}

function editing(active) {
  list.inert = active;
  for (const input of [filter, byId("review"), byId("search"), byId("new"), openPlanningUsage, openDeliveries]) input.disabled = active;
}

function edit(row, saved) {
  ++generation;
  editing(true);
  detail.replaceChildren();
  const form = node("form");
  const id = row?.id ?? crypto.randomUUID();
  for (const [name, title, limit] of [["title", "标题", 120], ["category", "分类", 40], ["body", "经验正文", 6000],
    ["reason", row ? "修订原因" : "来源说明", 240]]) {
    const label = node("label", title);
    const input = node(name === "body" ? "textarea" : "input");
    input.required = true;
    input.name = name;
    input.maxLength = limit;
    if (saved) input.value = saved[name];
    else if (row && name !== "reason") input.value = row[name];
    label.append(input);
    form.append(label);
  }
  const submit = node("button", "保存为待审", "button button-primary");
  const actions = node("div", "", "knowledge-controls");
  actions.append(submit, button("取消", () => render()));
  form.append(actions);
  form.onsubmit = event => {
    event.preventDefault();
    const { reason, ...content } = Object.fromEntries(new FormData(form));
    void save({ action: row ? "revise" : "create", id, version: row?.version ?? 0, reason, content });
  };
  detail.append(form);
  detail.scrollTop = 0;
  form.querySelector("input").focus();
  feedback("保存后需单独批准。修订会立即停用旧版本。");
}

function showPermission(controls, row, permission) {
  const panel = node("div", "", "knowledge-controls");
  panel.append(node("p", `${repo} · 经验 v${row.version} · 用于调研时引用公开源码`));
  if (permission) {
    panel.append(node("p", `${permission.revision} · ${permission.path}`),
      button("撤销调研引用", () => save({ action: "revoke", id: row.id, version: row.version })));
  } else {
    panel.append(button("授权调研引用", () => editPermission(row)));
  }
  controls.append(panel);
}

function showPlanningPermission(controls, row, planning) {
  const latest = planning.history[0];
  const active = planning.active;
  const panel = node("div", "", "knowledge-controls");
  panel.append(node("strong", active ? `开发计划引用 · 授权时为 v${active.version}` : "开发计划引用 · 未授权"));
  if (active) panel.append(node("small", `${active.path} · ${active.revision}`));
  if (row.available) panel.append(button(active ? "更改规划许可" : "授权规划引用", () =>
    editPermission(row, latest?.generation ?? 0, active)));
  if (latest?.action === "authorize") panel.append(button("撤销规划引用", () =>
    save({ action: "revoke-planning", id: row.id, version: row.version, generation: latest.generation })));
  controls.append(panel);
}

async function comparePlanning(command, current) {
  try {
    const { history, planning } = await request(`/${command.id}`);
    if (current !== generation || !history[0]) return;
    const latest = history[0];
    const grant = planning.history[0];
    const comparison = node("aside");
    comparison.append(node("h3", `当前经验 v${latest.version}`), node("p", `${states[latest.status]} · ${latest.title}`));
    if (grant) comparison.append(node("p", `${grant.action === "authorize" ? "最近一次授权" : "最近一次撤销"} · ${grant.revision} · ${grant.path}`));
    if (latest.status === "approved" && (latest.version !== command.version || (grant?.generation ?? 0) !== command.generation)) {
      comparison.append(button("按最新记录继续核对", () => {
        const saved = Object.fromEntries(new FormData(detail.querySelector("form")));
        editPermission(latest, grant?.generation ?? 0, saved);
      }));
    }
    detail.querySelector("aside")?.remove();
    detail.prepend(comparison);
    detail.scrollTop = 0;
    detail.querySelector('input[type="checkbox"]').checked = false;
    feedback("授权未保存，输入已保留。请核对当前版本和许可记录。", true);
  } catch {
    if (current === generation) feedback("未能读取最新许可，输入已保留。", true);
  }
}

function editPermission(row, planningGeneration, saved) {
  ++generation;
  editing(true);
  const planning = planningGeneration !== undefined;
  detail.replaceChildren(node("h3", planning ? "授权规划引用" : "授权调研引用"),
    node("p", planning ? `${repo} · 当前经验 v${row.version}`
      : `${repo} · 当前经验 v${row.version} · 许可绑定新版本 v${row.version + 1}`),
    node("p", planning ? "仅在生成开发计划时提供公开源码。跨对话和重启有效，直到撤销或资料失效。撤销无法收回已发送的内容。" : "用途为在调研阶段引用该提交中的公开源码。"));
  const form = node("form");
  for (const [name, title] of [["revision", "固定提交号"], ["path", "公开文件的仓库相对路径"]]) {
    const label = node("label", title);
    const input = node("input");
    input.name = name;
    input.required = true;
    if (saved) input.value = saved[name];
    label.append(input);
    form.append(label);
  }
  const confirm = node("label", planning ? "我授权本项目的开发计划引用上述提交和路径的公开源码"
    : "我授权在本项目调研中引用上述版本和路径的公开源码");
  const checkbox = node("input");
  checkbox.type = "checkbox";
  checkbox.required = true;
  confirm.prepend(checkbox);
  const actions = node("div", "", "knowledge-controls");
  actions.append(node("button", "确认授权", "button button-primary"), button("取消", () => render()));
  form.append(confirm, actions);
  form.oninput = event => {
    if (event.target !== checkbox) checkbox.checked = false;
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!checkbox.checked) return;
    const fields = new FormData(form);
    void save({ action: planning ? "authorize-planning" : "authorize", id: row.id, version: row.version, confirmed: true,
      ...(planning ? { generation: planningGeneration } : {}),
      revision: fields.get("revision").trim(), path: fields.get("path").trim() });
  };
  detail.append(form);
  form.querySelector("input").focus();
  feedback("仅支持公开主干可追溯的提交。修改输入后需重新勾选。");
}

function show(row) {
  const current = ++generation;
  const status = node("small", `${label(row)}  /  ${row.category}`, "knowledge-tag");
  detail.replaceChildren(status, node("h3", row.title), node("p", row.body), node("small", row.source),
    node("p", metadata(row), "muted"));
  detail.scrollTop = 0;
  if (search) return;
  const controls = node("div", "", "knowledge-controls");
  const decide = action => save({ action, id: row.id, version: row.version });
  if (row.status === "pending") {
    if (row.available) controls.append(button(`批准 v${row.version}`, () => decide("approve"), true));
    controls.append(button("退回", () => decide("reject")));
  }
  if (row.status === "approved") {
    controls.append(button("撤回", () => decide("withdraw")));
    void request(`/${row.id}`).then(({ permissions, planning }) => {
      if (current !== generation) return;
      const permission = permissions.find(item => item.version === row.version);
      if (permission || (researchPathAvailable && row.available)) showPermission(controls, row, permission);
      if (planningAvailable && (row.available || planning.history[0]?.action === "authorize")) showPlanningPermission(controls, row, planning);
    }).catch(error => {
      if (current === generation) feedback(error.message, true);
    });
  }
  if (row.available) controls.append(button("修订", () => edit(row)));
  controls.append(button("版本记录", async () => {
    try {
      const { history, permissions, planning } = await request(`/${row.id}`);
      if (current !== generation) return;
      const byVersion = new Map(permissions.map(item => [item.version, item]));
      const timeline = node("div");
      for (const item of history) {
        const entry = node("details");
        entry.append(node("summary", `${states[item.status]} · ${metadata(item)}`), node("strong", `${item.title} · ${item.category}`),
          node("p", item.body));
        const permission = byVersion.get(item.version);
        if (permission) entry.append(node("p", `${repo} · ${permission.revision} · ${permission.path} · 调研引用许可`));
        timeline.append(entry);
      }
      if (planning.history.length) {
        timeline.append(node("h4", "规划许可记录"));
        for (const grant of planning.history) timeline.append(node("p", `许可第 ${grant.generation} 次变更 · ${
          grant.action === "authorize" ? "授权" : "撤销"} · 经验 v${grant.version} · ${grant.revision} · ${grant.path}`));
      }
      detail.querySelector(".timeline")?.remove();
      timeline.className = "timeline";
      detail.append(timeline);
      timeline.scrollIntoView({ block: "nearest" });
    } catch (error) {
      if (current === generation) feedback(error.message, true);
    }
  }));
  detail.append(controls);
}

function showDelivery(row) {
  const link = (label, path) => {
    const anchor = node("a", label);
    anchor.href = "https://github.com/" + repo + "/" + path;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    return anchor;
  };
  const title = node("h3");
  title.append(link("工单 #" + row.issue, "issues/" + row.issue), " · ", link("PR #" + row.pull, "pull/" + row.pull));
  detail.replaceChildren(node("span", "已合并 · CI 通过", "knowledge-tag"), title,
    node("p", row.reviewPassed ? "该提交有双审通过记录" : "该提交未核实双审"),
    node("small", "同步于 " + new Date(row.syncedAt).toLocaleString("zh-CN")));
  for (const match of row.matches) {
    detail.append(node("p", "待交付 #" + match.issue + " 的共同授权文件\n" + match.files.join("\n")));
  }
  detail.append(node("p", "获批范围（不代表实际改动）\n" + row.files.join("\n")),
    "PR 提交 ", link(row.head.slice(0, 10), "commit/" + row.head), " · 合并 ",
    link(row.merge.slice(0, 10), "commit/" + row.merge));
  if (row.failures.length) detail.append(node("p", "同一请求的失败记录\n" + row.failures.join("\n")));
  if (row.takeovers.length) detail.append(node("p", "已核实的同版接手\n" + row.takeovers.join("\n")));
  if (row.legacy) detail.append(node("p", "另有旧失败记录，无法确认所属请求和原因。"));
}

function renderDeliveries(query) {
  const rows = items.filter(row => ["#" + row.issue, "#" + row.pull, row.head, row.merge, ...row.files,
    ...row.matches.map(match => "#" + match.issue)].some(value => value.toLowerCase().includes(query)));
  const chosen = rows.find(row => row.issue === selected) ?? rows[0];
  selected = chosen?.issue;
  list.replaceChildren();
  for (const row of rows) {
    const item = button("工单 #" + row.issue + " · PR #" + row.pull, () => { selected = row.issue; render(); });
    item.className = "";
    item.setAttribute("aria-current", String(selected === row.issue));
    item.append(node("small", row.matches.length ? "关联 " + row.matches.map(m => "#" + m.issue).join("、") : row.files[0]));
    list.append(item);
  }
  if (chosen) showDelivery(chosen);
  else detail.replaceChildren(node("h3", query ? "没有匹配的交付" : "暂无可核实的交付"));
  feedback("仅供回查。CI 通过不代表验收通过，文件重合不代表修复方法适用。");
}

function render() {
  editing(false);
  ++generation;
  const query = filter.value.trim().toLowerCase();
  if (deliveries) return renderDeliveries(query);
  const rows = items.filter(row => [row.title, row.body, row.category].some(text => text.toLowerCase().includes(query)));
  const chosen = rows.find(row => row.id === selected) ?? rows[0];
  selected = chosen?.id;
  list.replaceChildren();
  for (const row of rows) {
    const item = button(row.title, () => { selected = row.id; render(); });
    item.className = "";
    item.setAttribute("aria-current", String(selected === row.id));
    item.append(node("small", `${label(row)} · ${row.category} · v${row.version}`));
    list.append(item);
  }
  if (chosen) show(chosen);
  else {
    detail.replaceChildren(node("h3", query ? "没有匹配的经验" : search ? "还没有生效的经验" : "还没有项目经验"));
    if (query) detail.append(button("清除筛选", () => { filter.value = ""; render(); }));
    else detail.append(node("p", "Souflow 会从有效的双审记录整理候选。你也可以手工整理，逐条批准后才可检索。"));
  }
}

const useStates = { matched: "命中", sent: "已交接", skipped: "已跳过", adopted: "模型报告采用", discarded: "模型报告放弃", unknown: "未知" };
const useReasons = {
  "no-match": "无匹配", "lookup-failed": "读取许可失败", "encoder-unavailable": "本机编码器不可用",
  "encoding-failed": "编码失败", "ranking-failed": "相似度计算失败", "timeout-or-cancelled": "超时或取消",
  "project-mismatch": "仓库或固定提交已变化", "public-identity-unverified": "无法确认公开仓库身份",
  "permission-changed": "当前许可或来源已变化", "already-frozen": "固定资料已包含", "duplicate-path": "本轮已有该路径",
  "source-unavailable": "源码不可读或超过读取额度", "source-unrelated": "源码关联不足", budget: "资料额度不足",
  "handoff-unavailable": "交接未完成", "handoff-receipt-failed": "交接记录未写入", "missing-receipt": "缺少模型依据",
  "not-referenced": "模型未标注引用", "unmatched-receipt": "回执无法匹配此提交与路径", "invalid-evidence": "源码行或计划结论未匹配",
  irrelevant: "与结论无关", conflicting: "依据冲突", insufficient: "依据不足",
};

function showPlanningUsage() {
  const current = ++generation;
  const form = node("form");
  const label = node("label", "会话 ID（可选）");
  const input = node("input");
  label.append(input);
  const results = node("div");
  form.append(label, node("button", "查询", "button"), button("返回经验", () => render()));
  detail.replaceChildren(node("h3", "规划引用记录"), form, results);
  input.focus();
  let query = 0;
  async function read() {
    const requested = ++query;
    const flow = input.value.trim();
    results.replaceChildren();
    feedback("正在读取最近的规划引用记录…");
    try {
      const { events } = await request(`/planning-usage${flow ? `/${encodeURIComponent(flow)}` : ""}`);
      if (current !== generation || requested !== query) return;
      for (const item of events) {
        const state = [useStates[item.state], useReasons[item.reason], item.path, item.revision].filter(Boolean).join(" · ");
        results.append(node("p", state), node("small", `${new Date(item.at).toLocaleString("zh-CN")} · 会话 ${item.flowId} · ${item.phase} · 尝试 ${item.attemptId} · 产物 ${item.artifactId} v${item.artifactVersion}${
          item.planLine ? ` · 开发计划第 ${item.planLine} 行 · 源码第 ${item.sourceLine} 行` : ""}`));
      }
      feedback(events.length ? `最近 ${events.length} 条记录` : "暂无规划引用记录。");
    } catch (error) {
      if (current === generation && requested === query) feedback(error.message, true);
    }
  }
  form.onsubmit = event => { event.preventDefault(); void read(); };
  void read();
}

const openPlanningUsage = button("规划引用记录", showPlanningUsage);
const openDeliveries = button("交付事实", () => load(false, "", true));
byId("search").after(openDeliveries);
const originalHint = filter.placeholder;
openPlanningUsage.hidden = true;
byId("refresh").after(openPlanningUsage);

async function load(approved, note, facts = false) {
  const current = ++generation;
  editing(false);
  search = approved;
  if (deliveries !== facts) {
    filter.value = "";
    selected = undefined;
  }
  deliveries = facts;
  filter.placeholder = facts ? "搜索工单、PR、提交或文件" : originalHint;
  openDeliveries.setAttribute("aria-pressed", String(facts));
  byId("new").hidden = facts;
  byId("search").setAttribute("aria-pressed", String(search));
  byId("review").setAttribute("aria-pressed", String(!search && !facts));
  items = [];
  list.replaceChildren();
  detail.replaceChildren();
  feedback("正在读取项目经验…");
  filter.disabled = true;
  byId("new").disabled = true;
  try {
    if (!repo) {
      const config = await request("");
      if (current !== generation) return;
      repo = config.repo;
      researchPathAvailable = config.researchPathAvailable === true;
      planningAvailable = config.planningAvailable === true;
      openPlanningUsage.hidden = !planningAvailable;
      byId("project").textContent = `${repo} · 个人工作台`;
    }
    const data = facts ? await request("/deliveries") : search ? await request("/approved") : await request("", { action: "refresh" });
    if (current !== generation) return;
    items = data.items;
    filter.disabled = false;
    byId("new").disabled = false;
    render();
    if (facts) return;
    feedback(note || (search ? "只显示当前可复用的批准版本。" : "默认仅在本机检索。若本仓已授权，调研、规划和开发时可向 Codex 发送已批准经验的相关短句。"));
  } catch (error) {
    if (current === generation) feedback(error.message, true);
  }
}

trigger.hidden = false;
trigger.onclick = () => { dialog.showModal(); void load(false); };
byId("close").onclick = () => dialog.close();
byId("new").onclick = () => edit();
byId("review").onclick = () => load(false);
byId("search").onclick = () => load(true);
byId("refresh").onclick = () => {
  if (detail.querySelector("form")) return feedback("输入已保留。请先保存或取消编辑，再刷新。");
  return load(search, "", deliveries);
};
filter.oninput = render;
dialog.onclose = () => {
  ++generation;
  repo = selected = undefined;
  byId("project").textContent = filter.value = "";
  openPlanningUsage.hidden = true;
  items = [];
  detail.replaceChildren();
  list.replaceChildren();
  feedback("");
};
window.addEventListener("pagehide", () => dialog.close());
