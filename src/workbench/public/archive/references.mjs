export function createArchiveReferences(node, actionButton, archive, snapshot) {
  const archiveDialog = document.querySelector("#archive-dialog");
  const archiveReader = document.querySelector("#archive-document");
  let archiveReturn;
  let referenceDialog;
  let referenceTitle;
  let referenceBody;
  let referenceReturn;
  const referencePrefix = "#reference=";
  const unavailableReference = "此引用当前不可查看";
  const sectionReferences = new WeakMap();
  const documentNames = {
    research: "调研记录", requirements: "需求说明", technology: "技术选型",
    prd: "PRD", "development-plan": "开发计划", "ticket-drafts": "工单草稿",
  };
  let renderedReference;

  function only(matches) {
    return matches.length === 1 ? matches[0] : undefined;
  }

  function matchesVersion(reference, id, version) {
    return reference?.id === id && reference?.version === version;
  }

  function versionsOf(flow, id, version) {
    return [...flow.outputs.flatMap(output => output.artifacts), ...(flow.planHistory ?? [])]
      .filter(artifact => matchesVersion(artifact, id, version));
  }

  function referenceSource(place) {
    const { memberReadState, flows } = snapshot();
    if (memberReadState !== "ready" || !Array.isArray(place) || place.length !== 5) return;
    const [flowId, artifactId, version, sectionIndex, offset] = place;
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(sectionIndex)
      || sectionIndex < 0 || !Number.isFinite(offset)) return;
    const flow = only(flows.filter(entry => entry.id === flowId));
    const artifact = flow && only(versionsOf(flow, artifactId, version));
    if (!artifact?.sections[sectionIndex]) return;
    return { flow, artifact, place, location: { flowId, artifactId, version, sectionIndex, offset } };
  }

  function referenceTarget({ flow, artifact, location: sourceLocation }, target) {
    if (!Array.isArray(target)) return;
    const [kind, id, versionOrQuestion] = target;
    if (kind === "version" && target.length === 1) return { location: sourceLocation };
    if (target.length !== 3 || typeof id !== "string" || !id) return;
    if (kind === "evidence") {
      if (versionOrQuestion !== artifact.version) return;
      const evidence = only((artifact.evidence ?? []).filter(item => item.visibility === "public" && item.id === id));
      if (!evidence) return;
      return { label: `来源 ${id} · v${artifact.version}`, evidence };
    }
    if (kind === "document") {
      if (!Number.isSafeInteger(versionOrQuestion) || versionOrQuestion < 1) return { problem: "此引用缺少确切版本。" };
      const edges = artifact.upstream.filter(ref => matchesVersion(ref, id, versionOrQuestion));
      const versions = versionsOf(flow, id, versionOrQuestion);
      if (edges.length > 1 || versions.length > 1) return { problem: "此编号对应多条版本记录。" };
      const document = only(versions);
      if (edges.length !== 1 || !document?.sections.length) return;
      return {
        label: `${documentNames[document.kind] ?? document.sections[0].title} v${document.version}`,
        location: { ...sourceLocation, artifactId: id, version: versionOrQuestion, sectionIndex: 0, offset: 0 },
      };
    }
    if (kind !== "clarification" || typeof versionOrQuestion !== "string" || !versionOrQuestion) return;
    const questionId = versionOrQuestion;
    const edges = artifact.clarificationInputs?.filter(link => link.cardId === id && link.questionId === questionId) ?? [];
    if (edges.length > 1) return { problem: "此编号对应多条澄清引用。" };
    if (edges.length !== 1) return;
    const card = only(snapshot().requests.filter(entry => entry.id === id));
    if (!card || card.flowId !== flow.id || card.kind !== undefined || card.status !== "closed" || card.terminalSavePending) return;
    const questions = card.questions.filter(question => question.id === questionId);
    if (questions.length > 1) return { problem: "此编号对应多个问题。" };
    const question = only(questions);
    if (!question || !card.answers || !Object.hasOwn(card.answers, questionId) || typeof card.answers[questionId] !== "string") return;
    const origin = card.clarificationOrigin;
    if (!matchesVersion(origin?.request, flow.source.id, flow.source.version)) return;
    if (!origin.requirements) return { problem: "此答复缺少需求版本记录。" };
    const { id: requirementsId, version } = origin.requirements;
    const requirements = versionsOf(flow, requirementsId, version);
    if (requirements.length > 1) return { problem: "此编号对应多条需求版本记录。" };
    if (only(requirements)?.kind !== "requirements") return;
    return {
      label: `澄清 · ${question.title || question.prompt}`,
      question: question.prompt, answer: card.answers[questionId], version, cardId: id, questionId,
    };
  }

  function locateReference() {
    if (!location.hash.startsWith(referencePrefix)) return;
    try {
      const route = JSON.parse(decodeURIComponent(location.hash.slice(referencePrefix.length)));
      if (!Array.isArray(route) || route.length !== 2) return;
      const source = referenceSource(route[0]);
      if (source) return { source, target: referenceTarget(source, route[1]), isVersionLink: route[1]?.[0] === "version",
        isEvidenceLink: route[1]?.[0] === "evidence" };
    } catch {
      return;
    }
  }

  function referenceAddress(place, target) {
    return referencePrefix + encodeURIComponent(JSON.stringify([place, target]));
  }

  function sectionLink(section, source, target, label) {
    const link = node("a", "", label);
    link.href = referenceAddress(source.place, target);
    link.addEventListener("click", event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const offset = archiveReader.getBoundingClientRect().top + archiveReader.clientTop - section.getBoundingClientRect().top;
      location.hash = referenceAddress([...source.place.slice(0, 4), offset], target);
    });
    return link;
  }

  function referenceNumber(label, value) {
    const field = node("label", "", label);
    const input = node("input");
    input.type = "text";
    input.readOnly = true;
    input.value = value;
    input.addEventListener("focus", () => input.select());
    field.append(input);
    return field;
  }

  function registerSectionReferences({ artifact, sectionIndex, node: section }) {
    const container = node("div");
    section.after(container);
    const entry = { artifact, sectionIndex, container, key: undefined };
    sectionReferences.set(section, entry);
    renderSectionReferences(section, entry);
  }

  function renderSectionReferences(section, entry) {
    const { artifact, sectionIndex, container } = entry;
    const source = referenceSource([snapshot().selectedFlow, artifact.id, artifact.version, sectionIndex, 0]);
    if (!source) return;
    const descriptors = [
      ...(sectionIndex === 0 ? [...artifact.upstream.filter(ref => ref.id !== source.flow.source.id)
        .map(ref => ({ target: ["document", ref.id, ref.version], label: "上游文档" })),
      ...(artifact.clarificationInputs ?? []).map(ref => ({ target: ["clarification", ref.cardId, ref.questionId], label: "澄清" }))] : []),
      ...[...new Set([
        ...(sectionIndex === 0 ? (artifact.evidence ?? []).filter(item => item.visibility === "public").map(item => item.id) : []),
        ...(artifact.conclusions ?? []).filter(item => item.visibility === "public" && item.sectionIndex === sectionIndex).flatMap(item => item.evidenceIds),
      ])].map(id => ({ target: ["evidence", id, artifact.version], label: `来源 ${id} · ${artifact.id} v${artifact.version} · 第 ${sectionIndex + 1} 段` })),
    ].map(({ target, label }) => {
      const resolved = referenceTarget(source, target);
      return { target, label: resolved?.label ?? label, problem: resolved?.problem ?? (resolved ? undefined : unavailableReference) };
    });
    const key = JSON.stringify([source.place, descriptors, artifact.repositorySource]);
    if (entry.key === key) return;
    entry.key = key;
    const copy = actionButton("复制此段落链接", "", async () => {
      const offset = archiveReader.getBoundingClientRect().top + archiveReader.clientTop - section.getBoundingClientRect().top;
      const url = new URL(location.pathname, location.origin);
      url.hash = referenceAddress([...source.place.slice(0, 4), offset], ["version"]);
      try {
        await navigator.clipboard.writeText(url.href);
        copy.textContent = "已复制段落链接";
      } catch {
        container.append(referenceNumber("段落地址", url.href));
      }
    });
    container.replaceChildren(copy);
    const entries = node("ul");
    for (const { target, label, problem } of descriptors) {
      const item = node("li");
      if (problem) {
        const details = node("details", "history");
        details.append(node("summary", "", `${label} · ${problem}`), referenceNumber("原编号", target[1]));
        if (target[0] === "clarification") details.append(referenceNumber("问题编号", target[2]));
        item.append(details);
      } else item.append(sectionLink(section, source, target, label));
      entries.append(item);
    }
    if (descriptors.length) container.append(entries);
    if (sectionIndex !== 0) return;
    const { repo, revision } = artifact.repositorySource ?? {};
    if (typeof repo === "string" && /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo)
      && !repo.endsWith("/.") && !repo.endsWith("/..") && typeof revision === "string" && /^[a-f\d]{40}$/.test(revision)) {
      const link = node("a", "", `基线提交 ${revision.slice(0, 12)}`);
      link.href = `https://github.com/${repo}/commit/${revision}`;
      link.target = "_blank";
      link.rel = "noreferrer";
      container.append(link);
    } else container.append(node("p", "muted", "基线提交依据不足。"));
  }

  function clearReferenceView() {
    renderedReference = undefined;
    if (!referenceDialog) return;
    archiveReturn.hidden = true;
    if (referenceDialog.open) referenceDialog.close();
    referenceBody.replaceChildren();
  }

  function createReferenceControls() {
    if (referenceDialog) return;
    archiveReturn = actionButton("返回原段落", "", returnFromReference);
    archiveReturn.hidden = true;
    archiveDialog.querySelector("#close-archive").after(archiveReturn);
    referenceDialog = node("dialog");
    referenceTitle = node("h2", "", "文档引用");
    referenceTitle.id = "reference-title";
    referenceDialog.setAttribute("aria-labelledby", referenceTitle.id);
    referenceBody = node("div");
    referenceBody.id = "archive-reference-body";
    referenceReturn = actionButton("返回原段落", "", returnFromReference);
    referenceDialog.append(referenceTitle, referenceBody, referenceReturn);
    referenceDialog.addEventListener("cancel", event => {
      event.preventDefault();
      returnFromReference();
    });
    document.body.append(referenceDialog);
  }

  function renderReference(reference) {
    if (!location.hash.startsWith(referencePrefix)) {
      if (renderedReference !== undefined) clearReferenceView();
      return;
    }
    const { memberReadState } = snapshot();
    if (memberReadState !== "ready" && memberReadState !== "unauthorized") return;
    createReferenceControls();
    const { source, target, isVersionLink } = reference ?? {};
    const key = JSON.stringify([location.hash, source?.location, target]);
    if (renderedReference === key) return;
    clearReferenceView();
    renderedReference = key;
    if (source) archive.show(source.flow, target?.location ?? source.location);
    if (target?.location) {
      archiveReturn.hidden = !!isVersionLink;
      return;
    }
    referenceTitle.textContent = target?.label ?? "文档引用";
    referenceReturn.textContent = source ? "返回原段落" : "关闭";
    if (target?.evidence) {
      const { id, source: evidence } = target.evidence;
      referenceBody.append(node("p", "", `${source.artifact.id} v${source.artifact.version} · 第 ${source.location.sectionIndex + 1} 段`),
        referenceNumber("证据编号", id));
      const fields = evidence.kind === "code" ? [
        ["仓库", evidence.repo], ["源码版本", evidence.revision], ["位置", `${evidence.path}:${evidence.line}${evidence.endLine === undefined ? "" : `-${evidence.endLine}`}`],
      ] : evidence.kind === "web" ? [["网页原址", evidence.url], ["读取日期", evidence.accessedAt]]
        : evidence.kind === "paper" ? [["论文标识", evidence.identifier], ...(evidence.url ? [["原址", evidence.url]] : [])]
          : [["源码版本", evidence.revision], ["实测记录", evidence.record], ["命令", evidence.command], ["结果", evidence.result]];
      for (const [label, value] of fields) referenceBody.append(referenceNumber(label, value));
    } else if (target && !target.problem) {
      referenceBody.append(node("p", "", `需求说明 v${target.version}`), node("p", "archive-text", target.question),
        node("p", "archive-text", target.answer), referenceNumber("澄清编号", target.cardId), referenceNumber("问题编号", target.questionId));
    } else referenceBody.append(node("p", "", source && reference?.isEvidenceLink
      ? `${unavailableReference} · ${source.artifact.id} v${source.artifact.version} · 第 ${source.location.sectionIndex + 1} 段`
      : unavailableReference));
    referenceDialog.showModal();
  }

  function returnFromReference() {
    const source = locateReference()?.source;
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
    clearReferenceView();
    if (source) archive.show(source.flow, source.location);
  }

  archiveDialog.addEventListener("close", () => {
    if (archive.visible || referenceDialog?.open || !location.hash.startsWith(referencePrefix)) return;
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
    clearReferenceView();
  });
  return {
    current: locateReference,
    register: registerSectionReferences,
    render(reference) {
      if (archive.visible) {
        for (const section of archiveReader.querySelectorAll(":scope > [data-section-index]")) {
          const entry = sectionReferences.get(section);
          if (entry) renderSectionReferences(section, entry);
        }
      }
      renderReference(reference);
    },
    clearMemberState() {
      clearReferenceView();
      if (archive.visible) archiveDialog.close();
      archiveReader.replaceChildren();
      delete archiveReader.dataset.key;
    },
    leavePersonalView() {
      if (renderedReference !== undefined && archive.visible) archiveDialog.close();
    },
  };
}
