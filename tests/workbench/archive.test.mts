import assert from "node:assert/strict";
import { readFile, } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

test("#195 归档按版本恢复段落位置，回调保留挂载节点与原文", async () => {
  const { createDocumentMarkdown } = await import(new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href);
  const { default: MarkdownIt } = await import("markdown-it/browser");
  class Element extends EventTarget {
    children: Element[] = [];
    dataset: Record<string, string> = {};
    scrollTop = 0;
    clientTop = 0;
    textContent = "";
    innerHTML = "";
    open = false;
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    contains() { return false; }
    querySelectorAll() { return this.children.flatMap(child => child.children); }
    querySelector(selector: string) {
      const section = /data-section-index="(\d+)"/.exec(selector)?.[1];
      return this.children.find(child => String(child.dataset.sectionIndex) === section);
    }
    getBoundingClientRect() {
      return { top: this === reader ? 0 : Number(this.dataset.sectionIndex ?? 0) * 100 - reader.scrollTop };
    }
    setAttribute() {}
    removeAttribute() {}
    showModal() { this.open = true; }
  }
  const reader = new Element();
  const elements = new Map([["#archive-document", reader]]);
  const querySelector = (id: string) => {
    const element = elements.get(id) ?? new Element();
    elements.set(id, element);
    return element;
  };
  const text = await readFile(new URL("../../src/workbench/public/archive/view.mjs", import.meta.url), "utf8");
  const createArchive = runInNewContext(`${text.replace(/^import .*;\n/gm, "").replace("export function createArchive", "function createArchive")}\ncreateArchive`, {
    document: { querySelector }, MarkdownIt, createDocumentMarkdown,
  });
  const sections = [
    { title: "第一段", text: "前文" },
    { title: "第二段", text: "<proposed_plan>\n## 第二段正文\n</proposed_plan>" },
  ];
  const requirements = { id: "mock-flow/requirements", kind: "requirements", version: 1, upstream: [], sections: [] };
  const historical = { id: "mock-flow/technology", kind: "technology", version: 1,
    upstream: [{ id: requirements.id, version: requirements.version }], sections };
  const current = { ...historical, version: 2 };
  const flow = { id: "mock-flow", title: "夹具", status: "ready",
    outputs: [{ artifacts: [requirements, current] }], planHistory: [historical] };
  const mounted: Array<{ artifact: typeof historical; section: (typeof sections)[number]; sectionIndex: number; node: Element }> = [];
  const archive = createArchive((_tag: string, _className = "", label = "") => {
    const element = new Element();
    element.textContent = label;
    return element;
  }, () => {}, () => false, (item: (typeof mounted)[number]) => {
    assert.ok(reader.children.includes(item.node));
    mounted.push(item);
  });
  const location = { flowId: flow.id, artifactId: historical.id, version: 1, sectionIndex: 1, offset: 25 };
  archive.show(flow, { ...location, version: 99 });
  assert.equal(archive.visible, false);
  archive.show(flow, location);
  assert.equal(reader.scrollTop, 125);
  assert.equal(mounted[1]?.artifact, historical);
  assert.equal(mounted[1]?.section, sections[1]);
  assert.match(mounted[1]?.node.innerHTML ?? "", /<h2>第二段正文<\/h2>/);
  assert.doesNotMatch(mounted[1]?.node.innerHTML ?? "", /proposed_plan/);
  archive.show(flow, { ...location, offset: 70 });
  assert.equal(reader.scrollTop, 170);
  assert.equal(mounted.length, 2);
});
