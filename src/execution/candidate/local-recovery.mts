import type { LocalCandidate } from "../../delivery/candidate-evidence.mts";
export type { LocalCandidate } from "../../delivery/candidate-evidence.mts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IssueDeliveryFailed } from "../../delivery/execution-contracts.mts";
import { deliveryPath } from "../../delivery/plan.mts";
import { readCandidateSnapshot } from "./snapshot.mts";
import { readLocalCodePatch } from "../local-code-changes.mts";



export async function applyLocalCandidate(target: string, workspace: string, revision: string, candidate: LocalCandidate,
  allowed: readonly string[], git: (args: string[]) => Promise<string>, signal: AbortSignal) {
  const invalid = (reason: "apply" | "scope" | "redacted") => new IssueDeliveryFailed({ stage: "patch", reason });
  if (candidate.revision !== revision) throw invalid("scope");
  try {
    const bytes = await readLocalCodePatch(candidate.patchFile, candidate.sha256);
    const patch = bytes.toString("utf8");
    if (!Buffer.from(patch).equals(bytes) || patch.includes("\0")) throw invalid("apply");
    if (/^\+.*\[已隐藏(?:凭据|私钥)\]/m.test(patch)) throw invalid("redacted");
    const copy = join(target, "approved-local-candidate.patch");
    await writeFile(copy, bytes, { flag: "wx", mode: 0o600, signal });
    const changes = (await git(["apply", "--numstat", "-z", "--", copy])).split("\0").slice(0, -1);
    if (!changes.length || changes.some(change => {
      const match = /^\d+\t\d+\t([^\t\r\n]+)$/.exec(change);
      return !match?.[1] || !deliveryPath.test(match[1]) || !allowed.includes(match[1]);
    })) throw invalid("scope");
    // --index 让新文件、模式变化和未跟踪内容也进入随后的快照校验。
    await git(["apply", "--index", "--whitespace=nowarn", "--", copy]);
    const snapshot = await readCandidateSnapshot(workspace, revision, allowed, signal).catch(() => { throw invalid("scope"); });
    return snapshot.files.map(file => file.path);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof IssueDeliveryFailed) throw error;
    throw invalid("apply");
  }
}
