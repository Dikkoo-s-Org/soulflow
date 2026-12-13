import { readFileSync, statSync } from "node:fs";

// jscpd 的文件名相对于扫描根 src，报告里还含源码片段。只投影同一次检查的新位置。
export function reportNewClones(path, files) {
  const incomplete = () => process.stdout.write("SOUFLOW_DIAGNOSTICS_INCOMPLETE\n");
  try {
    if (statSync(path).size > 4 * 1024 * 1024) return incomplete();
    const { duplicates, statistics } = JSON.parse(readFileSync(path, "utf8"));
    const total = statistics?.total;
    if (!Array.isArray(duplicates) || total?.clones !== duplicates.length
      || !duplicates.every(row => typeof row.isNew === "boolean")) return incomplete();
    const fresh = duplicates.filter(row => row.isNew);
    if (!fresh.length || fresh.length !== total.newClones || fresh.length > 16) return incomplete();
    const sources = new Map(files.map(file => [file.path, file.content]));
    function location({ name, start, end }) {
      const file = `src/${name}`;
      const source = sources.get(file);
      if (typeof name !== "string" || !/^(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name) || source === undefined
        || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start
        || end > source.split("\n").length) throw Error("无效重复位置");
      return `${file}:${start}-${end}`;
    }
    const summary = JSON.stringify(fresh.map(row => [location(row.firstFile), location(row.secondFile)]));
    if (Buffer.byteLength(summary) > 16 * 1024) return incomplete();
    process.stdout.write(`SOUFLOW_JSCPD ${summary}\n`);
  } catch { incomplete(); }
}
