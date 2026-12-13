import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { start } from "../../fixtures/workbench/demo.mts";
import { request } from "node:http";
import { draftRoute, draftTicket, draftWorkbench, queryDraft } from "./fixtures.mts";

test("AC-2/4/5/6 草稿保留原文和乱序共享依赖，按成员和提交隔离，重启后仍按原批次去重", async t => {
  const fixture = await draftWorkbench(t);
  const { revision, otherRevision, owner, second, database, count, open } = fixture;
  let server = await open();
  const save = (input: object, actor = owner) => server.post(draftRoute, input, server.url, actor);
  const tickets = [draftTicket("B", ["A", "C"]), draftTicket("D", ["A"]), draftTicket("C"), draftTicket("A")];
  const batch = { revision, tickets };
  const equivalent = {
    tickets: tickets.map(({ id, files, criteria, dependsOn }) => ({ dependsOn, criteria, files, id })), revision,
  };
  const saves = await Promise.all([save(batch), save(equivalent)]);
  assert.deepEqual(saves.map(response => response.status), [200, 200]);
  const first = await saves[0]?.json();
  assert.deepEqual(await saves[1]?.json(), first);
  const formatted = await fetch(new URL(draftRoute, server.url), {
    method: "POST", headers: new Headers([["authorization", owner], ["origin", server.url], ["content-type", "application/json"]]),
    body: JSON.stringify(equivalent, null, 2),
  });
  assert.equal(formatted.status, 200);
  assert.deepEqual(await formatted.json(), first);
  assert.equal(first.owner, "implementer");
  assert.equal(first.revision, revision);
  assert.equal(count(), 1);

  async function verifyOwner() {
    for (const [index, expected] of tickets.entries()) {
      const response = await queryDraft(server, revision, expected.id, owner);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.batchId, first.batchId);
      assert.equal(result.ticket.status, "pending-review");
      assert.deepEqual(result.ticket.files, expected.files);
      assert.deepEqual(result.ticket.dependsOn, expected.dependsOn);
      assert.deepEqual(result.ticket.criteria, [{ id: String(index + 1), text: expected.criteria[0] }]);
    }
  }
  await verifyOwner();
  assert.equal((await queryDraft(server, otherRevision, "B", owner)).status, 404);
  assert.equal((await queryDraft(server, revision, "B", second)).status, 404);
  const secondTicket = { ...draftTicket("B"), criteria: ["另一成员的验收条件"] };
  assert.equal((await save({ revision, tickets: [secondTicket] }, second)).status, 200);
  const readSecond = await queryDraft(server, revision, "B", second);
  assert.equal(readSecond.status, 200);
  assert.equal((await readSecond.json()).ticket.criteria[0].text, secondTicket.criteria[0]);

  assert.equal((await save({ revision, tickets: [draftTicket("B"), draftTicket("E")] })).status, 409);
  assert.equal((await save({ revision, tickets: [...tickets].reverse() })).status, 409);
  assert.equal((await queryDraft(server, revision, "E", owner)).status, 404);
  const competing = await Promise.all([
    save({ revision, tickets: [draftTicket("R"), draftTicket("R1")] }),
    save({ revision, tickets: [draftTicket("R"), draftTicket("R2")] }),
  ]);
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409]);
  const winner = competing[0]?.status === 200 ? "R1" : "R2";
  const loser = winner === "R1" ? "R2" : "R1";
  assert.equal((await queryDraft(server, revision, winner, owner)).status, 200);
  assert.equal((await queryDraft(server, revision, loser, owner)).status, 404);

  const retry = { revision, tickets: [draftTicket("RETRY")] };
  const lock = new DatabaseSync(database);
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.equal((await save(retry)).status, 503);
    assert.equal(count(), 3);
    assert.equal((await queryDraft(server, revision, "RETRY", owner)).status, 404);
  } finally {
    lock.close();
  }
  assert.equal((await save(retry)).status, 200);
  assert.equal(count(), 4);
  await server.close();
  server = await open();
  await verifyOwner();
  assert.equal((await queryDraft(server, otherRevision, "B", owner)).status, 404);
  assert.deepEqual(await (await save(equivalent)).json(), first);
  assert.equal((await save({ revision, tickets: [draftTicket("B"), draftTicket("E")] })).status, 409);
  assert.equal((await queryDraft(server, revision, "E", owner)).status, 404);
  assert.equal((await queryDraft(server, revision, "RETRY", owner)).status, 200);
  assert.equal(count(), 4);
});

