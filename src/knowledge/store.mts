import postgres from "postgres";
import { rankResearchPaths, selectExcerpt } from "./retrieval.mts";
import { excerptGrant } from "./config.mts";
import { isCurrent, nextEntry, projectDraft, type Draft, type Entry, type Snapshot, type Command,
  type ResearchPath, type ResearchPermission, type PlanningCommand, type PlanningPermission,
  type PlanningUseScope, type PlanningUseEvent } from "./entries.mts";

type KnowledgeSql = ReturnType<typeof postgres> | postgres.TransactionSql;

export function planningPathQuery(sql: KnowledgeSql, repo: string, withResearchHistory: boolean,
  revision: string | null, id: string | null) {
  // 只有带对应调研记录的连续版本才能沿用原规划许可。
  const continuous = withResearchHistory ? sql`(
    SELECT count(*) FROM public.souflow_experience step
    LEFT JOIN public.souflow_research_path granted ON granted.repo = step.repo AND granted.id = step.id AND granted.version = step.version
    LEFT JOIN public.souflow_research_path previous ON previous.repo = step.repo AND previous.id = step.id AND previous.version = step.version - 1
    WHERE step.repo = anchor.repo AND step.id = anchor.id AND step.version > anchor.version AND step.version <= newest.version
      AND step.status = 'approved' AND step.author = 'owner'
      AND step.title = anchor.title AND step.category = anchor.category AND step.body = anchor.body AND step.source = anchor.source
      AND ((granted.id IS NOT NULL AND step.reason = '本人授权在调研中引用公开源码')
        OR (granted.id IS NULL AND previous.id IS NOT NULL AND step.reason = '本人撤销调研引用许可'))
  ) = newest.version - anchor.version` : sql`false`;
  return sql<(PlanningPermission & { body: string })[]>`WITH latest_permission AS (
    SELECT DISTINCT ON (id) id, entry_version, generation, action, revision, path, repository_id
    FROM public.souflow_planning_path WHERE repo = ${repo} AND (${id}::text IS NULL OR id = ${id})
    ORDER BY id, generation DESC
  )
  SELECT permission.id, permission.entry_version AS version, permission.generation, permission.action,
    permission.revision, permission.path, permission.repository_id AS "repositoryId", anchor.body
  FROM latest_permission permission
  JOIN public.souflow_experience anchor ON anchor.repo = ${repo} AND anchor.id = permission.id AND anchor.version = permission.entry_version
  JOIN LATERAL (
    SELECT version, status FROM public.souflow_experience WHERE repo = anchor.repo AND id = anchor.id
    ORDER BY version DESC LIMIT 1
  ) newest ON true
  WHERE permission.action = 'authorize' AND anchor.status = 'approved' AND newest.status = 'approved'
    AND (${revision}::text IS NULL OR permission.revision = ${revision})
    AND (newest.version = anchor.version OR (${continuous})) ORDER BY permission.id`;
}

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
  verifyReference?: (reference: ResearchPath) => Promise<string | undefined>,
  canReview: () => Promise<boolean> = async () => false) {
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
    if ("generation" in command) return changePlanning(command);
    const { action, id, version } = command;
    try {
      if (action === "authorize" && !await researchPathAvailable()) return;
      const repositoryId = action === "authorize" ? await verifyReference?.(command.reference) : undefined;
      if (action === "authorize" && !repositoryId) return;
      return await db.begin(async sql => {
        await lockPermissions(sql);
        const [current] = await sql<Entry[]>`SELECT id, version, title, category, body, source, status, author, reason, at
          FROM public.souflow_experience WHERE repo = ${repo} AND id = ${id} ORDER BY version DESC LIMIT 1`;
        // 等待锁期间可能已经撤销委托或切换仓库。即使是退回，代审也不能处置失效来源。
        if (action === "agent-review" && !await canReview()) return;
        if ((action === "approve" || action === "authorize" || action === "agent-review")
          && !isCurrent(id, new Set(sources().keys()))) return;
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

  async function sendExcerpt(workspace: string, question: string, signal: AbortSignal, send: (text: string) => void) {
    if (signal.aborted || !await excerptGrant(workspace, repo)) return;
    const selected = selectExcerpt(question, await list(true));
    if (!selected || signal.aborted) return;
    await db.begin(async sql => {
      await lockPermissions(sql);
      const [current] = await sql<Pick<Entry, "version" | "status">[]>`SELECT version, status FROM public.souflow_experience
        WHERE repo = ${repo} AND id = ${selected.id} ORDER BY version DESC LIMIT 1`;
      if (current?.version !== selected.version || current.status !== "approved" || !await excerptGrant(workspace, repo)) return;
      if (!signal.aborted && isCurrent(selected.id, new Set(sources().keys()))) send(selected.text);
    });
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

  async function similarity(query: string, embedding: string) {
    const [result] = await db<{ similarity: number }[]>`SELECT 1 - (${query}::vector <=> ${embedding}::vector) AS similarity`;
    return result?.similarity;
  }

  async function recommendResearchPaths(revision: string, question: string, signal: AbortSignal) {
    return rankResearchPaths(question, signal, () => researchPaths(revision, rows => rows), similarity);
  }

  async function planningAvailable(sql: KnowledgeSql = db) {
    const [row] = await sql<{ available: boolean }[]>`SELECT COALESCE(bool_and(COALESCE(
      has_table_privilege(to_regclass(name), 'SELECT') AND has_table_privilege(to_regclass(name), 'INSERT'), false)), false) AS available
      FROM (VALUES ('public.souflow_planning_path'), ('public.souflow_planning_use')) tables(name)`;
    return row?.available === true;
  }

  async function planningHistory(id: string, sql: KnowledgeSql = db) {
    return sql<PlanningPermission[]>`SELECT id, entry_version AS version, generation, action, revision, path,
      repository_id AS "repositoryId" FROM public.souflow_planning_path WHERE repo = ${repo} AND id = ${id}
      ORDER BY generation DESC`;
  }

  async function changePlanning(command: PlanningCommand) {
    const { action, id, version, generation } = command;
    try {
      if (!await planningAvailable()) return;
      const repositoryId = action === "authorize-planning" ? await verifyReference?.(command.reference) : undefined;
      if (action === "authorize-planning" && !repositoryId) return;
      return await db.begin(async sql => {
        await lockPermissions(sql);
        if (!await planningAvailable(sql)) return;
        const [current] = await sql<Entry[]>`SELECT id, version, title, category, body, source, status, author, reason, at
          FROM public.souflow_experience WHERE repo = ${repo} AND id = ${id} ORDER BY version DESC LIMIT 1`;
        if (!current || current.version !== version) return;
        const [latest] = await sql<PlanningPermission[]>`SELECT id, entry_version AS version, generation, action, revision, path,
          repository_id AS "repositoryId" FROM public.souflow_planning_path WHERE repo = ${repo} AND id = ${id}
          ORDER BY generation DESC LIMIT 1`;
        if ((latest?.generation ?? 0) !== generation) return;
        if (action === "authorize-planning" && (current.status !== "approved" || !isCurrent(id, new Set(sources().keys())))) return;
        if (action === "revoke-planning" && latest?.action !== "authorize") return;
        const reference = action === "authorize-planning" ? command.reference : latest;
        const identity = repositoryId ?? latest?.repositoryId;
        if (!reference || !identity) return;
        const result = await sql`INSERT INTO public.souflow_planning_path
          (repo, id, generation, entry_version, action, revision, path, repository_id)
          VALUES (${repo}, ${id}, ${generation + 1}, ${version}, ${action === "authorize-planning" ? "authorize" : "revoke"},
            ${reference.revision}, ${reference.path}, ${identity})
          ON CONFLICT (repo, id, generation) DO NOTHING RETURNING generation`;
        return result.length ? current : undefined;
      });
    } catch (error) {
      if (missingPermissionTable(error)) return;
      throw error;
    }
  }

  async function planningPaths(revision: string | null, id: string | null, sql: KnowledgeSql = db) {
    const rows = await planningPathQuery(sql, repo, await researchPathAvailable(sql), revision, id);
    const valid = new Set(sources().keys());
    return rows.filter(row => isCurrent(row.id, valid));
  }

  async function planningPermissions(id: string) {
    try {
      if (!await planningAvailable()) return { history: [], active: undefined };
      const history = await planningHistory(id);
      const [row] = await planningPaths(null, id);
      if (!row) return { history, active: undefined };
      const { body: _body, ...active } = row;
      return { history, active };
    } catch (error) {
      if (missingPermissionTable(error)) return { history: [], active: undefined };
      throw error;
    }
  }

  async function recordPlanningUsage(scope: PlanningUseScope, events: readonly PlanningUseEvent[], sql: KnowledgeSql = db) {
    if (!events.length) return;
    await sql`INSERT INTO public.souflow_planning_use
      (repo, flow_id, attempt_id, phase, artifact_id, artifact_version, state, reason, revision, path, plan_line, source_line, at)
      SELECT ${repo}, ${scope.flowId}, ${scope.attemptId}, ${scope.phase}, ${scope.artifactId}, ${scope.artifactVersion},
        event.state, event.reason, event.revision, event.path, event."planLine", event."sourceLine", COALESCE(event.at, clock_timestamp())
      FROM jsonb_to_recordset(${sql.json(events.map(event => ({ ...event })))}::jsonb) AS event(state text, reason text, revision text, path text,
        "planLine" integer, "sourceLine" integer, at timestamptz)`;
  }

  async function planningUsage(flowId: string | null) {
    try {
      if (!await planningAvailable()) return [];
      return await db<(PlanningUseScope & PlanningUseEvent)[]>`SELECT flow_id AS "flowId", attempt_id AS "attemptId", phase,
        artifact_id AS "artifactId", artifact_version AS "artifactVersion", state, reason, revision, path,
        plan_line AS "planLine", source_line AS "sourceLine", at FROM public.souflow_planning_use
        WHERE repo = ${repo} AND (${flowId}::text IS NULL OR flow_id = ${flowId}) ORDER BY event_id DESC LIMIT 200`;
    } catch (error) {
      if (missingPermissionTable(error)) return [];
      throw error;
    }
  }

  async function sendPlanning(revision: string, scope: PlanningUseScope,
    send: (current: () => PlanningPermission[]) => Promise<PlanningUseEvent[]>) {
    await db.begin(async sql => {
      await lockPermissions(sql);
      if (!await planningAvailable(sql)) throw Error("规划引用记录不可用。");
      const rows = await planningPaths(revision, null, sql);
      const events = await send(() => {
        const valid = new Set(sources().keys());
        return rows.filter(row => isCurrent(row.id, valid)).map(({ body: _body, ...permission }) => permission);
      });
      await recordPlanningUsage(scope, events, sql);
    });
  }

  function recommendPlanningPaths(revision: string, question: string, signal: AbortSignal,
    note: Parameters<typeof rankResearchPaths>[4]) {
    return rankResearchPaths<PlanningPermission>(question, signal, () => planningPaths(revision, null), similarity, note);
  }

  return { repo, refresh, change, history, list, canReview, researchPathAvailable, researchPermissions, currentResearchPaths,
    recommendResearchPaths, sendCurrent, sendExcerpt, planningAvailable, planningPermissions, planningUsage, recordPlanningUsage,
    recommendPlanningPaths, sendPlanning, close: () => db.end() };
}

export type Knowledge = ReturnType<typeof openKnowledge>;
