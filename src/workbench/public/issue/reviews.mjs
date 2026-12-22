// 详情和整批汇总共用提交身份判断。是否允许展示或计入通过数由各自的证据要求决定。
export function matchesCurrentReview(entry, review) {
  const { key } = review;
  return review.current === true && !!key && key.issue === entry.number && key.pull === entry.pull && key.head === entry.head;
}

function summarizeIssue(repo, number, entry) {
  // 汇总只接收当前仓库唯一的有效回执。附加证明留给详情核对。
  const matches = entry?.pull && entry.head && !entry.running && !entry.unavailable
    ? (entry.reviews ?? []).filter(review => matchesCurrentReview(entry, review) && review.key.repo === repo)
    : [];
  const matched = matches.length === 1 ? matches[0] : undefined;
  const proof = matched?.key.verification !== undefined;
  const implementation = matched?.implementation?.status;
  const criteria = matched?.requirements?.criteria;
  let requirements;
  if (criteria?.some(row => row.status === "block")) requirements = "block";
  else if (criteria?.length && criteria.every(row => row.status === "pass")) requirements = "pass";
  const blocked = matched?.status === "block" || implementation === "block" || requirements === "block";
  const passed = !proof && matched?.status === "pass" && implementation === "pass" && requirements === "pass";
  const status = blocked ? (proof ? "复核阻塞 · 附加证明待核对" : "复核阻塞")
    : passed ? "双项通过" : proof ? "附加证明待核对"
      : entry?.unavailable ? "复核回执不可用" : entry?.running ? "复核中" : "尚未复核";
  return { number, implementation: proof ? undefined : implementation, requirements: proof ? undefined : requirements,
    blocked, passed, status, proof, recheck: matched?.recheck };
}

export function summarizeDeliveryReviews(repo, issues, reviews) {
  const byIssue = new Map(reviews.map(entry => [entry.number, entry]));
  const rows = issues.map(number => summarizeIssue(repo, number, byIssue.get(number)));
  const priority = row => row.blocked ? 0 : row.passed ? 2 : 1;
  rows.sort((left, right) => priority(left) - priority(right));
  const issueNumbers = items => items.map(row => `#${row.number}`).join("、");
  const blocked = rows.filter(row => row.blocked);
  const pending = rows.filter(row => !row.passed);
  const proofs = rows.filter(row => row.proof);
  const total = rows.length;
  const counts = total ? [
    "整批交付复核",
    `实现通过 ${rows.filter(row => row.implementation === "pass").length}/${total}`,
    `需求通过 ${rows.filter(row => row.requirements === "pass").length}/${total}`,
    `双项通过 ${rows.filter(row => row.passed).length}/${total}`,
  ].join(" · ") : "整批交付复核";
  const next = blocked.length ? `先处理 ${issueNumbers(blocked)} 的复核阻塞。`
    : pending.length ? `核对 ${issueNumbers(pending)} 的当前提交双项复核。`
      : total ? "全批双项复核通过，请核对验收记录。" : "";
  const proofText = proofs.length ? `附加证明 · ${issueNumbers(proofs)}` : "";
  const labels = rows.map(row => `#${row.number} · ${row.status}`);
  return { counts, next, proofText, labels, rows };
}
