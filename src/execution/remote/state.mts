export type RemoteFile = { path: string; sha256: string; bytes: number; text: string };
export type RemoteFileReceipt = { sha256: string; bytes: number; headings: number };
export type RemoteDevice = { id: string; name: string; keyHash: string; instance?: string; lastSeen?: number; revoked?: true; owner?: string };
export type RemoteJob = {
  id: string; deviceId: string; revision: string;
  files: Array<Omit<RemoteFile, "text"> & { text?: string }>;
  receipts: RemoteFileReceipt[]; status: "queued" | "running" | "ready" | "failed";
  queuedAt?: number; finishedAt?: number;
};
