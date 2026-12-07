import type { IssuePull } from "../../connections/issue-tracker.mts";
import type { AccountAssignment } from "../../execution/codex/accounts/dispatch.mts";
import type { CheckedIssue, DeliveryFailure, DeliveryTarget, PreparedDelivery } from "../execution-contracts.mts";

export type DeviceWait = { version: 1; binding: string; offered?: string };

export type IssueDevelopmentState = {
  sessionId?: string; report?: string;
  accountAssignment?: AccountAssignment;
  target?: DeliveryTarget; pull?: IssuePull; prepared?: PreparedDelivery;
  checked?: CheckedIssue;
  attemptedCheckedRecovery?: boolean;
  localCandidateRecovery?: { revision: string; sha256: string };
  failure?: DeliveryFailure;
  retryCount?: number; retriedWorkerAttempt?: string; pendingWorkerAttempt?: string;
  recoveryDispatchAttempt?: string; interruptedDevelopment?: boolean;
  recoveredWorkerAttempts?: string[];
  deviceWait?: DeviceWait;
};
