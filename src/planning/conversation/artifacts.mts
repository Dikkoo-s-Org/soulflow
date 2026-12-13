// 保留既有调用入口，在线规划和离线回放各自依赖阶段产物构造逻辑。
export { buildPhaseOutput, clarificationOrigin, nextTargets } from "./phase-output.mts";
export { replayPlanning } from "./replay/run.mts";
export type { ReplayReceipt, ReplayReview, ReplayRun, ReplaySample, ReplayScope } from "./replay/contracts.mts";
