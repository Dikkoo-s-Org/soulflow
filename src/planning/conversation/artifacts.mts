import { scrubAuditText } from "../../audit/redaction.mts";
import { isRepositorySource } from "./checkpoint.mts";
import { definitions } from "./phases.mts";
import type { ArtifactKind, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget } from "./state.mts";

export function clarificationOrigin(flow: Flow, phase: Phase, targets: readonly PhaseTarget[]): ClarificationOrigin {
  const requirement = targets.find(target => target.kind === "requirements")
    ?? flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements");
  const revision = flow.project?.repository?.revision;
  return { phase: phase.title, request: { id: flow.source.id, version: flow.source.version },
    ...(requirement ? { requirements: { id: requirement.id, version: requirement.version } } : {}),
    ...(revision ? { revision } : {}) };
}

export function nextTargets(flow: Flow, phase: Phase): PhaseTarget[] {
  const versions = new Map<ArtifactKind, ArtifactVersion>([[flow.source.kind, flow.source]]);
  for (const { artifacts } of flow.outputs) {
    for (const artifact of artifacts) versions.set(artifact.kind, artifact);
  }
  return phase.artifacts.map(kind => {
    // 同阶段的开发计划引用本阶段待生成的 PRD。阶段成功后一次性记录两份产物。
    const upstream = definitions[kind].upstream.map(source => {
      const artifact = versions.get(source);
      if (!artifact) throw new Error(`Missing upstream artifact: ${source}`);
      return { id: artifact.id, version: artifact.version };
    });
    const previous = [...(flow.planHistory ?? [])].reverse().find(item => item.kind === kind);
    const replaces = previous && { id: previous.id, version: previous.version };
    const target = { kind, id: previous?.id ?? `${flow.id}/${kind}`, version: (previous?.version ?? 0) + 1, upstream,
      ...(replaces ? { replaces } : {}) };
    versions.set(kind, target);
    return target;
  });
}

export function buildPhaseOutput(flow: Flow, phase: Phase, targets: readonly PhaseTarget[], result: readonly string[],
  confirmed: NonNullable<Flow["clarifications"]>, redact: boolean) {
  const clarificationInputs = confirmed.map(({ cardId, questionId }) => ({ cardId, questionId }));
  // 项目快照会在重规划时替换，产物需要保留生成时核对过的原仓库与提交。
  const repositorySource = flow.project?.github.status === "read"
    ? { repo: flow.project.github.repo, revision: flow.project.repository?.revision }
    : undefined;
  const content = new Map(phase.fields.map((title, index) => [title, redact ? scrubAuditText(result[index] ?? "") : result[index] ?? ""]));
  const output = { title: phase.title, artifacts: targets.map(target => ({
    ...target, ...(clarificationInputs.length ? { clarificationInputs } : {}),
    ...(isRepositorySource(repositorySource) ? { repositorySource } : {}),
    sections: definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" })),
  })) };
  return { output, clarificationInputs };
}
