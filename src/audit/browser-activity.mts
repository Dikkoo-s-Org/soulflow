const views = ["home", "conversation", "decisions", "audit", "archive", "dispatch-monitor", "github-issues"] as const;
const controls = [
  "open-home", "open-audit", "select-flow", "open-decisions", "open-card", "more-decisions", "close-decisions",
  "select-decision", "send-request", "send-answer", "select-option", "simulation-disconnect", "reset-demo",
  "open-artifact", "open-history", "change-audit-range", "change-log-type", "refresh-audit", "toggle-audit-log",
  "toggle-conversations", "new-conversation", "open-archive", "close-archive",
  "open-local-dispatch", "prepare-local-dispatch", "start-local-dispatch", "edit-plan", "edit-prd", "open-monitor", "resume-workflow",
  "open-github", "close-github", "claim-github", "refresh-github",
] as const;

export type Activity = {
  id: string;
  session: string;
  elapsed: number;
  view: (typeof views)[number];
} & ({ kind: "ui.click"; control: (typeof controls)[number]; subject?: string }
  | { kind: "ui.navigate"; destination: (typeof views)[number] });

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.some(item => item === value);
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const isId = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const artifactKinds = ["request", "research", "requirements", "technology", "prd", "development-plan", "ticket-drafts"];
export function readActivity(input: unknown): Activity | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const event = input as Record<string, unknown>;
  if (!isId(event.id) || !isId(event.session) || !oneOf(event.view, views)) return;
  const { id, session, view, elapsed } = event;
  if (typeof elapsed !== "number" || !Number.isSafeInteger(elapsed) || elapsed < 0) return;
  if (event.kind === "ui.click" && oneOf(event.control, controls)) {
    const subject = event.subject;
    if (subject !== undefined && typeof subject !== "string") return;
    if (subject !== undefined && !uuid.test(subject)) {
      const parts = subject.split("/");
      if (parts.length !== 2 || !isId(parts[0]) || !oneOf(parts[1], artifactKinds)) return;
    }
    return { id, session, view, elapsed, kind: event.kind, control: event.control, ...(subject ? { subject } : {}) };
  }
  if (event.kind === "ui.navigate" && oneOf(event.destination, views) && view !== event.destination) {
    return { id, session, view, elapsed, kind: event.kind, destination: event.destination };
  }
}
