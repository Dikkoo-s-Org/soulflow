import { qualitySourceGitTimeoutMs } from "../../config/runtime.mts";

export const deliveryPath = /^(src|tests)\/(?:[a-z\d_-]+\/)*[a-z\d_.-]+\.(?:mjs|mts|ts|js|css|html)$/i;

type TicketFilesResult =
  | { kind: "invalid-revision" }
  | { kind: "unreadable" }
  | { kind: "ok"; sizes: ReadonlyMap<string, number> };

export async function readTicketFiles(
  repository: string,
  revision: string,
  paths: readonly string[],
): Promise<TicketFilesResult> {
  const [{ execFile }, { promisify }] = await Promise.all([
    import("node:child_process"),
    import("node:util"),
  ]);
  const execGit = promisify(execFile);
  const git = (args: string[]) => execGit("git", ["-C", repository, "--literal-pathspecs", ...args], {
    timeout: qualitySourceGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
  const type = await git(["cat-file", "-t", revision]).catch(() => undefined);
  if (type?.stdout.trim() !== "commit") return { kind: "invalid-revision" };

  const tree = await git(["ls-tree", "--full-tree", "-z", "-l", revision, "--", ...paths]).catch(() => undefined);
  if (!tree) return { kind: "unreadable" };

  const sizes = new Map<string, number>();
  for (const entry of tree.stdout.split("\0")) {
    const match = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t([^\0]+)$/.exec(entry);
    if (match?.[1] && match[2]) sizes.set(match[2], Number(match[1]));
  }
  return { kind: "ok", sizes };
}
