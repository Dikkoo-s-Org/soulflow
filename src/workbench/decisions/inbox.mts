import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { auditDecisionAnswers, scrubAuditText } from "../../audit/redaction.mts";
import { publicResearchQuery } from "../../planning/conversation/phases.mts";
import type { Checkpoint, RecordEvents } from "../../audit/contracts.mts";
import type { CodexInboxEvent } from "../events.mts";
import { maxQuestionsPerDecision, readDecisionAnswers } from "../../decisions/questions.mts";
import { startCodexQuestionAttempt, startCodexReadOnlyTask, type CodexAttemptEvent, type ExperienceLookup } from "../../execution/codex/attempt.mts";
import { finishCodexTask } from "../../execution/codex/admission.mts";
import { runtimeTimeout } from "../../config/runtime.mts";
import { researchEvaluationPrompt } from "../../planning/conversation/research-evaluation.mts";
import type { ResearchEvaluator, ResearchRun } from "../../planning/conversation/state.mts";
import type { DispatchMonitor } from "../../execution/dispatch-monitor.mts";
import { frozenPlanningInput, type createPlanningExperience } from "../frozen-planning-sources.mts";
import type { PlanningUseScope } from "../../knowledge/entries.mts";
import { maxArtifactTextLength, clarificationOrigin, type Flow, makePhasePrompt, type Phase, type PhaseRunResult, type PhaseTarget } from "../../planning/conversation/flow.mts";
import { checkResearchReferences, parsePhaseOutput, phaseResponseFields, readBlockingQuestions } from "../../planning/conversation/phase-io.mts";
import type { PhaseContinuation } from "../../planning/conversation/flow.mts";
import type { DecisionCard } from "./demo.mts";
import { workspaceStarter } from "./workspace.mts";

type Attempt = ReturnType<typeof startCodexQuestionAttempt> & {
  slot?: { yield(): boolean; resume(ready: () => void): boolean; cancelResume(): void };
};
type Start = (options: Parameters<typeof startCodexQuestionAttempt>[0]) => Attempt;
type Answers = NonNullable<ReturnType<typeof readDecisionAnswers>>;
type Confirmed = NonNullable<Flow["clarifications"]>;
type RetryPhase = { canRetry(): boolean };
type PhaseStep = {
  flow: Flow;
  phase: Phase;
  targets: readonly PhaseTarget[];
  sourceInput?: string;
  current(): string | undefined;
  reopen(confirmed: Confirmed): boolean;
  park(): void;
  complete(result: PhaseRunResult | RetryPhase): void;
};
const at = (label: string) => ({ label, at: new Date().toISOString() });

function phaseBinding({ flow, phase, targets }: PhaseStep) {
  return JSON.stringify([flow.id, flow.requestedBy, flow.prompt, flow.source, flow.mode, flow.replan, flow.discoveredIssue,
    flow.planning, flow.project?.github.repo, flow.project?.repository?.revision,
    flow.outputs.map(output => output.artifacts.map(({ id, version }) => [id, version])),
    phase, targets, clarificationOrigin(flow, phase, targets)]);
}
const terminal = {
  "question-cleared": { status: "closed", label: "原提问已关闭" },
  "question-expired": { status: "expired", label: "待答问题已失效" },
  "question-uncertain": { status: "uncertain", label: "答复回执待核对" },
} as const;

