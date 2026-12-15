import { references } from "./references.mjs";
import { layoutFindings } from "./rules.mjs";
import { commit, git, snapshot } from "./snapshot.mjs";

const exceptionsFile = "scripts/quality/layout/exceptions.json";
const rules = new Set(["prefix-directory", "prefix-group", "dedicated-fixture", "scattered-test", "feature-neighbor"]);
const key = finding => `${finding.rule}:${finding.file}:${finding.suggestion}`;

export function analyze(files) {
  const graph = references(files);
  return { findings: layoutFindings(files, graph.edges), ...graph };
}

export function inspectLayout({ full, revision }) {
  const head = commit(full ? revision : "HEAD");
  const current = snapshot(head);
  const result = analyze(current.files);
  const changed = new Set();
  let baseline = new Map();
  let baseRevision;
  if (!full) {
    baseRevision = commit(revision);
    // 不读取 merge-base 或远端分支；浅检出只需当前提交与已检出的第一父提交。
    for (const file of git("diff", "--find-renames", "--name-only", "-z", baseRevision, head, "--", "src", "scripts", "tests").split("\0").filter(Boolean)) changed.add(file);
    baseline = new Map(analyze(snapshot(baseRevision).files).findings.map(finding => [key(finding), finding]));
  }
  const selected = result.findings.filter(finding => {
    const previous = baseline.get(key(finding));
    const related = [...finding.callers, ...finding.relatedPaths, ...(previous?.callers ?? []), ...(previous?.relatedPaths ?? [])];
    return full || changed.has(finding.file) || related.some(path => changed.has(path)) || (!previous && changed.size > 0);
  });
  const findings = selected.map(finding => ({
    ...finding, status: full || baseline.has(key(finding)) ? "existing" : "introduced",
    references: result.edges.filter(edge => edge.from === finding.file || edge.to === finding.file),
  }));
  const records = JSON.parse(current.files.get(exceptionsFile) ?? '{"exceptions":[]}').exceptions;
  if (!Array.isArray(records)) throw Error(`${exceptionsFile} 的 exceptions 必须是数组`);
  const warnings = [];
  const exceptions = [];
  const seen = new Set();
  for (const record of records) {
    if (!rules.has(record.rule) || typeof record.file !== "string" || typeof record.reason !== "string" || !record.reason.trim()) throw Error(`${exceptionsFile} 的每条例外需要有效 rule、file 和非空 reason`);
    const identity = `${record.rule}:${record.file}`;
    if (seen.has(identity)) throw Error(`${exceptionsFile} 包含重复例外 ${identity}`);
    seen.add(identity);
    if (!result.findings.some(finding => finding.file === record.file && finding.rule === record.rule)) warnings.push(`${identity} 已无对应提示，应复核并移除过期记录。`);
    for (const finding of findings.filter(item => item.file === record.file && item.rule === record.rule)) {
      finding.exception = record.reason;
      exceptions.push(finding);
    }
  }
  return {
    mode: full ? "all" : "pull-request", revision: head, ...(baseRevision ? { baseRevision } : {}),
    coverage: current.coverage, excluded: current.excluded, changedFiles: [...changed].sort(),
    findings: findings.filter(finding => !finding.exception), exceptions, warnings,
    blindSpots: result.blindSpots.filter(spot => full || changed.has(spot.file) || spot.candidates?.some(file => changed.has(file))),
    limitations: ["只读取提交内容；未提交和未跟踪文件不参与。", "JS/TS 使用已有 TypeScript 语法树；只解析显式完整相对路径或仓库路径，不推断别名、扩展名和运行时路径。", "其他文本仅记录字面量引用；动态加载、HTTP 资源、容器挂载及根目录工程配置仍需人工或实际入口验证。", "启发式提示与例外均不阻断合并，也不自动移动文件。"],
  };
}
