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
let items = [];
let selected;
let search = false;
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
    const referenceFeedback = { authorize: "已授权调研引用。", revoke: "已撤销调研引用，经验仍可检索。" };
    await load(false, referenceFeedback[command.action]
      || (entry.status === "pending" ? "已保存，批准后才能检索。" : states[entry.status]));
  } catch (error) {
    if (current !== generation) return;
    feedback(error.message, true);
    if (error.status === 409 && command.action === "revise") await compare(command, current);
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
  for (const input of [filter, byId("review"), byId("search"), byId("new")]) input.disabled = active;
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

function editPermission(row) {
  ++generation;
  editing(true);
  detail.replaceChildren(node("h3", "授权调研引用"),
    node("p", `${repo} · 当前经验 v${row.version} · 许可绑定新版本 v${row.version + 1}`),
    node("p", "用途为在调研阶段引用该提交中的公开源码。"));
  const form = node("form");
  for (const [name, title] of [["revision", "固定提交号"], ["path", "公开文件的仓库相对路径"]]) {
    const label = node("label", title);
    const input = node("input");
    input.name = name;
    input.required = true;
    label.append(input);
    form.append(label);
  }
  const confirm = node("label", "我授权在本项目调研中引用上述版本和路径的公开源码");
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
    void save({ action: "authorize", id: row.id, version: row.version, confirmed: true,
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
    void request(`/${row.id}`).then(({ permissions }) => {
      if (current !== generation) return;
      const permission = permissions.find(item => item.version === row.version);
      if (permission || (researchPathAvailable && row.available)) showPermission(controls, row, permission);
    }).catch(error => {
      if (current === generation) feedback(error.message, true);
    });
  }
  if (row.available) controls.append(button("修订", () => edit(row)));
  controls.append(button("版本记录", async () => {
    try {
      const { history, permissions } = await request(`/${row.id}`);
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

function render() {
  editing(false);
  ++generation;
  const query = filter.value.trim().toLowerCase();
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

async function load(approved, note) {
  const current = ++generation;
  editing(false);
  search = approved;
  byId("search").setAttribute("aria-pressed", String(search));
  byId("review").setAttribute("aria-pressed", String(!search));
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
      byId("project").textContent = `${repo} · 个人工作台`;
    }
    const data = search ? await request("/approved") : await request("", { action: "refresh" });
    if (current !== generation) return;
    items = data.items;
    filter.disabled = false;
    byId("new").disabled = false;
    render();
    feedback(note || (search ? "只显示当前可复用的批准版本。" : "请逐条核对内容与来源。交付复核通过后仍需本人批准。"));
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
  return load(search);
};
filter.oninput = render;
dialog.onclose = () => {
  ++generation;
  repo = selected = undefined;
  byId("project").textContent = filter.value = "";
  items = [];
  detail.replaceChildren();
  list.replaceChildren();
  feedback("");
};
window.addEventListener("pagehide", () => dialog.close());
