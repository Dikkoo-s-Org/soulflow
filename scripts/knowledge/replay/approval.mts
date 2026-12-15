import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localEncoder, encoderId } from "../embedding.mts";
import { baseline, distractor, groups, samples, type Group } from "../fixtures/approval.mts";
import { withLab } from "./lab.mts";

type Entry = { id: string; version: number; status: string; title: string; body: string; source: string };

async function client(origin: string) {
  const endpoint = `${origin}/api/knowledge`;
  const { repo } = await (await fetch(endpoint)).json();
  async function post(command: object, expected = 200) {
    const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ repo, ...command }) });
    assert.equal(response.status, expected);
    return (await response.json()).entry as Entry;
  }
  async function approved() {
    const result = await fetch(`${endpoint}/approved`);
    assert.equal(result.status, 200);
    const rows = await result.json();
    assert.equal(rows.repo, repo);
    return rows.items as Entry[];
  }
  return { approved, post };
}

export async function replay(folder: string) {
  const encoder = await localEncoder(folder);
  try {
    return await withLab(async (sql, origin, other) => {
      const [versions] = await sql`SELECT current_setting('server_version') AS postgres,
        (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS pgvector`;
      assert.match(String(versions?.postgres), /^18\./);
      assert.ok(versions?.pgvector);
      const app = await client(origin);
      const foreign = await client(other);
      const records = [];
      for (const sample of samples) {
        const query = await encoder.encode(sample.question, true);
        const content = (body: string) => ({ title: sample.key, category: "公开回放", body });
        function create(item: typeof distractor, target = app) {
          return target.post({ id: randomUUID(), version: 0, action: "create", reason: `${baseline} · ${item.path}`,
            content: content(item.lesson) });
        }
        function decide(row: Entry, action: "approve" | "withdraw", target = app) {
          return target.post({ id: row.id, version: row.version, action });
        }
        // 跨仓和被修订的原版都使用问题原文。若错误放行，向量排序将受到强干扰。
        const identical = { lesson: sample.question, path: sample.path };
        await decide(await create(identical, foreign), "approve", foreign);
        assert.equal((await foreign.approved()).length, records.length + 1);
        const target = await create(identical);
        const noise = await create(distractor);
        async function rank(expected: Entry[]) {
          const rows = await app.approved();
          assert.deepEqual(rows.map(row => [row.id, row.version]).sort(), expected.map(row => [row.id, row.version]).sort());
          const hits = [];
          for (const row of rows) {
            assert.equal(row.status, "approved");
            const fixture = row.id === target.id ? sample : distractor;
            assert.equal(row.body, fixture.lesson);
            assert.equal(row.source, `${baseline} · ${fixture.path}`);
            const embedding = await encoder.encode(row.body, false);
            const [result] = await sql`SELECT 1 - (${query}::vector <=> ${embedding}::vector) AS score`;
            const score = Number(result?.score);
            assert.ok(Number.isFinite(score));
            hits.push({ path: fixture.path, version: row.version, score });
          }
          return hits.sort((a, b) => b.score - a.score);
        }
        const pending = await rank([]);
        const first = await decide(target, "approve");
        assert.deepEqual((await app.approved()).map(row => [row.id, row.version]), [[target.id, 2]]);
        const revised = await app.post({ id: target.id, version: first.version, action: "revise",
          reason: "改用换词表述", content: content(sample.lesson) });
        assert.equal(revised.status, "pending");
        await app.post({ action: "approve", id: target.id, version: target.version }, 409);
        await rank([]);
        const decoy = await decide(noise, "approve");
        const unrelated = await rank([decoy]);
        const renewed = await decide(revised, "approve");
        assert.equal(renewed.version, 4);
        const approved = await rank([renewed, decoy]);
        await decide(decoy, "withdraw");
        await decide(renewed, "withdraw");
        const withdrawn = await rank([]);
        const results: Record<Group, typeof approved> = { pending, approved, distractor: unrelated, withdrawn };
        records.push({ key: sample.key, results });
      }
      return { baseline, versions, encoderId, groups, records };
    });
  } finally { await encoder.close(); }
}
