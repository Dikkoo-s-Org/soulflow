import { execFileSync } from "node:child_process";
import { basename, dirname, extname, join } from "node:path/posix";

const base = process.argv[2];
if (!base) {
  console.error("用法：node scripts/check-module-layout.mjs <基准提交>");
  process.exit(2);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

const sourceRoots = ["src", "scripts", "tests"];
const codeFile = /\.(?:[cm]?[jt]sx?|css|html|py|sh)$/i;
const minimumGroupSize = 3;
const baseCommit = git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
const changedFiles = new Set(git("diff", "--find-renames", "--diff-filter=AR", "--name-only", "-z",
  baseCommit, "HEAD", "--", ...sourceRoots).split("\0").filter(file => codeFile.test(file)));
if (changedFiles.size === 0) process.exit(0);

const directories = new Set(git("ls-tree", "-d", "-r", "--name-only", "-z", "HEAD", "--", ...sourceRoots).split("\0"));
const trackedFiles = git("ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...sourceRoots)
  .split("\0").filter(file => codeFile.test(file));
const filesByDirectory = new Map();

function notice(message) {
  if (process.env.GITHUB_ACTIONS === "true") {
    console.log(`::notice title=模块目录归属::${message.replaceAll("%", "%25")}`);
  } else {
    console.log(message);
  }
}

function* possibleDirectories(file) {
  const parent = dirname(file);
  const stem = basename(file, extname(file));
  for (let end = stem.lastIndexOf("-"); end > 0; end = stem.lastIndexOf("-", end - 1)) {
    yield join(parent, stem.slice(0, end));
  }
}

for (const file of trackedFiles) {
  const candidates = [...possibleDirectories(file)];
  const existing = candidates.find(directory => directories.has(directory));
  if (existing) {
    if (changedFiles.has(file)) {
      notice(`请核对 ${JSON.stringify(file)} 的职责是否属于同级目录 ${JSON.stringify(`${existing}/`)}。`);
    }
    continue;
  }
  for (const directory of candidates) {
    const files = filesByDirectory.get(directory) ?? [];
    files.push(file);
    filesByDirectory.set(directory, files);
  }
}

// 优先提示更具体的前缀，同一个文件只列入一组。
const groups = [...filesByDirectory].sort(([left], [right]) => right.length - left.length);
const reportedFiles = new Set();
for (const [directory, files] of groups) {
  const remaining = files.filter(file => !reportedFiles.has(file));
  const names = new Set(remaining.map(file => basename(file, extname(file))));
  if (names.size < minimumGroupSize || !remaining.some(file => changedFiles.has(file))) continue;

  const paths = remaining.map(file => JSON.stringify(file)).join("、");
  notice(`发现同级文件共用前缀。请核对 ${paths} 是否应归入新目录 ${JSON.stringify(`${directory}/`)}，并省去文件名中重复的前缀。`);
  for (const file of remaining) reportedFiles.add(file);
}
