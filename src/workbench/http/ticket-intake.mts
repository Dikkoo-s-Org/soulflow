import type { WorkbenchHttpOptions } from "./options.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

export async function routeTicketIntake(context: WorkbenchRequest, { ticketDrafts, dispatch }: Pick<WorkbenchHttpOptions, "ticketDrafts" | "dispatch">) {
  const { request, path, member, githubActor, allowed, send } = context;
  const id = /^\/api\/ticket-drafts\/([0-9a-f-]{36})\/intake$/.exec(path)?.[1];
  if (!id) return;
  if (!member) return send(403, { error: "请以实施成员身份登录。" });
  if (!allowed("implementer", "ticket-draft.release", id)) return true;
  const batch = ticketDrafts?.batch(githubActor, id);
  if (!batch || !dispatch) return send(404, { error: "未找到该工单批次。" });
  const status = () => dispatch.intake.status(githubActor, id)
    ?? batch.tickets.map(ticket => ({ id: ticket.id, status: "needs-evidence", waitingOn: ticket.dependsOn }));
  if (request.method === "GET") return send(200, { owner: githubActor, batchId: id, tickets: status() });
  const input = await readJson(request);
  if ("status" in input) return send(input.status, { error: input.error });
  const body = input.value as { ticket?: unknown; action?: unknown; evidence?: unknown } | null;
  if (!body || !batch.tickets.some(item => item.id === body.ticket)) return send(422, { error: "请选择本批次工单。" });
  const ticket = String(body.ticket);
  if (body.action === "approve") {
    const code = dispatch.intake.approve(githubActor, id, ticket);
    if (code !== 200) return send(code, { error: "该工单当前无法授权放行。" });
  } else if (body.action === "review") {
    const result = await dispatch.intake.review(batch, ticket, body.evidence);
    if (result.status !== 200) {
      return send(result.status, { error: result.error, owner: githubActor, batchId: id, tickets: status() });
    }
  } else return send(422, { error: "请选择有效操作。" });
  return send(200, { owner: githubActor, batchId: id, tickets: status() });
}
