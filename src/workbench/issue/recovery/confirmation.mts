import type { IssueTracker } from "../../../connections/issue-tracker.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import { exactKeys } from "../../../integrity/fields.mts";
import type { DecisionCard } from "../../decisions/demo.mts";
import { stillAssignee } from "../claims.mts";
import type { IssueDeliveryOptions, SaveIssueClaim } from "../contracts.mts";
import { workerRepairCandidate } from "./worker.mts";

const approve = "按原范围续派一次";
const decline = "放弃本次续派";
const requestId = /^d-([1-9]\d*)-([a-f0-9]{64})$/;

export function createWorkerRepairConfirmation(options: {
  repo: string; claims: ReadonlyMap<number, Claim>; delivery: IssueDeliveryOptions | undefined;
  connectionFor: (actor: string) => IssueTracker;
  available: (claim: Claim) => boolean;
  save: SaveIssueClaim; dispatch: () => void;
}) {
  const { claims, delivery, repo } = options;
  const pending = new Set<Promise<number>>();
  function candidate(c: Claim, actor: string) {
    if (!delivery || c.claimedBy !== actor || c.phase !== "deliveryFailed" || !options.available(c)) return;
    return workerRepairCandidate(repo, c, delivery);
  }
  function cards(actor: string): DecisionCard[] {
    if (!delivery?.automaticWorkerRepair?.confirmationBinding) return [];
    return [...claims.values()].flatMap<DecisionCard>(c => {
      const request = candidate(c, actor);
      if (!request) return [];
      const { binding, attemptId, approval, revision } = request;
      return [{
        id: `d-${c.number}-${binding}`, flowId: approval.flowId, kind: "github-authorization",
        title: `${repo} #${c.number} 检查失败，是否让设备修复一次？`, status: "pending",
        session: `开发计划 v${approval.version} · ${revision.slice(0, 8)}`,
        prompt: [`原提交：${revision}`, `可编辑范围：${c.delivery?.files.join("、")}`,
          `失败派发：${attemptId}`, `候选补丁摘要：${c.failure?.candidatePatchDigest}`,
          ...(c.failure?.isolation?.diagnostics ?? [])].join("\n"),
        questions: [{ id: "authorization", title: "一次修复授权", allowCustom: false,
          prompt: "原授权未包含续派。是否将原候选和上述诊断交给设备，在原提交上修复并重新运行全部检查？",
          options: [{ label: approve, description: "仅限本次失败。含补丁纠正，最多再调用 Codex 两次。检查通过后沿用原草稿 PR 授权。" },
            { label: decline, description: "保留失败记录，关闭这次确认，不再续派。" }] }], timeline: [],
      }];
    });
  }
  async function answer(id: string, actor: string, value: unknown) {
    const match = requestId.exec(id);
    const c = claims.get(Number(match?.[1]));
    if (!c || !match || candidate(c, actor)?.binding !== match[2]) return 409;
    const choice = (value as { authorization?: unknown } | null)?.authorization;
    if (!exactKeys(value, ["authorization"]) || (choice !== approve && choice !== decline)) return 422;
    const connection = options.connectionFor(actor);
    const observed = await Promise.all([connection.account(), connection.read(c.number)]).catch(() => undefined);
    if (!observed) return 503;
    const [account, issue] = observed;
    // 远端回读期间可能发生并发确认、接手或审批变更。只在重新核对后同步落库。
    const latest = claims.get(c.number);
    const current = latest && candidate(latest, actor);
    if (!latest || !current || current.binding !== match[2] || account.toLowerCase() !== latest.account.toLowerCase()
      || issue.number !== c.number || !stillAssignee(latest, issue) || issue.pulls.length) return 409;
    const decision = choice === approve ? "approved" : "declined";
    try {
      options.save({ ...latest, workerRepairDecision: { actor, at: Date.now(), decision,
        binding: current.binding, attemptId: current.attemptId } }, `worker-repair-${decision}`);
    } catch { return 503; }
    if (decision === "approved") options.dispatch();
    return 200;
  }
  return {
    cards, has: (id: string) => requestId.test(id),
    answer(id: string, actor: string, value: unknown) {
      const task = answer(id, actor, value).finally(() => pending.delete(task));
      pending.add(task);
      return task;
    },
    close: () => Promise.allSettled(pending),
  };
}
