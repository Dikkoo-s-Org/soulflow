// 保留原报表入口。在线存储直接依赖活动查询，离线分析只接收调用方提供的证据。
export { defaultAuditThresholds, prepareActivityReport } from "./activity-report.mts";
export { analyzeTrialEvidence } from "./trial/comparison.mts";
export type { TrialEvidenceInput } from "./trial/contracts.mts";
