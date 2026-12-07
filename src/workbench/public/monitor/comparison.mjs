const comparisonReasons = {
  "not-started": "工单尚未开工",
  "missing-endpoint": "缺少已确认的会话时间端点",
  "legacy-receipt": "回执缺少可比较的单调时间（含旧格式回执）",
  "different-devices": "两次尝试来自不同设备",
  "different-processes": "两次尝试来自同一设备的不同进程",
  "same-session": "两次选择指向同一个 Codex 会话",
};

export function createCodeComparison(node, work, jobKey) {
  const panel = node("fieldset", "monitor-session");
  panel.style.minInlineSize = "0";
  panel.hidden = true;
  panel.append(node("legend", "", "比较 Codex 会话时间"));
  const selects = ["第一次尝试", "第二次尝试"].map(text => {
    const label = node("label", "monitor-meta", text);
    const select = node("select", "");
    select.style.maxInlineSize = "100%";
    label.append(" ", select);
    panel.append(label);
    return select;
  });
  const status = node("p", "monitor-meta");
  status.setAttribute("role", "status");
  panel.append(status);
  work.before(panel);
  let optionKey;
  let evidence;

  function describe(first, second) {
    if (!first || !second) return "选择两张工单的具体尝试。";
    const pair = evidence?.pairs[`${first}/${second}`] ?? evidence?.pairs[`${second}/${first}`];
    const queued = first.startsWith("queued/") || second.startsWith("queued/");
    const reason = queued ? "not-started" : evidence?.unavailable[first] ?? evidence?.unavailable[second] ?? pair?.reason;
    if (reason) return `无法比较 · ${comparisonReasons[reason]}`;
    if (!pair) return "无法比较 · 当前快照缺少比较结果";
    return pair.overlapMs === 0 ? "无重叠" : `重叠 ${pair.overlapMs} 毫秒`;
  }

  function refreshResult() {
    const result = describe(selects[0].value, selects[1].value);
    if (status.textContent !== result) status.textContent = result;
  }
  for (const select of selects) select.addEventListener("change", refreshResult);

  return (attempts = [], jobs = [], comparisons) => {
    evidence = comparisons;
    const options = attempts.map(item => [item.id, `${item.repo} #${item.issue} · ${item.name} · ${item.id.slice(0, 8)}`]);
    for (const job of jobs) {
      const key = jobKey(job);
      if (job.status === "queued" && key) options.push([`queued/${key}`, `${job.ticketId} · ${job.task} · 排队中`]);
    }
    panel.hidden = !options.length;
    const key = JSON.stringify(options);
    if (key !== optionKey) {
      optionKey = key;
      for (const select of selects) {
        const selected = select.value;
        const placeholder = node("option", "", "请选择工单尝试");
        placeholder.value = "";
        select.replaceChildren(placeholder, ...options.map(([id, text]) => {
          const option = node("option", "", text);
          option.value = id;
          return option;
        }));
        if (options.some(([id]) => id === selected)) select.value = selected;
      }
    }
    refreshResult();
  };
}
