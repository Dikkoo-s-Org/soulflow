export const deliveryTestPath = /^tests\/(?:[a-z\d_-]+\/)*[a-z\d_.-]+\.test\.(?:mjs|mts|ts|js)$/i;

export type DeliveryValidation = {
  commands: { step: "install" | "focused" | "hardcoding" | "check"; exitCode: 0 }[];
  testFiles: string[];
  nodeVersion?: string;
  stripTypes?: true;
  passed: { path: string; name: string }[];
  skipped: { name: string; reason: string; suite?: true }[];
  skippedTotal?: number;
};
