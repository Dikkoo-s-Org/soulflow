import type { EventOf } from "../audit/contracts.mts";
import type { QualityReceipt } from "../planning/dispatch-quality.mts";
import type { AccountAssignment } from "./codex-account-dispatch.mts";
import type { Run } from "./local-dispatch-state.mts";

type DispatchJob = Run["jobs"][number];
type DispatchArtifact = NonNullable<DispatchJob["artifact"]>;
type CompletedJob = Pick<DispatchJob, "id" | "status"> & {
  model?: string | undefined; threadId?: string | undefined; accountRef?: string | undefined;
  accountAssignment?: AccountAssignment | undefined; startedAt?: number | undefined; finishedAt?: number | undefined;
  artifact?: Pick<DispatchArtifact, "id" | "patchSha256" | "upstream"> & { review?: DispatchArtifact["review"] } | undefined;
};

export type LocalDispatchDetails = {
  "dispatch.prepared": { kind: Run["kind"]; plan: Run["plan"]; revision?: string | undefined; quality?: QualityReceipt | undefined;
    jobs: (Pick<DispatchJob, "id" | "dependsOn"> & { editPaths?: DispatchJob["editPaths"]; modelRoute?: DispatchJob["modelRoute"] })[] };
  "dispatch.started": { kind: Run["kind"]; plan: Run["plan"]; revision?: string | undefined; resumed: boolean };
  "dispatch.reviewed": { jobId: string; artifactId: string; patchSha256: string; plan: Run["plan"]; revision?: string | undefined;
    decision: NonNullable<DispatchArtifact["review"]>; actor?: string | undefined };
  "dispatch.finished": { status: Run["status"]; jobs: CompletedJob[] } | { status: Run["status"]; reason: "restart" };
  "dispatch.account-assigned": { ticketId: string; assignment: AccountAssignment };
  "dispatch.quality": { status: "blocked"; plan: Run["plan"]; revision?: string | undefined; reason: string; quality?: QualityReceipt | undefined };
};

export type LocalDispatchEvent = EventOf<LocalDispatchDetails>;
