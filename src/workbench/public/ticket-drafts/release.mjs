const releaseStatusLabels = {
  "needs-evidence": "待补证或复核",
  "awaiting-approval": "待授权",
  "awaiting-launch": "已授权，派发待继续",
  "waiting-dependency": "等待前置工单验收",
  reviewing: "复核中",
  eligible: "可派发",
  running: "执行中",
  ready: "产物已就绪",
  failed: "执行失败",
  blocked: "已阻塞",
};
const artifactReviewLabels = { accepted: "补丁已验收", rejected: "补丁未通过验收", invalid: "补丁版本无效" };

export function createTicketReleaseControls(node, request, batchId, ticket) {
  const controls = node("section");
  const progress = node("p", undefined, releaseStatusLabels["needs-evidence"]);
  progress.setAttribute("role", "status");
  const details = node("details");
  details.append(node("summary", undefined, "填写复核依据"));
  const fields = ticket.criteria.map(({ id, text }) => {
    const group = node("fieldset");
    group.append(node("legend", undefined, text));
    const procedure = node("textarea");
    const expected = node("textarea");
    for (const [label, field, length] of [["验证步骤", procedure, 500], ["预期结果", expected, 300]]) {
      const element = node("label", undefined, label);
      field.maxLength = length;
      element.append(field);
      group.append(element);
    }
    details.append(group);
    return { id, procedure, expected };
  });
  const path = `/api/ticket-drafts/${encodeURIComponent(batchId)}/intake`;
  function button(label, action) {
    const result = node("button", "button button-secondary", label);
    result.type = "button";
    result.addEventListener("click", action);
    return result;
  }
  function submit(action, evidence, success) {
    void request(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ticket: ticket.id, ...(evidence ? { evidence } : {}) }) }, success);
  }
  const review = button("复核这张工单", () => submit("review", fields.map(({ id, procedure, expected }) =>
    ({ criterion: id, procedure: procedure.value, expected: expected.value })), "已更新工单复核。"));
  const approve = button("授权派发", () => submit("approve", undefined, "已记录执行授权。"));
  approve.hidden = true;
  const refresh = button("更新放行状态", () => void request(path, {}));
  function update(row) {
    progress.textContent = [releaseStatusLabels[row.status], artifactReviewLabels[row.artifactReview],
      row.waitingOn.length ? `前置：${row.waitingOn.join("、")}` : "", row.problem ?? row.finding?.summary].filter(Boolean).join(" · ");
    approve.hidden = row.status !== "awaiting-approval" && row.status !== "awaiting-launch";
    approve.textContent = row.status === "awaiting-launch" ? "继续派发" : "授权派发";
    review.hidden = row.status !== "needs-evidence";
    details.hidden = review.hidden;
  }
  details.append(review);
  controls.append(progress, details, approve, refresh);
  return { controls, update };
}
