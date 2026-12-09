import type { Checkpoint } from "../../audit/contracts.mts";
import type { CodeOffer } from "../../execution/code-worker/protocol.mts";
import type { WorkerTokenTurn } from "../../execution/code-worker/usage.mts";

type JobIdentity = Pick<CodeOffer, "id" | "digest">;
export type Pending = JobIdentity & { tokenTurns?: WorkerTokenTurn[] };
type Journal = { instance: string; pending: Pending[] };

export function openDeviceJournal(checkpoint: Checkpoint<Journal>, defaultInstance: string) {
  const state = checkpoint.load()[0] ?? { instance: defaultInstance, pending: [] };
  const save = () => {
    if (!checkpoint.save("journal", state)) throw Error("设备无法写入回执状态。");
  };
  save();

  return {
    instance: state.instance,
    pending() {
      return [...state.pending];
    },
    register({ id, digest }: JobIdentity): Pending {
      const job = { id, digest };
      state.pending.push(job);
      save();
      return job;
    },
    remove(id: string) {
      state.pending = state.pending.filter(job => job.id !== id);
      save();
    },
    recordTokenTurn(job: Pending, stage: WorkerTokenTurn["stage"]) {
      const turn: WorkerTokenTurn = { stage };
      job.tokenTurns ??= [];
      job.tokenTurns.push(turn);
      save();
      return (usage: NonNullable<WorkerTokenTurn["usage"]>) => {
        turn.usage = usage;
        save();
      };
    },
  };
}
