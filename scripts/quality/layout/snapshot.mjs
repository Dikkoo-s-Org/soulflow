import { execFileSync } from "node:child_process";

export const roots = ["src", "scripts", "tests"];
export const codeFile = /\.(?:[cm]?[jt]sx?|css|html|py|sh)$/i;
export const scriptFile = /\.[cm]?[jt]sx?$/i;
const maximumFileBytes = 1024 * 1024;
const maximumBatchBytes = 4 * maximumFileBytes;

export function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function commit(revision) {
  return git("rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`).trim();
}

export function snapshot(revision) {
  const entries = git("ls-tree", "-r", "-l", "-z", revision).split("\0").filter(Boolean).map(entry => {
    const tab = entry.indexOf("\t");
    const [mode, type, oid, size] = entry.slice(0, tab).split(/\s+/);
    return { mode, type, oid, size: Number(size), file: entry.slice(tab + 1) };
  });
  const scoped = entries.filter(entry => roots.some(root => entry.file.startsWith(`${root}/`)));
  const blobs = scoped.filter(entry => entry.type === "blob" && entry.mode !== "120000");
  const files = new Map();
  const excluded = { outsideRoots: entries.length - scoped.length, binaryOrLarge: blobs.filter(entry => entry.size > maximumFileBytes).length, linksOrSubmodules: scoped.length - blobs.length };
  const coverage = { source: 0, tests: 0, scripts: 0, assets: 0 };
  const readable = blobs.filter(entry => entry.size <= maximumFileBytes);
  for (let index = 0; index < readable.length;) {
    const batch = [];
    let total = 0;
    while (index < readable.length && batch.length < 128) {
      const entry = readable[index];
      if (batch.length && total + entry.size > maximumBatchBytes) break;
      batch.push(entry);
      total += entry.size;
      index++;
    }
    // 先按树中尺寸过滤，再限制每批字节与对象数；大资产不会在排除前耗尽缓冲。
    // 通过对象编号读取，带空格或换行的路径也不会变成 Git 命令参数。
    const output = execFileSync("git", ["cat-file", "--batch"], {
      input: batch.map(entry => entry.oid).join("\n") + "\n", maxBuffer: maximumBatchBytes * 2,
    });
    let cursor = 0;
    for (const entry of batch) {
      const end = output.indexOf(10, cursor);
      const size = Number(output.subarray(cursor, end).toString().split(" ")[2]);
      const bytes = output.subarray(end + 1, end + 1 + size);
      cursor = end + 1 + size + 1;
      if (bytes.includes(0)) { excluded.binaryOrLarge++; continue; }
      const category = !codeFile.test(entry.file) ? "assets" : entry.file.startsWith("src/") ? "source" : entry.file.startsWith("tests/") ? "tests" : "scripts";
      coverage[category]++;
      files.set(entry.file, bytes.toString("utf8"));
    }
  }
  return { files, coverage, excluded };
}
