import { createHash } from "node:crypto";

export const sha256HexPattern = /^[a-f0-9]{64}$/;

export function sha256Hex(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}
