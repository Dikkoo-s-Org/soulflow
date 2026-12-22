const byId = id => document.getElementById(id);
const transcript = byId("transcript");
const title = byId("title");
const body = byId("body");
const generate = byId("generate");
const status = byId("status");
const receipt = byId("receipt");
const preview = byId("preview");
const storageKey = "souflow.content.article.v1";
let pending;

function show(id, text) {
  const node = byId(id);
  node.textContent = text;
  node.hidden = !text;
}

function restore() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (!saved) return;
    transcript.value = saved.transcript;
    title.value = saved.title;
    body.value = saved.body;
    byId("original").textContent = saved.original;
    show("note", saved.note);
    show("question", saved.question);
    status.textContent = saved.notice;
  } catch {
    byId("saved").textContent = "无法恢复暂存";
  }
}

function save() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({
      transcript: transcript.value, title: title.value, body: body.value,
      original: byId("original").textContent, note: byId("note").textContent,
      question: byId("question").textContent,
      // 刷新时旧页可能先收到网络中断，也可能直接销毁。两种情况都留下恢复提示。
      notice: pending ? "上次请求已中断，未自动重发。" : status.textContent,
    }));
    byId("saved").textContent = "已暂存到本标签页";
  } catch {
    byId("saved").textContent = "暂存失败，请及时导出";
  }
}

function article() {
  return [title.value.trim(), body.value.trim()].filter(Boolean).join("\n\n");
}

function update() {
  byId("count").textContent = transcript.value.length + " 字";
  byId("length").textContent = body.value.trim().length + " 字";
  byId("copy").disabled = byId("export").disabled = !article();
  byId("toggle").disabled = !article() && preview.hidden;
  generate.textContent = pending ? "正在成稿…" : article() ? "重新生成" : "生成初稿";
  generate.disabled = !!pending || !transcript.value.trim();
  byId("cancel").hidden = !pending;
  byId("reset").disabled = !!pending;
  transcript.readOnly = title.readOnly = body.readOnly = !!pending;
  document.querySelector("details").hidden = !byId("original").textContent;
  preview.querySelector("h3").textContent = title.value;
  preview.querySelector("h3").hidden = !title.value.trim();
  preview.querySelector("div").textContent = body.value;
}

function setPreview(enabled) {
  preview.hidden = !enabled;
  byId("editor").hidden = enabled;
  byId("toggle").textContent = enabled ? "返回编辑" : "手机预览";
  byId("toggle").setAttribute("aria-pressed", String(enabled));
}

byId("toggle").onclick = () => setPreview(preview.hidden);
for (const field of [transcript, title, body]) {
  field.oninput = () => {
    receipt.textContent = "";
    status.textContent = "";
    update();
    save();
  };
}

generate.onclick = async () => {
  const source = transcript.value;
  if (pending || !source.trim()) return;
  if (article() && !confirm("新稿生成成功后会替换当前文章，包含手动修改。继续吗？")) return;
  const controller = new AbortController();
  pending = controller;
  receipt.textContent = "";
  status.textContent = "正在用 Codex 整理口述，请保持本页打开。";
  update();
  save();
  try {
    const response = await fetch("/api/content/draft", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: source }), signal: controller.signal,
    });
    const result = await response.json();
    if (controller.signal.aborted) return;
    if (!response.ok) {
      status.textContent = result.error || "无法生成，请稍后再试。";
      return;
    }
    if (result.question) {
      show("question", result.question);
      status.textContent = "请在原话后补充说明，再生成。";
      transcript.focus();
      transcript.setSelectionRange(source.length, source.length);
      return;
    }
    if (!result.title || !result.body) throw Error();
    title.value = result.title;
    body.value = result.body;
    byId("original").textContent = source;
    show("note", result.note);
    show("question", "");
    setPreview(false);
    status.textContent = "初稿已生成，请核对原意和事实。";
    title.focus({ preventScroll: true });
    byId("article").scrollIntoView({ block: "nearest" });
  } catch {
    if (!controller.signal.aborted) status.textContent = "本次生成中断，原话和已有稿件已保留。";
  } finally {
    if (pending === controller) {
      pending = undefined;
      update();
      save();
    }
  }
};

byId("cancel").onclick = () => {
  pending?.abort();
  status.textContent = "已取消，本次未替换稿件。";
};

byId("reset").onclick = () => {
  if (pending || ((article() || transcript.value) && !confirm("新建会清空本页口述和文章，请先导出需要保留的内容。继续吗？"))) return;
  transcript.value = title.value = body.value = "";
  byId("original").textContent = receipt.textContent = status.textContent = "";
  show("note", "");
  show("question", "");
  setPreview(false);
  update();
  save();
  transcript.focus();
};

byId("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(article());
    receipt.textContent = "已复制标题和正文。";
  } catch {
    receipt.textContent = "浏览器未允许复制，可改用导出文章。";
  }
};

byId("export").onclick = () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([article()], { type: "text/plain;charset=utf-8" }));
  link.download = "文章草稿.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
};
// 旧页面可能从前进后退缓存直接恢复，此时同一标签页已经清空或换稿。
window.addEventListener("pagehide", () => {
  pending?.abort();
  pending = undefined;
});
window.addEventListener("pageshow", () => {
  restore();
  receipt.textContent = "";
  setPreview(false);
  update();
});
