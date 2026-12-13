import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import type { SourceHandoff, SourceProducer } from "../../delivery/source-handoff.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
export type { SourceHandoff, SourceProducer } from "../../delivery/source-handoff.mts";
import { IssueDeliverySourcesChanged } from "../../delivery/execution-contracts.mts";

export { IssueDeliverySourcesChanged } from "../../delivery/execution-contracts.mts";

type Git = (args: string[]) => Promise<string>;

const splitPaths = (value: string) => value.split("\0").filter(Boolean);

export async function checkoutReviewedIssueBase(git: Git, spec: DeliverySpec, upstream: readonly string[],
  resolveProducers?: () => Promise<readonly SourceProducer[]>) {
  const commits = [...(spec.baseRevision ? [spec.baseRevision] : []), ...upstream];
  for (const sha of commits) {
    if (!gitSha1Pattern.test(sha)) throw Error("上游合并提交无效。");
    await git(["merge-base", "--is-ancestor", sha, "HEAD"]);
  }
  if (!spec.baseRevision) return;
  // 独立工单使用已审查的提交。依赖工单只推进到已声明并验证的上游合并。
  const base = upstream.length ? await git(["rev-list", "--topo-order", "--max-count=1", ...upstream]) : spec.baseRevision;
  for (const sha of commits) await git(["merge-base", "--is-ancestor", sha, base]);
  const paths = [...spec.files, ...(spec.sourcePaths ?? []), ...(spec.basePlanPath ? [spec.basePlanPath] : [])];
  let handoff: SourceHandoff | undefined;
  if (base !== spec.baseRevision) {
    try { await git(["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", spec.baseRevision, base, "--", ...paths]); }
    catch {
      if (!resolveProducers || !spec.sourceFrom?.length) throw new IssueDeliverySourcesChanged();
      try {
        handoff = await proveSourceHandoff(git, spec.baseRevision, base,
          [...spec.files, ...(spec.basePlanPath ? [spec.basePlanPath] : [])], spec.sourcePaths ?? [], await resolveProducers());
        if (!handoff) throw new IssueDeliverySourcesChanged();
      } catch { throw new IssueDeliverySourcesChanged(); }
    }
  }
  await git(["switch", "--detach", base]);
  return handoff;
}

export async function checkoutApprovedRefresh(git: Git, execution: string): Promise<void> {
  // 仅恢复已有修订时固定旧授权提交；旁支祖先不能冒充默认分支的已批准版本。
  if (!gitSha1Pattern.test(execution)
    || !(await git(["rev-list", "--first-parent", "HEAD"])).split("\n").includes(execution)) {
    throw new IssueDeliverySourcesChanged();
  }
  await git(["switch", "--detach", execution]);
}

export async function proveRefreshedSources(git: Git, original: string, execution: string, paths: readonly string[],
  planPath: string | undefined, upstream: readonly string[], producers: readonly SourceProducer[]): Promise<SourceHandoff> {
  const changed = () => new IssueDeliverySourcesChanged();
  if (![original, execution, ...upstream].every(sha => gitSha1Pattern.test(sha))
    || execution === original || !producers.length || await git(["rev-parse", "HEAD"]) !== execution) throw changed();
  const history = (await git(["rev-list", "--first-parent", "--parents", execution, `^${original}`]))
    .split("\n").filter(Boolean).map(line => line.split(" "));
  if (history.at(-1)?.[1] !== original || upstream.some(merge => !history.some(([sha]) => sha === merge))
    || producers.some(producer => !upstream.includes(producer.merge))) throw changed();
  if (planPath) {
    try { await git(["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", original, execution, "--", planPath]); }
    catch { throw changed(); }
  }
  const relevant = [...new Set(paths)];
  const changedPaths = splitPaths(await git(["--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff",
    "--no-textconv", original, execution, "--", ...relevant]));
  const blobs = readBlobs(await git(["--literal-pathspecs", "ls-tree", "-z", execution, "--", ...relevant]), relevant);
  if (!changedPaths.length) throw changed();
  return { original, execution, producers, changedPaths, blobs, refreshed: true };
}

function readBlobs(raw: string, relevant: readonly string[]): SourceHandoff["blobs"] {
  const blobs = splitPaths(raw).map(entry => {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    if (!match?.[1] || !match[2] || !match[3] || !relevant.includes(match[3])) throw new IssueDeliverySourcesChanged();
    return { path: match[3], mode: match[1], sha: match[2] };
  });
  if (new Set(blobs.map(blob => blob.path)).size !== new Set(relevant).size) throw new IssueDeliverySourcesChanged();
  return blobs;
}

export async function proveSourceHandoff(git: Git, original: string, execution: string, fixedPaths: readonly string[],
  sources: readonly string[], producers: readonly SourceProducer[]): Promise<SourceHandoff | undefined> {
  const changed = () => new IssueDeliverySourcesChanged();
  const byMerge = new Map(producers.map(producer => [producer.merge, producer]));
  const byPath = new Map<string, SourceProducer>();
  const fixed = new Set(fixedPaths);
  const input = new Set(sources);
  if (!gitSha1Pattern.test(original) || !gitSha1Pattern.test(execution) || byMerge.size !== producers.length) throw changed();
  for (const producer of producers) {
    if (!gitSha1Pattern.test(producer.merge) || !gitSha1Pattern.test(producer.head) || !producer.sources.length) throw changed();
    for (const path of producer.sources) {
      if (byPath.has(path) || !input.has(path) || fixed.has(path) || !producer.files.includes(path)) throw changed();
      byPath.set(path, producer);
    }
  }
  // 从刚克隆的默认分支追溯第一父历史，不能把旁支祖先当成实际交接。
  const history = (await git(["rev-list", "--first-parent", "--parents", "HEAD", `^${original}`]))
    .split("\n").filter(Boolean).map(line => line.split(" "));
  const first = history.findIndex(([sha]) => sha === execution);
  if (first < 0 || history.at(-1)?.[1] !== original) throw changed();
  const relevant = [...fixed, ...input];
  const touched = new Set<string>();
  const verified = new Set<string>();
  for (const [sha, parent, second, ...additional] of history.slice(first)) {
    if (!sha || !parent || !gitSha1Pattern.test(sha) || !gitSha1Pattern.test(parent)) throw changed();
    const producer = byMerge.get(sha);
    if (producer) {
      if (additional.length || (second && second !== producer.head) || sha === producer.head) throw changed();
      verified.add(sha);
    }
    const paths = splitPaths(await git(["--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames",
      "--no-ext-diff", "--no-textconv", parent, sha, "--", ...(producer ? [] : relevant)]));
    if (producer && paths.some(path => !producer.files.includes(path))) throw changed();
    for (const path of paths) {
      if (fixed.has(path) || (input.has(path) && (!producer || byPath.get(path) !== producer))) throw changed();
      if (input.has(path)) touched.add(path);
    }
  }
  if (verified.size !== producers.length) throw changed();
  if (!touched.size) return;
  const blobs = readBlobs(await git(["--literal-pathspecs", "ls-tree", "-z", execution, "--", ...relevant]), relevant);
  return { original, execution, producers, changedPaths: [...touched], blobs };
}
