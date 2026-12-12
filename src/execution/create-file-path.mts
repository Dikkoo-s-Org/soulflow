import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateCreateFiles } from "../delivery/plan.mts";

export const newFileMode = 0o644;

async function pathInfo(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function missingTarget(workspace: string, path: string, createParents: boolean) {
  validateCreateFiles({ createFiles: [path], files: [], sourcePaths: [], isAllowed: () => true, maxFiles: 1 });
  let parent = await realpath(workspace);
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    let info = await pathInfo(parent);
    if (!info && createParents) {
      await mkdir(parent);
      info = await lstat(parent);
    }
    if (info && !info.isDirectory()) throw Error("新建路径的父级不是普通目录。");
  }
  const target = join(parent, basename(path));
  if (await pathInfo(target)) throw Error("新建路径已被占用。");
  return target;
}

export async function assertNewFileAvailable(workspace: string, path: string) {
  await missingTarget(workspace, path, false);
}

export async function writeNewFile(workspace: string, path: string, content: string) {
  const target = await missingTarget(workspace, path, true);
  // 独占创建保留在最后一次检查之后出现的同名文件。
  await writeFile(target, content, { flag: "wx", mode: newFileMode });
}
