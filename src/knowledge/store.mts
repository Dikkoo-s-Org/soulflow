import postgres from "postgres";
import { rankResearchPaths } from "./retrieval.mts";
import { isCurrent, nextEntry, projectDraft, type Draft, type Entry, type Snapshot, type Command,
  type ResearchPath, type ResearchPermission } from "./entries.mts";

function missingPermissionTable(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "42P01";
}

export function validateKnowledge(database: string, repository: string) {
  const uri = URL.parse(database);
  if (!uri || !["postgres:", "postgresql:"].includes(uri.protocol) || uri.hostname !== "127.0.0.1"
    || !uri.port || !uri.username || !uri.password || uri.pathname !== "/souflow_knowledge" || uri.search || uri.hash
    || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error("请核对本机项目经验库和仓库配置。");
}

export function openKnowledge(database: string, repository: string, candidates: () => readonly Draft[],
  verifyReference?: (reference: ResearchPath) => Promise<string | undefined>) {
  validateKnowledge(database, repository);
  const repo = repository.toLowerCase();
  const db = postgres(database, { max: 3, connect_timeout: 4, idle_timeout: 20,
    connection: { statement_timeout: 5000, lock_timeout: 2500 } });
  function sources() {
    return new Map(candidates().filter(row => row.repo.toLowerCase() === repo).map(row => [row.packetId, row]));
  }

  // 版本主键就是比较并写入的边界。同版本的竞争者仅一个会得到新记录。
  async function append(row: Snapshot, version: number, sql: typeof db | postgres.TransactionSql = db) {
    const result = await sql<Entry[]>`INSERT INTO public.souflow_experience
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
    const { action, id, version } = command;
    try {
      if (action === "authorize" && !await researchPathAvailable()) return;
      const repositoryId = action === "authorize" ? await verifyReference?.(command.reference) : undefined;
      if (action === "authorize" && !repositoryId) return;
      return await db.begin(async sql => {
        await lockPermissions(sql);
        const [current] = await sql<Entry[]>`SELECT id, version, title, category, body, source, status, author, reason, at
          FROM public.souflow_experience WHERE repo = ${repo} AND id = ${id} ORDER BY version DESC LIMIT 1`;
        if ((action === "approve" || action === "authorize") && !isCurrent(id, new Set(sources().keys()))) return;
        const next = nextEntry(command, current);
        if (!next) return;
        if (action === "revoke") {
          const [permission] = await sql`SELECT 1 FROM public.souflow_research_path
            WHERE repo = ${repo} AND id = ${id} AND version = ${version}`;
          if (!permission) return;
        }
        const entry = await append(next, version + 1, sql);
        if (entry && action === "authorize" && repositoryId) {
          const { revision, path } = command.reference;
          await sql`INSERT INTO public.souflow_research_path (repo, id, version, revision, path, repository_id)
            VALUES (${repo}, ${id}, ${entry.version}, ${revision}, ${path}, ${repositoryId})`;
        }
        return entry;
      });
    } catch (error) {
      if ((action === "authorize" || action === "revoke") && missingPermissionTable(error)) return;
      throw error;
    }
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

  // 锁内只做最终读取、本机仓库核对与同步发送。远端核验和向量计算不阻塞用户撤销。
  async function lockPermissions(sql: postgres.TransactionSql) {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${repo}, 0))`;
  }

  async function researchPathAvailable(sql: typeof db | postgres.TransactionSql = db) {
    const [row] = await sql<{ available: boolean }[]>`SELECT COALESCE(
      has_table_privilege(to_regclass('public.souflow_research_path'), 'SELECT') AND
      has_table_privilege(to_regclass('public.souflow_research_path'), 'INSERT'), false) AS available`;
    return row?.available === true;
  }

  async function researchPermissions(id: string) {
    try {
      return await db<ResearchPermission[]>`SELECT id, version, revision, path, repository_id AS "repositoryId"
        FROM public.souflow_research_path WHERE repo = ${repo} AND id = ${id} ORDER BY version DESC`;
    } catch (error) {
      if (missingPermissionTable(error) || !await researchPathAvailable()) return [];
      throw error;
    }
  }

  async function researchPaths<T>(revision: string, read: (rows: (ResearchPermission & { body: string })[]) => T,
    sql: typeof db | postgres.TransactionSql = db) {
    try {
      if (!await researchPathAvailable(sql)) return read([]);
      const rows = await sql<(ResearchPermission & { body: string })[]>`SELECT latest.id, latest.version, latest.body,
        permission.revision, permission.path, permission.repository_id AS "repositoryId"
        FROM (SELECT DISTINCT ON (id) id, version, body, status FROM public.souflow_experience
          WHERE repo = ${repo} ORDER BY id, version DESC) latest
        JOIN public.souflow_research_path permission ON permission.repo = ${repo}
          AND permission.id = latest.id AND permission.version = latest.version
        WHERE latest.status = 'approved' AND permission.revision = ${revision} ORDER BY latest.id`;
      const valid = new Set(sources().keys());
      return read(rows.filter(row => isCurrent(row.id, valid)));
    } catch (error) {
      if (missingPermissionTable(error)) return read([]);
      throw error;
    }
  }

  async function sendCurrent(revision: string, send: (current: () => ResearchPermission[]) => Promise<void>) {
    await db.begin(async sql => {
      await lockPermissions(sql);
      await researchPaths(revision, rows => send(() => {
        // 等待本地 Git 返回时，来源回执也可能发生变化。
        const valid = new Set(sources().keys());
        return rows.filter(row => isCurrent(row.id, valid)).map(({ body: _body, ...permission }) => permission);
      }), sql);
    });
  }

  async function currentResearchPaths(revision: string) {
    return researchPaths(revision, rows => rows.map(({ body: _body, ...permission }) => permission));
  }

  async function recommendResearchPaths(revision: string, question: string, signal: AbortSignal) {
    return rankResearchPaths(question, signal, () => researchPaths(revision, rows => rows), async (query, embedding) => {
      const [result] = await db<{ similarity: number }[]>`SELECT 1 - (${query}::vector <=> ${embedding}::vector) AS similarity`;
      return result?.similarity;
    });
  }

  return { repo, refresh, change, history, list, researchPathAvailable, researchPermissions, currentResearchPaths,
    recommendResearchPaths, sendCurrent, close: () => db.end() };
}

export type Knowledge = ReturnType<typeof openKnowledge>;
