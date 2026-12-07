export function gitFileMode(mode: number): 0o100644 | 0o100755 {
  return mode & 0o100 ? 0o100755 : 0o100644;
}