test("AC-3/4/5 草稿 HTTP 入口拒绝非法源码、依赖、成员和请求且不留下部分记录", async t => {
  const { revision, blob, owner, reviewer, open, count } = await draftWorkbench(t);
  const server = await open();
  const valid = draftTicket("VALID");
  const invalid = draftTicket("INVALID");
  const batch = { revision, tickets: [valid] };
  const save = (input: object) => server.post(draftRoute, input, server.url, owner);
  async function reject(input: object, expected: RegExp, path?: string) {
    const response = await save(input);
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.match(result.error, expected);
    if (path !== undefined) assert.ok(result.error.includes(JSON.stringify(path)));
    assert.equal((await queryDraft(server, revision, valid.id, owner)).status, 404);
    assert.equal(count(), 0);
  }
  for (const path of ["/src/example.mts", "src/../src/example.mts", "src/missing.mts", "src/link.mts",
    "src/directory.mts", "src/large.mts", "src/untracked.mts", "outside.txt"]) {
    await reject({ revision, tickets: [valid, { ...invalid, files: [path] }] }, /INVALID.*files/, path);
  }
  for (const wrong of [revision.slice(0, 12), blob, "f".repeat(40)]) await reject({ ...batch, revision: wrong }, /revision/);
  await reject({ revision, tickets: [] }, /tickets/);
  await reject({ revision, tickets: [valid, valid] }, /invalid-ticket-ids/);
  for (const field of ["files", "criteria"] as const) {
    const incomplete: Partial<typeof invalid> = { ...invalid };
    delete incomplete[field];
    await reject({ revision, tickets: [valid, incomplete] }, new RegExp(field));
    await reject({ revision, tickets: [valid, { ...invalid, [field]: [] }] }, new RegExp(field));
  }
  await reject({ revision, tickets: [valid, draftTicket("INVALID", ["MISSING"])] }, /unknown-dependency/);
  await reject({ revision, tickets: [valid, draftTicket("INVALID", [valid.id, valid.id])] }, /duplicate-dependency/);
  await reject({ revision, tickets: [draftTicket("VALID", [invalid.id]), draftTicket("INVALID", [valid.id])] }, /blocked-by-cycle/);
  for (const field of ["owner", "approved", "dispatch", "status"]) {
    await reject({ ...batch, [field]: "approved" }, /revision.*tickets/);
    await reject({ revision, tickets: [valid, { ...invalid, [field]: "approved" }] }, /tickets\[1\]/);
  }
  assert.equal((await server.post(draftRoute, batch, server.url, reviewer)).status, 403);
  assert.equal((await queryDraft(server, revision, valid.id, reviewer)).status, 403);
  assert.equal((await server.post(draftRoute, batch, "http://unbound.invalid", owner)).status, 403);
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const probe = request(new URL(`${draftRoute}/${revision}/${valid.id}`, server.url),
      { headers: { authorization: owner, host: "unbound.invalid" } }, response => {
        response.resume();
        resolve(response.statusCode);
      });
    probe.on("error", reject);
    probe.end();
  });
  assert.equal(badHost, 403);
  const headers = new Headers([["authorization", owner], ["origin", server.url], ["content-type", "application/json"]]);
  for (const [body, expected] of [["{", 400], [" ".repeat(1024 * 1024), 413]] as const) {
    assert.equal((await fetch(new URL(draftRoute, server.url), { method: "POST", headers, body })).status, expected);
  }
  assert.equal(count(), 0);
  const personal = await start(t, undefined, {}, ":memory:");
  assert.equal((await personal.post(draftRoute, batch, personal.url)).status, 403);
  assert.equal((await fetch(new URL(`${draftRoute}/${revision}/${valid.id}`, personal.url))).status, 403);
});
