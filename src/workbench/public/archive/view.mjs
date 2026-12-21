import MarkdownIt from "/vendor/markdown-it.mjs";
import { createDocumentMarkdown } from "./markdown.mjs";

const documentNames = {
  research: "调研记录", requirements: "需求说明", technology: "技术选型",
  prd: "PRD", "development-plan": "开发计划", "ticket-drafts": "工单草稿",
};

export function createArchive(node, reportView, post, onSection) {
  const dialog = document.querySelector("#archive-dialog");
  const project = document.querySelector("#archive-project");
  const list = document.querySelector("#archive-list");
  const reader = document.querySelector("#archive-document");
  const drafts = new Map();
  const markdown = createDocumentMarkdown(MarkdownIt);
  let selection;
  let planMaxLength;
  let canEdit;
  let displayedFlow;
  const versionKey = artifact => `${artifact.id}:${artifact.version}`;

  function preview(text) {
    const body = node("div", "archive-markdown");
    body.innerHTML = markdown(text);
    return body;
  }

  function readingText(flow, artifact, text) {
    const parentKinds = {
      research: "request",
      requirements: "research",
      technology: "requirements",
      "ticket-drafts": "development-plan",
    };
    if (!Object.hasOwn(parentKinds, artifact.kind) || artifact.id !== `${flow.id}/${artifact.kind}`) return text;

    const parentKind = parentKinds[artifact.kind];
    const parentId = `${flow.id}/${parentKind}`;
    const parents = [flow.source, ...flow.outputs.flatMap(output => output.artifacts), ...(flow.planHistory ?? [])];
    const hasParent = parents.some(parent => parent?.kind === parentKind && parent.id === parentId && parent.version != null
      && artifact.upstream?.some(reference => reference.id === parent.id && reference.version === parent.version));
    if (!hasParent) return text;

    const openingTag = "<proposed_plan>";
    const closingTag = "</proposed_plan>";
    const lines = text.split(/(\r\n|\n|\r)/);
    if (lines[0] !== openingTag || lines.at(-1) !== closingTag) return text;

    const content = lines.slice(2, -2);
    if (content.includes(openingTag) || content.includes(closingTag)) return text;
    return content.join("");
  }

  function render(flow, location) {
    const current = flow?.outputs.flatMap(output => output.artifacts) ?? [];
    const archived = (flow?.planHistory ?? []).toReversed();
    if (!current.length && !archived.length) return false;
    const artifacts = [...current, ...archived];

    let target = selection;
    if (location !== undefined) {
      if (!location || location.flowId !== flow.id || location.version == null
        || !Number.isInteger(location.sectionIndex) || location.sectionIndex < 0
        || !Number.isFinite(location.offset)) return false;
      target = { id: location.artifactId, version: location.version, flowId: location.flowId };
    }
    const pinned = target?.flowId !== undefined;
    if (pinned && target.flowId !== flow.id) return false;
    let selectedEntries = target?.version === undefined ? current : archived;
    if (pinned) selectedEntries = artifacts;
    const selected = selectedEntries.find(entry => entry.id === target?.id
      && (target?.version === undefined || entry.version === target.version));
    if (pinned && !selected) return false;
    if (location && !selected?.sections[location.sectionIndex]) return false;
    const artifact = selected ?? current.find(entry => entry.kind === "prd") ?? current[0] ?? archived[0];

    displayedFlow = flow;
    if (project.textContent !== flow.title) project.textContent = flow.title;
    const key = `${flow.id}:${current.length}:${artifacts.map(versionKey).join(",")}`;
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      const focusedKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
      list.replaceChildren(...artifacts.map(artifact => {
        const entry = node("li");
        const historical = archived.includes(artifact);
        const label = documentNames[artifact.kind] ?? artifact.sections[0]?.title;
        const button = node("button", "archive-item", historical ? `${label} v${artifact.version}（历史）` : label);
        button.type = "button";
        button.dataset.key = versionKey(artifact);
        button.dataset.track = "open-artifact";
        button.dataset.subject = artifact.id;
        button.addEventListener("click", () => {
          selection = { id: artifact.id, version: historical ? artifact.version : undefined };
          render(displayedFlow);
        });
        entry.append(button);
        return entry;
      }));
      if (focusedKey) [...list.querySelectorAll("button")].find(button => button.dataset.key === focusedKey)?.focus({ preventScroll: true });
    }
    const historical = archived.includes(artifact);
    const prd = current.find(entry => entry.kind === "prd");
    const isPlan = artifact.kind === "development-plan";
    const isMarkdown = isPlan || artifact.kind === "prd";
    const basisVersion = isPlan && !historical ? prd?.version : undefined;
    const outdated = basisVersion !== undefined && !artifact.upstream.some(parent => parent.id === prd.id && parent.version === basisVersion);
    selection = pinned ? target : { id: artifact.id, version: historical ? artifact.version : undefined };
    const documentKey = `${flow.id}:${versionKey(artifact)}:${historical}:${flow.status}:${canEdit}:${basisVersion ?? ""}`;
    for (const button of list.querySelectorAll("button")) {
      if (button.dataset.key === versionKey(artifact)) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    if (reader.dataset.key === documentKey) return true;
    reader.dataset.key = documentKey;
    const title = documentNames[artifact.kind] ?? artifact.sections[0]?.title;
    const heading = node("h3", "", title);
    heading.id = "archive-document-title";
    reader.replaceChildren(heading, node("p", "archive-version", `v${artifact.version}${historical ? " · 历史版本" : ""}`));
    if (["research", "requirements", "technology", "prd", "development-plan"].includes(artifact.kind)) {
      const download = node("button", "button", `下载此版本 Markdown · v${artifact.version}`);
      download.type = "button";
      download.addEventListener("click", () => {
        // 闭包固定当前阅读的产物；轮询、修订和历史选择不能改变下载依据。
        const text = markdown.download(flow, artifact, readingText);
        if (text === undefined) return;
        const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
        const link = node("a");
        link.href = url;
        link.download = `${artifact.kind}-v${artifact.version}.md`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
      reader.append(download, preview(markdown.introduction(artifact)));
    }
    if (outdated) reader.append(node("p", "error", `此计划引用旧版 PRD。请核对 PRD v${basisVersion}，保存新版计划后再拆单。`));
    if (canEdit && isMarkdown && !historical && flow.status === "ready") {
      const editor = { flow, artifact, isPlan, title, basisVersion, outdated };
      const tools = node("div", "plan-edit-tools");
      const edit = node("button", "button plan-edit-button", isPlan ? "修改计划" : "修改 PRD");
      edit.type = "button";
      edit.dataset.track = isPlan ? "edit-plan" : "edit-prd";
      edit.dataset.subject = artifact.id;
      edit.addEventListener("click", () => editDocument(editor, tools));
      tools.append(edit);
      const draft = drafts.get(artifact.id);
      if (draft && (draft.version !== artifact.version || draft.basisVersion !== basisVersion)) {
        const notice = node("p", "error", "文档或引用的 PRD 已改版。已保留未保存的草稿，请先核对当前版本。");
        notice.setAttribute("role", "alert");
        const preview = node("details", "history");
        const useDraft = node("button", "button plan-edit-button", "带入草稿修改当前版本");
        useDraft.type = "button";
        useDraft.addEventListener("click", () => editDocument(editor, tools, draft.text));
        preview.append(node("summary", "", "查看未保存的草稿"), node("p", "archive-text", draft.text), useDraft);
        tools.append(notice, preview);
      }
      reader.append(tools);
    }
    for (const [sectionIndex, section] of artifact.sections.entries()) {
      if (section.title !== title) reader.append(node("h4", "", section.title));
      const body = preview(readingText(flow, artifact, section.text));
      body.dataset.sectionIndex = sectionIndex;
      reader.append(body);
      onSection?.({ artifact, section, sectionIndex, node: body });
    }
    reader.scrollTop = 0;
    return true;
  }

  function editDocument({ flow, artifact, isPlan, title, basisVersion, outdated }, tools, carriedText) {
    const original = artifact.sections[0]?.text ?? "";
    const prior = drafts.get(artifact.id);
    const form = node("form", "plan-editor");
    const label = node("label", "", `${title} Markdown 源文`);
    label.htmlFor = "plan-revision-text";
    const input = node("textarea");
    input.id = label.htmlFor;
    input.value = carriedText ?? (prior?.version === artifact.version && prior.basisVersion === basisVersion ? prior.text : original);
    input.maxLength = planMaxLength;
    input.required = true;
    const save = node("button", "button button-primary", `保存为 v${artifact.version + 1}`);
    save.type = "submit";
    const unchanged = () => !input.value.trim() || (!outdated && input.value.trim() === original.trim());
    save.disabled = unchanged();
    const cancel = node("button", "button", "取消编辑");
    cancel.type = "button";
    const feedback = node("p", "error");
    feedback.setAttribute("role", "alert");
    feedback.hidden = true;
    const actions = node("div", "actions");
    actions.append(save, cancel);
    const previewPanel = node("details", "history");
    const rendered = preview(input.value);
    previewPanel.append(node("summary", "", "预览 Markdown"), rendered);
    const note = isPlan ? "保存后，旧计划和工单草稿移入历史。重新拆单后才能确认执行。"
      : "保存后保留旧版 PRD。请核对并保存新版开发计划，再重新拆单。";
    form.append(label, input, previewPanel, node("p", "muted", note), actions, feedback);
    tools.hidden = true;
    tools.after(form);
    input.focus();
    function retainDraft() {
      drafts.set(artifact.id, { version: artifact.version, basisVersion, text: input.value });
    }
    if (carriedText !== undefined) retainDraft();
    input.addEventListener("input", () => {
      retainDraft();
      if (previewPanel.open) rendered.innerHTML = markdown(input.value);
      save.disabled = unchanged();
    });
    previewPanel.addEventListener("toggle", () => {
      if (previewPanel.open) rendered.innerHTML = markdown(input.value);
    });
    cancel.addEventListener("click", () => {
      if (prior && (prior.version !== artifact.version || prior.basisVersion !== basisVersion)) drafts.set(artifact.id, prior);
      else drafts.delete(artifact.id);
      reader.dataset.key = "";
      render(displayedFlow);
      reader.querySelector(".plan-edit-button")?.focus();
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      retainDraft();
      save.disabled = cancel.disabled = input.disabled = true;
      if (await post(`/api/workflows/${flow.id}/${isPlan ? "plan" : "prd"}/revise`, {
        version: artifact.version, text: input.value, ...(basisVersion === undefined ? {} : { prdVersion: basisVersion }),
      })) {
        drafts.delete(artifact.id);
        reader.dataset.key = "";
        render(displayedFlow);
        reader.focus();
        return;
      }
      if (!form.isConnected) return;
      save.disabled = cancel.disabled = input.disabled = false;
      feedback.textContent = "无法保存，请核对当前版本和工单运行状态。";
      feedback.hidden = false;
    });
  }

  document.querySelector("#close-archive").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", reportView);
  return {
    get visible() { return dialog.open; },
    clearMemberState() {
      if (dialog.open) dialog.close();
      displayedFlow = selection = undefined;
      drafts.clear();
      project.textContent = "";
      for (const element of [list, reader]) {
        delete element.dataset.key;
        element.replaceChildren();
      }
    },
    show(flow, location) {
      if (location === undefined) selection = undefined;
      if (!render(flow, location)) return;
      if (!dialog.open) dialog.showModal();
      if (location) {
        const section = reader.querySelector(`:scope > [data-section-index="${location.sectionIndex}"]`);
        if (section) {
          const top = section.getBoundingClientRect().top - reader.getBoundingClientRect().top - reader.clientTop;
          reader.scrollTop += top + location.offset;
        }
      }
      reportView();
    },
    update(flow, maxLength, allowEdit) {
      planMaxLength = maxLength;
      canEdit = allowEdit;
      if (dialog.open && !render(flow)) dialog.close();
    },
  };
}