export function createCodexInbox(workspace: string, options: {
  limit: number;
  answerMaxLength: number;
  startAttempt?: Start | undefined;
  startResearchEvaluation?: typeof startCodexReadOnlyTask;
  researchModel?: string | undefined;
  researchTimeoutMs?: number;
  experience?: ExperienceLookup;
  researchContext?: (flow: Flow, base: string | undefined, signal: AbortSignal, send: (extra: string) => void) => Promise<void> | undefined;
  planningContext?: (flow: Flow, scope: PlanningUseScope) => ReturnType<typeof createPlanningExperience> | undefined;
  record?: RecordEvents<CodexInboxEvent>;
  monitor?: DispatchMonitor;
  store?: Checkpoint<DecisionCard, CodexInboxEvent>;
  onParkingChange?: (flowId: string | undefined, parked: boolean) => void;
  onCapacityAvailable?: () => void;
}) {
  const { limit, answerMaxLength, startAttempt = startCodexQuestionAttempt, record, monitor, store, onParkingChange } = options;
  const requests = store?.load() ?? [];
  const routes = new Map<string, { owner: string | undefined; current(): boolean; send(answers: Answers): boolean }>();
  const supplements = new Map<string, {
    card: DecisionCard;
    owner: string;
    current(): boolean;
    confirm(answers: Record<string, string>): boolean;
    cancel(): void;
  }>();
  const unsavedTerminals = new Map<DecisionCard, { card: DecisionCard; event: CodexInboxEvent }>();
  const active = new Set<Attempt>();
  const settlements = new Set<Promise<void>>();
  const evaluations = new Set<ReturnType<typeof startCodexReadOnlyTask>>();
  const parkedAttempts = new Set<Attempt>();
  let sequence = 0;
  let lastMessage = "";
  let closed = false;
  // 待答原连接保留资源，新增工作按运行数准入，同时限制存活连接总数。
  const canBegin = () => !closed && active.size - parkedAttempts.size < limit && active.size < limit * 2;

  // 等待答复期间原模型已经结束。恢复时先取得本收件箱的容量，再由原调度器分配模型执行位。
  const retries = new Set<() => void>();
  function drainRetries() {
    for (const start of retries) {
      if (!closed && !canBegin()) break;
      retries.delete(start);
      start();
    }
  }

  function save(request: DecisionCard, event: CodexInboxEvent) {
    if (store) return store.save(request.id, {
        ...request, title: scrubAuditText(request.title), prompt: scrubAuditText(request.prompt),
        questions: request.questions.map(question => ({ ...question, title: scrubAuditText(question.title),
          prompt: scrubAuditText(question.prompt), options: question.options.map(option => ({
            label: scrubAuditText(option.label), description: scrubAuditText(option.description),
          })) })),
      }, event);
    record?.(event);
    return true;
  }

  function transition(request: DecisionCard, status: DecisionCard["status"], label: string) {
    // 原连接已结束，关闭路由与数据库是否可写无关。
    routes.delete(request.id);
    const card = { ...request, status, timeline: [...request.timeline, at(label)] };
    const event: CodexInboxEvent = { kind: "decision.updated", flowId: request.flowId, attemptId: request.attemptId,
      subject: request.id, details: { status } };
    if (!save(card, event)) {
      unsavedTerminals.set(request, { card, event });
      return false;
    }
    Object.assign(request, card);
    return true;
  }

  function retryTerminals() {
    for (const [request, { card, event }] of unsavedTerminals) {
      if (!save(card, event)) break;
      Object.assign(request, card);
      unsavedTerminals.delete(request);
    }
  }

  for (const request of requests) {
    if (request.status !== "pending" && request.status !== "submitted") continue;
    const update = request.status === "pending" ? terminal["question-expired"] : terminal["question-uncertain"];
    transition(request, update.status, `工作台重启 · ${update.label}`);
  }

  function begin(prompt: string, step?: PhaseStep, development?: {
    owner: string; attemptId: string; start: Start; waiting: ((value: boolean) => void) | undefined;
  }): 200 | 409 | 503 {
    if (!canBegin()) return 409;
    const attemptId = development?.attemptId ?? randomUUID();
    const flowId = step?.flow.id;
    const trace = { attemptId, flowId };
    const session = `Codex · 会话 ${++sequence}`;
    const title = [...prompt.split("\n")[0] ?? prompt].slice(0, 40).join("");
    // GitHub 交付已跟踪从检出到验收的整个会话，提问沿用该记录。
    const monitored = development?.waiting ? undefined : monitor?.begin({
      title: step?.flow.title ?? title, task: step?.phase.title ?? (development ? "原生开发" : "直接澄清"), flowId,
    });
    const reportWaiting = development?.waiting ?? monitored?.waiting;
    let asked = false;
    const binding = step && phaseBinding(step);
    const nativeCards: DecisionCard[] = [];
    let unanswered = false;
    let outputTooLong = false;
    let researchReceipt = "";
    const planIndex = step?.phase.artifacts.indexOf("development-plan") ?? -1;
    const target = planIndex >= 0 ? step?.targets[planIndex] : undefined;
    const scope = step && target && {
      flowId: step.flow.id, attemptId: String(attemptId), phase: step.phase.title, artifactId: target.id, artifactVersion: target.version,
    };
    const planning = step && scope && options.planningContext?.(step.flow, scope);
    let handedOffPlanning = false;
    let attempt: Attempt;
    let parked = false;
    const waiting = new Map<string, DecisionCard>();
    const queuedAnswers = new Map<string, { request: DecisionCard; answers: Answers }>();

    function setParked(value: boolean) {
      if (parked === value) return;
      parked = value;
      if (value) parkedAttempts.add(attempt);
      else parkedAttempts.delete(attempt);
      onParkingChange?.(flowId, value);
      if (value) drainRetries();
    }

    function parkWhileWaiting() {
      if (!closed && !parked && waiting.size && [...waiting.values()].every(card => card.status === "pending")) {
        if (attempt.slot?.yield()) setParked(true);
      }
    }

    function finishQuestion(request: DecisionCard, status: DecisionCard["status"], label: string) {
      waiting.delete(request.id);
      queuedAnswers.delete(request.id);
      if (parked && !queuedAnswers.size) attempt.slot?.cancelResume();
      if (!transition(request, status, label)) unanswered = true;
      reportWaiting?.(waiting.size > 0);
    }

    function failAnswer(request: DecisionCard) {
      unanswered = true;
      if (waiting.has(request.id)) finishQuestion(request, "uncertain", "原会话已不可答复");
      attempt.close();
      return false;
    }

    function deliverAnswer(request: DecisionCard, answers: Answers) {
      try {
        if (attempt.answerQuestions(request.id, answers)) return true;
      } catch {
        // 投递发生异常时，原连接可能已经收到答复。
      }
      return failAnswer(request);
    }

    function resumeAnswers() {
      setParked(false);
      for (const [id, { request, answers }] of queuedAnswers) {
        queuedAnswers.delete(id);
        if (!deliverAnswer(request, answers)) break;
      }
    }

    function routeAnswer(request: DecisionCard, answers: Answers) {
      if (!parked) return deliverAnswer(request, answers);
      const alreadyQueued = queuedAnswers.size > 0;
      queuedAnswers.set(request.id, { request, answers });
      if (alreadyQueued || attempt.slot?.resume(resumeAnswers)) return true;
      return failAnswer(request);
    }

    const onEvent = (event: CodexAttemptEvent) => {
      if (!("requestId" in event) || !active.has(attempt)) return;
      if (event.kind === "question-requested") {
        if (closed) return;
        const origin = step && clarificationOrigin(step.flow, step.phase, step.targets);
        const request: DecisionCard = {
          id: event.requestId, session: step?.phase.title ?? session, title: step?.flow.title ?? title,
          prompt: step?.flow.prompt ?? scrubAuditText(prompt), questions: event.questions,
          ...(step ? { flowId: step.flow.id } : {}),
          ...(origin ? { clarificationOrigin: origin } : {}),
          attemptId,
          status: "pending", timeline: [at("Codex 已发出提问")],
        };
        if (!save(request, { kind: "decision.opened", ...trace, subject: event.requestId,
          details: { phase: step?.phase.title, count: event.questions.length, ...(origin ? { origin } : {}) } })) {
          unanswered = true;
          attempt.close();
          return;
        }
        reportWaiting?.(true);
        asked = true;
        nativeCards.push(request);
        waiting.set(request.id, request);
        // 原生提问与补卡遵守同一阶段边界。失效答复不能先落库再由模型拒绝。
        const claim = step?.current();
        routes.set(request.id, {
          owner: development?.owner ?? (step && (step.flow.requestedBy ?? "personal")),
          current: () => !step || (!!claim && step.current() === claim && phaseBinding(step) === binding),
          send: answers => routeAnswer(request, answers),
        });
        requests.push(request);
        // 原卡落库后才让位，连接继续等待答复。
        parkWhileWaiting();
        return;
      }
      if (event.kind === "question-submitted") return;
      const request = waiting.get(event.requestId);
      if (!request) return;
      const kind = parked && event.kind === "question-cleared" ? "question-expired" : event.kind;
      if (kind !== "question-cleared") unanswered = true;
      const update = terminal[kind];
      finishQuestion(request, update.status, update.label);
      if (kind === "question-cleared") parkWhileWaiting();
      if (parked && !waiting.size) attempt.close();
    };
    try {
      const fields = step && phaseResponseFields(step.phase);
      const query = step?.phase.title === "调研" && !step.flow.discoveredIssue && !step.flow.replan
        ? publicResearchQuery(step.flow.prompt) : undefined;
      const researchContext = step?.phase.title === "调研" && options.researchContext;
      const repo = step?.flow.project?.github.repo;
      const lookup = repo && step && (step.phase.title === "调研" || scope) && options.experience?.(repo, step.flow.prompt);
      attempt = (development?.start ?? startAttempt)({ workspace, prompt, onEvent, answerMaxLength, admissionGroup: flowId,
        ...(lookup && step ? { excerpt: async (signal, send) => {
          const claim = step.current();
          if (!claim || phaseBinding(step) !== binding) return;
          await lookup(signal, text => {
            if (!closed && step.current() === claim && phaseBinding(step) === binding) send(text);
          });
        } } : {}),
        ...(step && researchContext ? { lateUntrustedContext: (base, signal, send) => researchContext(step.flow, base, signal, send) } : {}),
        ...(planning && scope ? { lateContextPurpose: "planning" as const,
          onPlanningAdmission: id => { scope.attemptId = id; },
          lateUntrustedContext: (base, signal, send) => planning.load(base, signal, extra => {
            const handedOff = send(extra);
            if (handedOff) handedOffPlanning = true;
            return handedOff;
          }) } : {}),
        ...(flowId ? { issueUsage: { stage: "planning", flowId } } : {}),
        ...(query && scrubAuditText(query) === query ? { research: { query, receipt(value) { researchReceipt = value; } } } : {}),
        // 项目资料只进入禁搜的规划会话。
        disableWebSearch: true,
        ...(step?.sourceInput ? { untrustedContext: step.sourceInput } : {}),
        ...(monitored ? { onThread: monitored.connected, onAccount: monitored.account } : {}),
        onModel: model => {
          monitored?.model(model);
          record?.({ kind: "model.started", ...trace, details: { model, phase: step?.phase.title } });
        },
        ...(fields ? {
          // 合并产物后仍逐字段校验长度。传输上限按 JSON 转义最坏每个 UTF-16 码元六字节计算。
          ...(fields.length > 2 || planning ? { outputMaxBytes: 512 + (fields.length + (planning ? 1 : 0)) * 6 * maxArtifactTextLength } : {}),
          outputSchema: {
            type: "object", additionalProperties: false, required: fields,
            properties: Object.fromEntries(fields.map(key => [key, { type: "string" }])),
          },
          onOutputOverflow: bytes => { outputTooLong = bytes !== undefined; },
        } : {}) });
    } catch {
      monitored?.finish("failed");
      return 503;
    }
    active.add(attempt);
    lastMessage = "";
    const settlement = attempt.finished.then(async outcome => {
      active.delete(attempt);
      attempt.slot?.cancelResume();
      setParked(false);
      for (const request of waiting.values()) {
        unanswered = true;
        const update = request.status === "pending" ? terminal["question-expired"] : terminal["question-uncertain"];
        finishQuestion(request, update.status, update.label);
      }
      monitored?.finish(outcome);
      record?.({ kind: "attempt.finished", ...trace, details: { outcome } });
      drainRetries();
      if (canBegin()) options.onCapacityAvailable?.();
      if (step) {
        const interrupted = unanswered || outcome === "needs-reconciliation" || outcome === "interrupted" || closed;
        if (interrupted || outcome !== "completed" || outputTooLong) {
          if (handedOffPlanning) await planning?.finish();
          step.complete(interrupted ? "interrupted" : outcome !== "completed" ? "execution-failed" : "output-too-long");
        } else {
          let output = attempt.output();
          let planningReceipt: string | undefined;
          if (handedOffPlanning && output) {
            try {
              const envelope: unknown = JSON.parse(output);
              if (envelope && typeof envelope === "object" && "planningSourceUse" in envelope) {
                const { planningSourceUse, ...fields } = envelope;
                planningReceipt = typeof planningSourceUse === "string" ? planningSourceUse : undefined;
                output = JSON.stringify(fields);
              }
            } catch { /* 原产物仍由阶段解析器校验。 */ }
          }
          const values = parsePhaseOutput(step.phase, output);
          if (Array.isArray(values) && researchReceipt && values[1]) {
            values[0] = checkResearchReferences(values[0] ?? "", researchReceipt);
            values[1] = checkResearchReferences(values[1], researchReceipt) + "\n\n" + researchReceipt;
            if (values.some(value => value.length > maxArtifactTextLength)) return step.complete("output-too-long");
          }
          // 有效问题独立于草稿。等待裁决时允许正文暂缺，重做后仍须通过完整校验。
          const blockers = readBlockingQuestions(step.phase, output);
          if (!blockers || blockers.length) {
            if (!blockers) {
              if (handedOffPlanning) await planning?.finish();
              return step.complete("invalid-structure");
            }
            const origin = clarificationOrigin(step.flow, step.phase, step.targets);
            const questions = blockers.filter(question => {
              // 同一需求里可能复用编号或题干。可回查原卡时还须确认选项与当时完全一致。
              const matches = (card: DecisionCard) => card.flowId === step.flow.id
                && isDeepStrictEqual(card.clarificationOrigin, origin)
                && card.questions.some(item => item.id === question.id && item.title === question.title
                  && item.prompt.trim() === question.prompt && isDeepStrictEqual(item.options, question.options));
              const answered = step.flow.clarifications?.some(answer => {
                if (!answer.answer.trim() || answer.questionId !== question.id || answer.question.trim() !== question.prompt
                  || !isDeepStrictEqual(answer.origin, origin)) return false;
                const card = requests.find(item => item.id === answer.cardId);
                return !card || (matches(card) && card.status === "closed" && card.answers?.[question.id] === answer.answer);
              });
              if (answered) return false;
              for (const card of nativeCards) {
                if (!matches(card)) continue;
                if (card.status !== "closed" || !card.answers?.[question.id]?.trim()) unanswered = true;
                return false;
              }
              return true;
            });
            if (unanswered || questions.length > maxQuestionsPerDecision) {
              if (handedOffPlanning) await planning?.finish();
              return step.complete("interrupted");
            }
            if (questions.length) {
              // 模型已经结束，旧稿不能交付。补卡只保留原委托和重新准备阶段所需的绑定。
              if (handedOffPlanning) await planning?.finish();
              const claim = step.current();
              if (closed || !claim || phaseBinding(step) !== binding) return step.complete("interrupted");
              const owner = step.flow.requestedBy ?? "personal";
              const id = randomUUID();
              const card: DecisionCard = {
                id, attemptId, flowId: step.flow.id, session: step.phase.title, title: step.flow.title,
                prompt: step.flow.prompt, questions, clarificationOrigin: origin,
                status: "pending", timeline: [at("阶段存在待裁决问题，已暂停交付")],
              };
              const cardBinding = () => JSON.stringify([card.id, card.attemptId, card.flowId, card.session,
                card.prompt, card.clarificationOrigin, card.questions]);
              const expected = cardBinding();
              const current = () => !closed && step.current() === claim && phaseBinding(step) === binding
                && cardBinding() === expected && (step.flow.requestedBy ?? "personal") === owner;
              if (!save(card, { kind: "decision.opened", ...trace, subject: id,
                details: { phase: step.phase.title, count: questions.length, origin } })) return step.complete("interrupted");
              requests.push(card);
              supplements.set(id, {
                card, owner, current,
                confirm(answers) {
                  const confirmed = questions.map(question => ({ cardId: id, questionId: question.id,
                    question: question.prompt, answer: answers[question.id] ?? "", origin }));
                  // 先保存原委托重新排队的状态。执行位被占用时重启也能从该阶段恢复。
                  if (!step.reopen(confirmed)) {
                    step.complete("interrupted");
                    return false;
                  }
                  const status = step.flow.status;
                  step.complete({ canRetry: () => status === step.flow.status && phaseBinding(step) === binding
                    && cardBinding() === expected && card.status === "closed" && isDeepStrictEqual(card.answers, answers) });
                  return true;
                },
                cancel() { step.complete("interrupted"); },
              });
              step.park();
              return;
            }
          }
          const previous = step.flow.outputs;
          step.complete(values);
          if (handedOffPlanning && target) {
            // 阶段完成后回读新保存的正文。校验或保存失败、旧版本及仅模型原文都不能证明采用。
            await new Promise<void>(resolve => setImmediate(resolve));
            const saved = step.flow.outputs.slice(previous.length).flatMap(output => output.artifacts)
              .find(item => item.kind === "development-plan" && item.id === target.id && item.version === target.version);
            await planning?.finish(saved?.sections[0]?.text, planningReceipt);
          }
        }
      } else if (outcome !== "completed") lastMessage = `${session} 已结束，状态需核对。`;
      else if (!asked && !development) lastMessage = `${session} 本轮未发出结构化提问。`;
    });
    settlements.add(settlement);
    const settled = () => { settlements.delete(settlement); };
    void settlement.then(settled, settled);
    // 先登记取消与收尾。审计回调可能同步关闭收件箱，启动失败不能留下无主任务。
    const recordStart = () => record?.({ kind: "attempt.started", ...trace, details: { phase: step?.phase.title } });
    try {
      if (!step) record?.({ kind: "request.submitted", ...trace, details: { text: prompt } });
      if (closed) {
        attempt.close();
        return 503;
      }
      if (attempt.started) void attempt.started.then(started => { if (started) recordStart(); }).catch(() => attempt.close());
      else recordStart();
      return closed ? 503 : 200;
    } catch {
      attempt.close();
      return 503;
    }
  }

  return {
    researchEvaluator: {
      async readSources(flow) {
        const frozen = await frozenPlanningInput(workspace, flow.project);
        if (!frozen) return undefined;
        const packet: unknown = JSON.parse(frozen);
        return packet && typeof packet === "object" && "files" in packet ? packet.files : undefined;
      },
      async evaluate(input) {
        const startedAt = Date.now();
        const timeoutMs = options.researchTimeoutMs ?? runtimeTimeout("SOULFLOW_QUALITY_REVIEW_TIMEOUT_MS");
        let model: string | null = null;
        let usage: ResearchRun["usage"] = null;
        const run = (): ResearchRun => ({ kind: "model", model, budget: `timeoutMs=${timeoutMs}`,
          elapsedMs: Date.now() - startedAt, timeoutMs, usage, cost: null });
        if (closed) return { receipt: undefined, run: run(), failed: true };
        const session = monitor?.begin({ flowId: input.flowId, title: "独立评价调研报告", task: "调研评价" });
        try {
          const start = options.startResearchEvaluation ?? startCodexReadOnlyTask;
          const attempt = start({ workspace, prompt: researchEvaluationPrompt(input),
            admissionGroup: input.flowId, issueUsage: { stage: "planning", flowId: input.flowId },
            ...(options.researchModel ? { model: options.researchModel } : {}),
            localLoginOnly: true, disableWebSearch: true, untrustedContext: JSON.stringify(input), onEvent() {},
            ...(session ? { onThread: session.connected, onAccount: session.account } : {}),
            onModel: value => { model = value; session?.model(value); }, onTokenUsage: value => { usage = value; },
            outputSchema: { type: "object", additionalProperties: false, required: ["receipt"],
              properties: { receipt: { type: "string" } } },
          });
          evaluations.add(attempt);
          const output = await finishCodexTask(attempt, new AbortController().signal, timeoutMs, outcome => {
            // close 等待执行器结束，须在同一轮结算监控。后续回执校验独立判断内容是否可信。
            session?.finish(outcome);
            if (outcome !== "completed") throw Error("独立调研评价未完成。");
            return attempt.output();
          }).finally(() => evaluations.delete(attempt));
          const envelope: unknown = JSON.parse(output ?? "");
          const receipt = envelope && typeof envelope === "object" && "receipt" in envelope
            && typeof envelope.receipt === "string" ? JSON.parse(envelope.receipt) : undefined;
          return { receipt, run: run() };
        } catch {
          // 兜底处理启动或执行器异常。已结算的会话不会被重复关闭或改写。
          session?.finish("failed");
          return { receipt: undefined, run: run(), failed: true };
        }
      },
    } satisfies ResearchEvaluator,
    snapshot() {
      retryTerminals();
      return { requests: requests.map(card => unsavedTerminals.has(card)
        ? { ...card, status: "uncertain" as const, terminalSavePending: true as const } : card),
      mode: "codex" as const, active: active.size, lastMessage };
    },
    begin: (prompt: string) => begin(prompt),
    startWorkspace: workspaceStarter((title, binding) => begin(title, undefined, binding), retries, () => closed),
    canBegin,
    async runPhase(flow: Flow, phase: Phase, targets: readonly PhaseTarget[], planText?: string,
      continuation?: PhaseContinuation): Promise<PhaseRunResult> {
      const executionPhase = phase.title === "调研"
        ? { ...phase, fields: [...phase.fields, "规划判断"] } : phase;
      let parked = false;
      const parking = (value: boolean) => {
        if (parked === value) return;
        parked = value;
        onParkingChange?.(flow.id, value);
      };
      let retry: RetryPhase | undefined;
      try {
        for (;;) {
          if (closed) return "interrupted";
          const sourceInput = await frozenPlanningInput(workspace, flow.project);
          const pending = retry;
          const result = await new Promise<PhaseRunResult | RetryPhase>(resolve => {
            const start = () => {
              try {
                if (closed || (pending && !pending.canRetry())) return resolve("interrupted");
                parking(false);
                const promptPhase = { ...executionPhase, fields: phaseResponseFields(executionPhase) };
                const status = begin(makePhasePrompt(flow, promptPhase, targets, planText), {
                  flow, phase: executionPhase, targets, ...(sourceInput ? { sourceInput } : {}),
                  current: continuation?.current ?? (() => flow.status === "running" ? flow.id : undefined),
                  reopen(confirmed) {
                    if (continuation) return continuation.reopen(confirmed);
                    flow.clarifications = [...(flow.clarifications ?? []), ...confirmed];
                    return true;
                  },
                  park: () => parking(true), complete: resolve,
                });
                if (status !== 200) resolve(status === 409 ? "interrupted" : "execution-failed");
              } catch { resolve("interrupted"); }
            };
            // 已受理委托在阶段之间也要等待容量，不能因另一条答复恢复而中断。
            if ((pending || continuation) && !closed && !canBegin()) retries.add(start);
            else start();
          });
          if (!result || typeof result === "string" || !("canRetry" in result)) return result;
          retry = result;
        }
      } finally { parking(false); }
    },
    submit(id: string, input: unknown, githubActor?: string): 200 | 403 | 404 | 409 | 422 | 503 {
      const request = requests.find(card => card.id === id);
      if (!request) return 404;
      const supplement = supplements.get(id);
      const reply = routes.get(id);
      if (closed || request.status !== "pending" || (!supplement && !reply)) return 409;
      if (reply?.owner && reply.owner !== (githubActor ?? "personal")) return 403;
      if (reply && !reply.current()) return 409;
      if (supplement) {
        if ((githubActor ?? "personal") !== supplement.owner) return 403;
        if (supplement.card !== request || !supplement.current()) return 409;
      }
      const answers = readDecisionAnswers(request.questions, input, answerMaxLength);
      if (!answers) return 422;
      const recordedAnswers = Object.fromEntries(Object.entries(auditDecisionAnswers(request.questions, answers))
        .flatMap(([key, value]) => value === undefined ? [] : [[key, scrubAuditText(value)]]));
      if (supplement) {
        if (request.questions.some(({ id }) => !recordedAnswers[id]?.trim() || recordedAnswers[id] !== answers[id])) return 422;
        // 补卡没有仍在等待投递的模型连接。答复与确认必须同一次保存，失败时仍可重试。
        const confirmed: DecisionCard = { ...request, status: "closed", answers: recordedAnswers,
          timeline: [...request.timeline, at("已确认回答，等待重新准备原阶段")] };
        if (!save(confirmed, { kind: "decision.answered", flowId: request.flowId, attemptId: request.attemptId,
          subject: id, details: { answers: recordedAnswers,
            ...(request.clarificationOrigin ? { origin: request.clarificationOrigin } : {}) } })) return 503;
        Object.assign(request, confirmed);
        supplements.delete(id);
        return supplement.confirm(recordedAnswers) ? 200 : 503;
      }
      if (!reply) return 409;
      const updated: DecisionCard = { ...request, status: "submitted", answers: recordedAnswers,
        timeline: [...request.timeline, at("已提交回答")] };
      // 先持久化答复意图。若进程在投递与确认之间退出，重启只显示待核对。
      if (!save(updated, { kind: "decision.answered", flowId: request.flowId, attemptId: request.attemptId,
        subject: id, details: { answers: recordedAnswers, ...(request.clarificationOrigin ? { origin: request.clarificationOrigin } : {}) } })) return 503;
      Object.assign(request, updated);
      return reply.send(answers) ? 200 : 409;
    },
    close() {
      closed = true;
      for (const [id, supplement] of supplements) {
        supplements.delete(id);
        transition(supplement.card, "expired", "工作台关闭，待裁决问题已失效");
        supplement.cancel();
      }
      drainRetries();
      const attempts = [...active, ...evaluations];
      for (const attempt of attempts) attempt.close();
      return Promise.allSettled([...settlements, ...attempts.map(attempt => attempt.finished)]).then(retryTerminals);
    },
  };
}
