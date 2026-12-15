import postgres from "postgres";
import { isCurrent, nextEntry, projectDraft, type Draft, type Entry, type Snapshot, type Command } from "./entries.mts";

export function validateKnowledge(database: string, repository: string) {
  const uri = URL.parse(database);
  if (!uri || !["postgres:", "postgresql:"].includes(uri.protocol) || uri.hostname !== "127.0.0.1"
    || !uri.port || !uri.username || !uri.password || uri.pathname !== "/souflow_knowledge" || uri.search || uri.hash
    || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error("请核对本机项目经验库和仓库配置。");
}

export function openKnowledge(database: string, repository: string, candidates: () => readonly Draft[]) {
  validateKnowledge(database, repository);
  const repo = repository.toLowerCase();
  const db = postgres(database, { max: 3, connect_timeout: 4, idle_timeout: 20,
    connection: { statement_timeout: 5000, lock_timeout: 2500 } });
  function sources() {
    return new Map(candidates().filter(row => row.repo.toLowerCase() === repo).map(row => [row.packetId, row]));
  }

  // 版本主键就是比较并写入的边界。同版本的竞争者仅一个会得到新记录。
  async function append(row: Snapshot, version: number) {
    const result = await db<Entry[]>`INSERT INTO public.souflow_experience
      (repo, id, version, title, category, body, source, status, author, reason)
      VALUES (${repo}, ${row.id}, ${version}, ${row.title}, ${row.category}, ${row.body}, ${row.source},
        ${row.status}, ${row.author}, ${row.reason})
      ON CONFLICT (repo, id, version) DO NOTHING
      RETURNING id, version, title, category, body, source, status, author, reason, at`;
    return result[0];
  }

  async function history(id: string) {
    return db<Entry[]>`SELECT id, version, title, category, body, source, status, author, reason, at
      FROM public.souflow_experience WHERE repo = ${repo} AND id = ${id} ORDER BY version DESC`;
  }

  async function change(command: Command) {
    const [current] = await db<Entry[]>`SELECT id, version, title, category, body, source, status, author, reason, at
      FROM public.souflow_experience WHERE repo = ${repo} AND id = ${command.id} ORDER BY version DESC LIMIT 1`;
    if (command.action === "approve" && !isCurrent(command.id, new Set(sources().keys()))) return;
    const next = nextEntry(command, current);
    if (next) return append(next, command.version + 1);
  }

  async function refresh() {
    for (const draft of sources().values()) await append(projectDraft(draft), 1);
  }

  async function list(approvedOnly: boolean) {
    // 先取各条目的最新版本，再过滤状态，防止撤回后重新命中旧的批准记录。
    const rows = await db<Entry[]>`SELECT * FROM (
      SELECT DISTINCT ON (id) id, version, title, category, body, source, status, author, reason, at
      FROM public.souflow_experience WHERE repo = ${repo} ORDER BY id, version DESC
    ) latest WHERE (${!approvedOnly} OR status = 'approved') ORDER BY at DESC, id`;
    const valid = new Set(sources().keys());
    return rows.flatMap(row => {
      const available = isCurrent(row.id, valid);
      return approvedOnly && !available ? [] : [{ ...row, available }];
    });
  }

  return { repo, refresh, change, history, list, close: () => db.end() };
}

export type Knowledge = ReturnType<typeof openKnowledge>;
