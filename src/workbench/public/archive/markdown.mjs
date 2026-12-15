const names = { research: "调研记录", requirements: "需求说明", technology: "技术选型", prd: "PRD", "development-plan": "开发计划" };
const judgments = { fact: "事实", inference: "推断", recommendation: "建议", unverified: "待核实" };
const statuses = { verified: "来源记录完整，仍以实际复核为准", unverified: "待核实", missing: "缺少来源，待核实" };
const cleanText = text => text.replace(/<!--\s*souflow-evidence:v1\b((?:"(?:\\[\s\S]|[^"\\])*"|(?!"|-->)[\s\S])*?)(?:-->|$)|<!--\s*souflow-evidence:v1\b[\s\S]*$/g, "").trim();

function publicEvidence(artifact) {
  return (artifact.evidence ?? []).filter(item => item.visibility === "public").flatMap(item => {
    const value = item.source;
    let source;
    if (value.kind === "code") source = { kind: value.kind, repo: value.repo, revision: value.revision, path: value.path, line: value.line,
      ...(value.endLine === undefined ? {} : { endLine: value.endLine }) };
    if (value.kind === "web") source = { kind: value.kind, url: value.url, accessedAt: value.accessedAt };
    if (value.kind === "paper") source = { kind: value.kind, identifier: value.identifier, ...(value.url === undefined ? {} : { url: value.url }) };
    if (value.kind === "experiment") source = { kind: value.kind, revision: value.revision, record: value.record, command: value.command, result: value.result };
    return source ? [{ id: item.id, visibility: "public", source }] : [];
  });
}

export function documentHeader(artifact) {
  const restricted = new Set([...(artifact.evidence ?? []), ...(artifact.conclusions ?? [])]
    .filter(item => item.visibility !== "public").map(item => item.id));
  const evidence = publicEvidence(artifact).filter(item => !restricted.has(item.id));
  const conclusions = (artifact.conclusions ?? []).filter(item => item.visibility === "public" && !restricted.has(item.id)).map(item => ({
    id: item.id, visibility: "public", sectionIndex: item.sectionIndex, text: item.text,
    judgment: item.evidenceIds.length && item.evidenceIds.every(id => evidence.some(source => source.id === id
      && source.source.kind !== "experiment" && source.source.kind !== "code")) ? item.judgment : "unverified",
    evidenceIds: item.evidenceIds.filter(id => !restricted.has(id)), ...(item.conditions === undefined ? {} : { conditions: item.conditions }),
    ...(item.limitations === undefined ? {} : { limitations: item.limitations }),
  }));
  return {
    type: artifact.kind, id: artifact.id, version: artifact.version,
    upstream: artifact.upstream.map(({ id, version }) => ({ id, version })),
    repository: artifact.repositorySource ? { repo: artifact.repositorySource.repo, revision: artifact.repositorySource.revision } : null,
    evidenceStatus: !evidence.length ? "missing" : evidence.some(item => item.source.kind === "experiment" || item.source.kind === "code")
      || conclusions.some(item => item.judgment === "unverified") ? "unverified" : artifact.evidenceStatus ?? "unverified",
    evidence, conclusions,
    acceptanceIds: [...(artifact.acceptanceIds ?? [])],
    diagnostics: (artifact.evidenceDiagnostics ?? []).filter(item => !restricted.has(item.id)).map(({ code, id, sectionIndex }) => ({ code, id, sectionIndex })),
  };
}

export function documentIntroduction(artifact) {
  const header = documentHeader(artifact);
  const conclusions = [...header.conclusions].sort((left, right) =>
    Number(right.judgment === "recommendation") - Number(left.judgment === "recommendation"));
  return [`证据状态：${statuses[header.evidenceStatus] ?? statuses.unverified}。`,
    ...conclusions.map(item => [`**${judgments[item.judgment] ?? judgments.unverified} · ${item.id}**：${item.text}`,
      ...(item.conditions ? [`适用条件：${item.conditions}`] : []),
      ...(item.limitations ? [`局限：${item.limitations}`] : []),
      ...(item.evidenceIds.length ? [`来源：${item.evidenceIds.join("、")}`] : []),
    ].join("\n\n")),
    ...header.diagnostics.map(item => `待核实：${item.code} · ${item.id} · ${artifact.id} v${artifact.version} · 第 ${item.sectionIndex + 1} 段。`),
  ].join("\n\n");
}

export function describeEvidence(source) {
  if (source.kind === "code") return `${source.repo}@${source.revision} · ${source.path}:${source.line}${source.endLine === undefined ? "" : `-${source.endLine}`}`;
  if (source.kind === "web") return `${source.url} · 读取日期 ${source.accessedAt}`;
  if (source.kind === "paper") return `${source.identifier}${source.url ? ` · ${source.url}` : ""}`;
  return `${source.record} · ${source.revision}\n命令：${source.command}\n结果：${source.result}`;
}

export function documentMarkdown(flow, artifact, readingText = (_flow, _artifact, text) => text) {
  if (!Object.hasOwn(names, artifact.kind)) return;
  const header = documentHeader(artifact);
  // 每个值使用 JSON 编码；这些标量和流式数组、对象均属于 YAML 1.2 的 JSON 子集。
  const frontMatter = Object.entries(header).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  const sections = artifact.sections.map(section => [
    ...(section.title === names[artifact.kind] ? [] : [`## ${section.title}`]),
    cleanText(readingText(flow, artifact, section.text)),
  ].join("\n\n"));
  const sources = header.evidence.length ? ["## 来源记录", ...header.evidence.map(item => `### ${item.id}\n\n${describeEvidence(item.source)}`)] : [];
  return ["---", frontMatter, "---", "", `# ${names[artifact.kind]}`, "", documentIntroduction(artifact), "", ...sections, ...sources, ""].join("\n\n").replace(/^---\n\n/, "---\n").replace(/\n\n---\n/, "\n---\n");
}

export function createDocumentMarkdown(MarkdownIt) {
  const markdown = new MarkdownIt({ html: false, breaks: true }).disable("image");
  const validateLink = markdown.validateLink.bind(markdown);
  // 文档内容来自模型和用户。禁止主动加载远端资源，并限制可点开的链接协议。
  markdown.validateLink = url => validateLink(url)
    && (!/^[a-z][a-z\d+.-]*:/i.test(url) || /^(https?|mailto):/i.test(url));
  const render = text => markdown.render(text);
  render.download = documentMarkdown;
  render.introduction = documentIntroduction;
  return render;
}
