import { runTrial } from "./retrieval.mts";

const { SOULFLOW_TRIAL_DATABASE, SOULFLOW_TRIAL_ENCODER } = process.env;
if (!SOULFLOW_TRIAL_DATABASE || !SOULFLOW_TRIAL_ENCODER) throw Error("缺少试验数据库或本地模型路径");
console.log(JSON.stringify(await runTrial(SOULFLOW_TRIAL_DATABASE, SOULFLOW_TRIAL_ENCODER), null, 2));
