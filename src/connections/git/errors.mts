export class GitSourceError extends Error {}

// 只识别 Git 在本机报告的网络故障。远端提示、鉴权失败和不明错误均不作为重试依据。
export function transientFetchFailure(error: unknown) {
  if (!(error instanceof Error) || !("stderr" in error) || typeof error.stderr !== "string") return false;
  return error.stderr.split(/\r?\n/).some(line =>
    /^fatal: unable to access '[^']+': (?:The requested URL returned error: (?:500|502|503|504)$|Could not resolve host:|Failed to connect to |Connection timed out|Recv failure: Connection reset by peer)/.test(line)
    || /^error: RPC failed; (?:curl (?:6|7|18|28|52|55|56|92) |HTTP (?:500|502|503|504)\b)/.test(line));
}
