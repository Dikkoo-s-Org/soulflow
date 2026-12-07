import type { EventOf } from "../audit/contracts.mts";
import type { WorkerAttempt } from "./code-worker-attempt.mts";
import type { RemoteJob } from "./remote-handoff-state.mts";

type WorkerReceiptDetails = NonNullable<WorkerAttempt["receipt"]>;
type RemoteCodeDetails =
  | { action: "connected" | "reconnected"; direction: "from-device"; device: string; repo: string; slots: number }
  | { action: "acceptance-denied" | "acceptance-assignment-denied"; direction: "from-device"; device: string; repo: string; issue: number; at: number }
  | (Pick<WorkerAttempt, "repo" | "issue" | "revision" | "device" | "digest" | "assignedLoad" | "slots" | "issueRevision"> & {
      action: WorkerAttempt["state"]; at: number; planVersion: number; batchDigest: string; direction: "to-device" | "from-device" | "host";
      deviceAt?: number; thread?: string | undefined; patch?: string | undefined; failureStage?: WorkerReceiptDetails["failureStage"];
      failureReason?: WorkerReceiptDetails["failureReason"];
      isolation?: WorkerReceiptDetails["isolation"]; patchDiagnostics?: WorkerReceiptDetails["patchDiagnostics"]; patchDiagnosticSummary?: string;
      candidateDigest?: string | undefined; candidateFiles?: WorkerReceiptDetails["candidateFiles"]; candidatePatchDigest?: string | undefined;
    });

export type RemoteWorkerDetails = {
  "remote.device":
    | { action: "created" | "paired" | "revoked"; name: string; actor: string }
    | { action: "pairing-started"; name: string; actor: string; expiresAt: number }
    | { action: "connected" | "reconnected" | "heartbeat"; direction: "from-device"; at: number; name?: string };
  "remote.job": Pick<RemoteJob, "deviceId" | "revision" | "status"> & {
    action: "queued" | "claimed" | "progress" | "finished"; received: number; actor?: string | undefined;
    direction?: "to-device" | "from-device"; at?: number;
  };
  "remote.code": RemoteCodeDetails;
};

export type RemoteWorkerEvent = EventOf<RemoteWorkerDetails>;
export type RemoteHandoffEvent = EventOf<Pick<RemoteWorkerDetails, "remote.device" | "remote.job">>;
export type RemoteCodeEvent = EventOf<Pick<RemoteWorkerDetails, "remote.code">>;
