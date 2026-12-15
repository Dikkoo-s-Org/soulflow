import postgres from "postgres";
import { localEncoder, encoderId } from "./embedding.mts";
import { cases, lessons, revision } from "./fixtures/cases.mts";

// 这个阈值只用于固定回放，不能当作生产检索的可信度标尺。
const minimum = 0.58;

export async function runTrial(connection: string, folder: string) {
  const endpoint = URL.parse(connection);
  if (endpoint?.protocol !== "postgres:" || endpoint.hostname !== "127.0.0.1"
    || !endpoint.port || endpoint.pathname !== "/souflow_trial" || endpoint.search || endpoint.hash) {
    throw Error("只允许隔离的本机试验数据库");
  }
  const encoder = await localEncoder(folder);
  const sql = postgres(connection, { max: 1, prepare: false });
  try {
    const samples = await Promise.all(lessons.map(async lesson => ({ ...lesson, vector: await encoder.encode(lesson.text, false) })));
    const queries = await Promise.all(cases.map(text => encoder.encode(text, true)));
    return await sql.begin(async tx => {
      const [versions] = await tx`SELECT current_setting('server_version') AS postgres,
        (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS pgvector`;
      // 临时表只对本事务可见，重复运行无需清库，也不读取任何业务表。
      await tx`CREATE TEMP TABLE replay_lessons (
        space text NOT NULL, source text NOT NULL, revision text NOT NULL, active boolean NOT NULL,
        path text NOT NULL, embedding vector(512) NOT NULL, PRIMARY KEY (space, source, revision)
      ) ON COMMIT DROP`;
      async function remember(space: string, item: typeof samples[number], version: string, active: boolean) {
        const result = await tx`INSERT INTO pg_temp.replay_lessons (space, source, revision, active, path, embedding)
          VALUES (${space}, ${item.source}, ${version}, ${active}, ${item.file}, ${item.vector}::vector)
          ON CONFLICT DO NOTHING RETURNING source`;
        return result.length;
      }
      const space = "project";
      const first = samples[0];
      const probe = queries[0];
      if (!first || !probe) throw Error("缺少对照样本");
      const decoy = { ...first, vector: probe, file: "不可见" };
      // 三个反例与问题完全相同，若检索遗漏任一限定，最近邻会被干扰项占据。
      await remember("other", decoy, revision, true);
      await remember(space, decoy, "old", true);
      await remember(space, { ...decoy, source: "withdrawn" }, revision, false);
      function nearest(vector: string) {
        return tx`SELECT source, path, 1 - (embedding <=> ${vector}::vector) AS score
          FROM pg_temp.replay_lessons WHERE space = ${space} AND active AND revision = ${revision}
          ORDER BY embedding <=> ${vector}::vector, source LIMIT 1`;
      }
      async function lookup() {
        const results = [];
        for (const vector of queries) {
          const [match] = await nearest(vector);
          if (!match) throw Error("缺少可检索的样本");
          const score = Number(match.score);
          results.push({ score, path: score >= minimum ? String(match.path) : null,
            source: score >= minimum ? String(match.source) : null });
        }
        return results;
      }
      // 初始库也有经验。固定问题和检索参数，只增加与目标故障有关的三条记录。
      for (const sample of samples.slice(3)) await remember(space, sample, revision, true);
      const before = await lookup();
      for (const sample of samples.slice(0, 3)) await remember(space, sample, revision, true);
      const duplicate = await remember(space, decoy, revision, true);
      const hits = await lookup();
      const plan = await tx`EXPLAIN (COSTS OFF) ${nearest(probe)}`;
      // 只保留算子；EXPLAIN 的排序表达式包含整条向量。
      const operators = plan.map(row => String(row["QUERY PLAN"]).trim()).filter(line => !line.includes(":"));
      return { versions, encoderId, revision, minimum, duplicate, before, hits, operators };
    });
  } finally {
    await sql.end();
    await encoder.close();
  }
}
