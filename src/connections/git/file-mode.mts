const regular = 0o100644;
const executable = 0o100755;

export type GitFileMode = typeof regular | typeof executable;

export function gitFileMode(mode: number, executeBits: "owner" | "any" = "owner"): GitFileMode {
  const mask = executeBits === "owner" ? 0o100 : 0o111;
  return (mode & mask) ? executable : regular;
}

export function isGitFileMode(mode: unknown): mode is GitFileMode {
  return mode === regular || mode === executable;
}
