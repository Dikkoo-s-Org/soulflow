import { randomBytes } from "node:crypto";

const suffixBytes = 6;
const prefix = "feat/";
const branch = new RegExp(`^${prefix}([1-9]\\d*)-[a-f0-9]{${suffixBytes * 2}}$`);

export function createIssueBranch(issue: number) {
  if (!Number.isSafeInteger(issue) || issue < 1) throw Error("工单编号无效。");
  return `${prefix}${issue}-${randomBytes(suffixBytes).toString("hex")}`;
}

export function isIssueBranch(value: string, issue?: number) {
  const number = branch.exec(value)?.[1];
  return number !== undefined && Number.isSafeInteger(Number(number)) && (issue === undefined || number === String(issue));
}
