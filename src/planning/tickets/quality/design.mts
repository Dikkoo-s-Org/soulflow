import type { QualityTicket } from "./packet.mts";

export type DesignPathPurpose = "edit" | "source" | "create";
export type DesignEvidenceStatus = "available" | "empty" | "missing";
export type DesignHint = "复核职责" | "先划拆分边界";
export type DesignPath = {
  path: string;
  purposes: DesignPathPurpose[];
  evidence: DesignEvidenceStatus;
  lines: number | null;
  hint: DesignHint | null;
};
export type TicketDesignContext = { ticket: string; files: DesignPath[] };
type DesignTicket = Pick<QualityTicket, "id" | "paths" | "sources" | "createFiles">;

/** 只汇总已提供的精确路径证据；新建用途必须由 createFiles 明确声明。 */
export function ticketDesignContext(tickets: readonly DesignTicket[],
  references: Readonly<Record<string, string>>): TicketDesignContext[] {
  return tickets.map(ticket => {
    const paths = new Map<string, DesignPathPurpose[]>();
    const add = (values: readonly string[], purpose: DesignPathPurpose) => {
      for (const path of values) {
        const purposes = paths.get(path) ?? [];
        if (!purposes.includes(purpose)) purposes.push(purpose);
        paths.set(path, purposes);
      }
    };
    add(ticket.paths, "edit");
    add(ticket.sources ?? [], "source");
    add(ticket.createFiles ?? [], "create");
    const files = [...paths].map<DesignPath>(([path, purposes]) => {
      const ref = `repo:${path}`;
      const text = Object.hasOwn(references, ref) ? references[ref] : undefined;
      // 尾换行结束最后一行，不另算一行；按 LF 分割也兼容 CRLF。
      const lines = text === undefined ? null : text.length === 0 ? 0
        : text.split("\n").length - Number(text.endsWith("\n"));
      const existingEditable = purposes.includes("edit") && !purposes.includes("create");
      const hint: DesignHint | null = existingEditable && lines !== null
        ? lines >= 801 ? "先划拆分边界" : lines >= 501 ? "复核职责" : null
        : null;
      return { path, purposes, evidence: text === undefined ? "missing" : text === "" ? "empty" : "available",
        lines, hint };
    });
    return { ticket: ticket.id, files };
  });
}
