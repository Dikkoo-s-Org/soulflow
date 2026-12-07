import { scrubAuditText } from "../../audit/redaction.mts";
import type { DeliveryValidation } from "../../delivery/validation.mts";

export function readFocusedTests(output: string, testFiles: readonly string[]): Pick<DeliveryValidation, "passed" | "nodeVersion"> {
  let report: { nodeVersion?: unknown; passed?: unknown } | null;
  try { report = JSON.parse(output); } catch { return { passed: [] }; }
  const rows = report?.passed;
  const nodeVersion = report?.nodeVersion;
  if (!Array.isArray(rows) || rows.length > 48 || typeof nodeVersion !== "string" || !/^v\d+\.\d+\.\d+$/.test(nodeVersion)) {
    return { passed: [] };
  }
  const tests = new Map<string, DeliveryValidation["passed"][number]>();
  for (const row of rows) {
    const { path, name } = row ?? {};
    if (typeof path !== "string" || !testFiles.includes(path) || typeof name !== "string"
      || !name.trim() || name.length > 240 || /[\r\n]/.test(name) || !/\bAC-\d+\b/.test(name)) return { passed: [] };
    const safe = scrubAuditText(name);
    tests.set(JSON.stringify([path, safe]), { path, name: safe });
  }
  return { passed: [...tests.values()], nodeVersion };
}

export function readSkippedTests(output: string): Pick<DeliveryValidation, "skipped" | "skippedTotal"> {
  const lines = output.split(/\r?\n/);
  const reported = lines.flatMap(line => {
    const match = /^# skipped (\d+)$/.exec(line);
    return match ? [Number(match[1])] : [];
  });
  const skipped = lines.flatMap((line, index) => {
    const match = /^( *)ok \d+ - (.{1,240}?) # SKIP(?: (.{1,240}))?$/.exec(line);
    if (!match?.[2]) return [];
    const detail = `${match[1]}  `;
    const suite = lines[index + 3] === `${detail}type: 'suite'`;
    if (lines[index + 1] !== `${detail}---` || !lines[index + 2]?.startsWith(`${detail}duration_ms: `)
      || (!suite && lines[index + 3] !== `${detail}type: 'test'`) || lines[index + 4] !== `${detail}...`) return [];
    return [{ name: scrubAuditText(match[2]), reason: scrubAuditText(match[3] ?? "声明跳过，未提供原因"),
      ...(suite ? { suite: true as const } : {}) }];
  });
  const [skippedTotal] = reported;
  return { skipped: skipped.slice(0, 32),
    ...(reported.length === 1 && Number.isSafeInteger(skippedTotal) ? { skippedTotal } : {}) };
}
