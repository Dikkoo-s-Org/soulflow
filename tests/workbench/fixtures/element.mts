export function element() {
  return {
    open: false, hidden: false, textContent: "", dataset: {}, children: [] as unknown[],
    append(...children: unknown[]) { this.children.push(...children); },
    replaceChildren(...children: unknown[]) { this.children = children; },
    showModal() { this.open = true; }, close() { this.open = false; },
    querySelector() { return element(); }, querySelectorAll() { return []; },
    after() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {},
  };
}
