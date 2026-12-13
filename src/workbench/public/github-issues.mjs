import { accountLabel, assignmentDetail } from "./account-assignment.mjs";
import { renderIssueUsage } from "./issue/usage.mjs";

const issueStates = { OPEN: "开放", CLOSED: "已关闭" };
const pullStates = { OPEN: "待合并", CLOSED: "已关闭", MERGED: "已合并" };
const ciStates = { NONE: "暂无检查", PENDING: "等待检查", EXPECTED: "等待检查", SUCCESS: "通过", FAILURE: "失败", ERROR: "异常" };

export function createGithubPanel(node, reportView) {
  const panel = document.querySelector("#github-dialog");
  const trigger = document.querySelector("#open-github");
  const claim = document.querySelector("#claim-github");
  const reload = document.querySelector("#refresh-github");
  const status = document.querySelector("#github-status");
  const error = document.querySelector("#github-error");
  const items = document.querySelector("#github-issues");
  const repo = document.querySelector("#github-repo");
  const mode = document.querySelector("#github-mode");
  const requestKey = "souflow.github.claimRequestId";
  const requestRepoKey = "souflow.github.claimRepository";
  let requestId = sessionStorage.getItem(requestKey);
  let requestRepo = requestId ? sessionStorage.getItem(requestRepoKey) : null;
  let displayedRepo;
  let canClaim = false;
  let pending = false;
  let generation = 0;
  let timer;
  let lastRendered;
  let stickyError = false;
  let selection;

  // 后端的诊断内容可能包含本机路径，界面只显示去除路径后的文本。
  function safeText(value) {
    return String(value ?? "").replace(/(?:[A-Za-z]:\\|(?<![:\w/])\/)[^\s，。；、]*/g, "[本机路径]");
  }

  function link(url, label) {
    const text = safeText(label);
    try {
      const target = new URL(url);
      if (target.protocol === "https:" && target.hostname === "github.com" && !target.username && !target.password && !target.port) {
        const anchor = node("a", "", text);
        anchor.href = target.href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        return anchor;
      }
    } catch { /* 无效链接仅显示文本。 */ }
    return node("span", "", text);
  }

  function dependencyList(wait, repository) {
    const details = node("div", "github-meta");
    const list = node("ul");
    for (const dependency of wait.upstream) {
      const item = node("li");
      item.dataset.dependency = dependency.id;
      item.append(link(`https://github.com/${repository}/issues/${dependency.issue}`, `上游 Issue #${dependency.issue}`));
      item.append(node("p", "", dependency.paths.length ? `批准交接路径：${dependency.paths.map(safeText).join("、")}`
        : "批准记录未列出该上游的交接路径。"));
      const pull = dependency.pull;
      if (pull) {
        const state = pull.state === "MERGED" ? (pull.mergeCommit ? "已合并" : "已合并，合并提交待核对")
          : pull.state === "OPEN" ? "尚未合并" : pull.state === "CLOSED" ? "已关闭，尚未合并" : "合并状态待核对";
        const receipt = node("p");
        receipt.append(link(pull.url, `指定 PR #${pull.number} · ${state}`));
        item.append(receipt);
      } else {
        item.append(node("p", "", dependency.upstreamKnown ? "尚无指定 PR 发布回执。"
          : "缺少同批上游交付记录，暂无法核对指定 PR。"));
      }
      list.append(item);
    }
    details.append(list);
    if (wait.upstream.every(({ pull }) => pull?.state === "MERGED" && pull.mergeCommit)) {
      const progress = wait.phase === "checkingSources" ? "正在核对批准的源码交接。"
        : wait.phase === "waitingDevice" ? "正在等待可用的授权设备。" : "等待工作台继续推进。";
      details.append(node("p", "", `上游指定 PR 均已合并。${progress}`));
    }
    return details;
  }

  function handoffReleaseDetails(release, repository) {
    const details = node("section", "github-meta");
    const released = new Date(release.releasedAt);
    const time = Number.isFinite(released.getTime())
      ? node("time", "", released.toLocaleString("zh-CN")) : node("span", "", "待核对");
    if (time.tagName === "TIME") time.dateTime = released.toISOString();
    const timestamp = node("p", "", "源码交接放行 · ");
    timestamp.append(time);
    details.append(timestamp, node("p", "", `放行标识：${safeText(release.id)}`),
      node("p", "", `批准计划 v${safeText(release.planVersion)} · 执行提交：${safeText(release.executionRevision)}`));
    const upstream = node("ul");
    for (const { issue, pull, mergeCommit } of release.upstream) {
      const item = node("li");
      item.append(link(`https://github.com/${repository}/pull/${pull}`, `上游 #${issue} · 指定 PR #${pull}`),
        node("p", "", `合并提交：${safeText(mergeCommit)}`));
      upstream.append(item);
    }
    details.append(upstream);
    return details;
  }

  function render(snapshot) {
    displayedRepo = snapshot.repo;
    canClaim = !selection && snapshot.canClaim === true;
    claim.hidden = !!selection || snapshot.conversationEnabled === true;
    const claimStatus = selection ? "" : snapshot.conversationEnabled ? "从对话提交需求，在待决策授权工单。"
      : canClaim ? "可领取下一张工单。" : "当前成员没有领取权限。";
    repo.textContent = safeText(snapshot.repo);
    mode.textContent = selection ? "仅显示此对话已发布的工单。"
      : snapshot.deliveryEnabled ? "领取计划内的 Issue 后，本机 Codex 在独立工作区开发并开草稿 PR。CI 与合并状态自动同步。"
        : "领取后将在本机启动 Codex 只读核验。GitHub 数据可手动同步。";
    const visibleIssues = selection ? snapshot.items.filter(issue => snapshot.repo.toLowerCase() === selection.repo
      && selection.numbers.has(issue.number)) : snapshot.items;
    const key = JSON.stringify(visibleIssues);
    if (key === lastRendered) {
      status.textContent = claimStatus;
      return;
    }
    lastRendered = key;
    const focused = items.contains(document.activeElement) ? document.activeElement : undefined;
    const focusedLink = focused?.href;
    const focusedDependency = focused?.closest("[data-dependency]")?.dataset.dependency;
    const focusedUsage = focused?.closest("[data-issue-usage]")?.dataset.issueUsage;
    const expandedUsage = new Set([...items.querySelectorAll("[data-issue-usage][open]")].map(entry => entry.dataset.issueUsage));
    const rows = visibleIssues.map(issue => {
      const row = node("li", "github-issue");
      const title = node("h3");
      title.append(link(issue.url, `#${issue.number} · ${issue.title}`));
      row.append(title, node("p", "github-meta", `状态：${safeText(issueStates[issue.state] ?? issue.state)} · GitHub 负责人：${safeText(issue.assignees.join("、") || "未分配")}`));
      row.append(node("p", "", `${issue.mode === "delivery" ? "交付进度" : "本机 Codex"}：${safeText(issue.progress)}`));
      if (issue.failureMessage) row.append(node("p", "github-meta", `最近失败：${safeText(issue.failureMessage)}`));
      if (issue.failureEvidence) {
        const evidence = node("details", "github-meta");
        evidence.append(node("summary", "", safeText(issue.failureEvidence.summary)));
        if (issue.failureEvidence.diagnostics?.length) {
          const lines = node("pre");
          lines.textContent = issue.failureEvidence.diagnostics.map(safeText).join("\n");
          evidence.append(lines);
        }
        if (issue.failureEvidence.candidateDigest) {
          evidence.append(node("p", "", `已保存候选摘要：${safeText(issue.failureEvidence.candidateDigest)}`));
          if (issue.failureEvidence.candidateFiles?.length) {
            evidence.append(node("p", "", `候选文件：${issue.failureEvidence.candidateFiles.map(file => safeText(file.path)).join("、")}`));
          }
        }
        row.append(evidence);
      }
      if (issue.tokenUsage) row.append(renderIssueUsage(node, issue, expandedUsage.has(String(issue.number))));
      if (issue.retryCount) row.append(node("p", "github-meta",
        `已安排 ${issue.retryCount} 次重试`));
      if (selection && issue.dependencyWait) row.append(dependencyList(issue.dependencyWait, snapshot.repo));
      else if (issue.dependsOn?.length) row.append(node("p", "github-meta", `上游：${issue.dependsOn.map(number => `#${number}`).join("、")}`));
      if (selection && issue.handoffRelease) row.append(handoffReleaseDetails(issue.handoffRelease, snapshot.repo));
      else if (selection && issue.handoffReleasePending && !issue.dependencyWait) row.append(node("p", "github-meta", "放行待核对"));
      if (/^feat\/\d+-[a-f0-9]{12}$/.test(issue.target?.branch ?? "")) {
        row.append(node("p", "github-meta", `分支：${issue.target.branch}`));
        if (issue.progress === "待核对") {
          row.append(node("p", "github-meta", "请先刷新工单状态，核对原分支及关联 PR，不要重复发起发布。"));
        }
      }
      if (issue.progress === "正在核对续修发布") {
        row.append(node("p", "github-meta", "已有 PR 与 CI 可能属于上次提交，不能据此认定本次续修已通过。请刷新后核对最新提交及其 CI。"));
      }
      if (issue.claimedBy) row.append(node("p", "github-meta", `本地实施成员：${safeText(issue.claimedBy)}`));
      if (issue.accountAssignment) row.append(node("p", "github-meta",
        `Codex ${accountLabel(issue)} · ${assignmentDetail(issue.accountAssignment)}`));
      if (Number.isFinite(issue.syncedAt) && Number.isFinite(new Date(issue.syncedAt).getTime())) {
        row.append(node("p", "github-meta", `GitHub 同步于：${new Date(issue.syncedAt).toLocaleString("zh-CN")}`));
      }
      if (typeof issue.sessionId === "string" && /^[\w-]+$/.test(issue.sessionId)) {
        row.append(node("p", "github-meta", `会话：…${issue.sessionId.slice(-8)}`));
      }
      const pulls = node("p", "github-meta");
      pulls.append(document.createTextNode("关联 PR："));
      if (!issue.pulls.length) pulls.append(document.createTextNode(issue.claimedBy ? "暂无" : "认领后核对"));
      issue.pulls.forEach((pull, index) => {
        if (index) pulls.append(document.createTextNode(" · "));
        const state = pull.draft && pull.state === "OPEN" ? "草稿" : pullStates[pull.state] ?? pull.state;
        pulls.append(link(pull.url, `#${pull.number} · ${state}${pull.ci ? ` · CI ${ciStates[pull.ci] ?? pull.ci}` : ""}`));
        if (pull.mergeCommit) pulls.append(document.createTextNode(` · 合并 ${safeText(pull.mergeCommit.slice(0, 7))}`));
      });
      row.append(pulls);
      if (issue.report) {
        const details = node("details");
        details.append(node("summary", "", "查看核验清单"), node("p", "github-meta", safeText(issue.report)));
        row.append(details);
      }
      return row;
    });
    items.replaceChildren(...rows);
    if (focusedLink) [...items.querySelectorAll("a")].find(anchor => anchor.href === focusedLink
      && anchor.closest("[data-dependency]")?.dataset.dependency === focusedDependency)?.focus();
    if (focusedUsage) [...items.querySelectorAll("[data-issue-usage]")].find(entry =>
      entry.dataset.issueUsage === focusedUsage)?.querySelector("summary")?.focus();
    if (!rows.length) items.append(node("li", "github-meta", selection ? "这批工单暂无工作台记录。" : "暂无工单。"));
    status.textContent = claimStatus;
  }

  const projectTimeout = Number(document.querySelector('meta[name="souflow-project-candidates-timeout"]')?.content);
  const projectPath = "/api/github/project-candidates";
  const memberHeader = "X-Souflow-Member";
  let projectIdentity;
  let projectRequest;

  function projectView() {
    return projectTimeout > 0 && !selection;
  }

  function renderProjects(projects) {
    mode.textContent = "各仓库的未分配工单候选";
    status.textContent = "";
    const groups = projects.map(project => {
      const group = node("li", "github-issue");
      group.append(node("h3", "", safeText(project.repo)));
      if (!project.ok) {
        const message = project.error === "timeout" ? "读取超时，可刷新重试。" : "读取失败，可刷新重试。";
        group.append(node("p", "github-meta", message));
      } else if (!project.candidates.length) {
        group.append(node("p", "github-meta", "暂无候选工单。"));
      } else {
        const list = node("ul", "github-issues");
        for (const issue of project.candidates) {
          const row = node("li");
          row.dataset.issueKey = `${project.repo}#${issue.number}`;
          row.append(link(issue.url, `#${issue.number} · ${issue.title}`));
          list.append(row);
        }
        group.append(list);
      }
      return group;
    });
    items.replaceChildren(...groups);
    if (!groups.length) items.append(node("li", "github-meta", "暂无获准读取的项目。"));
  }

  async function readProjectMember(signal) {
    const response = await fetch(projectPath, { method: "HEAD", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    const identity = response.headers.get(memberHeader);
    if (!response.ok || !identity) throw new Error("请以 souflow 成员身份登录后刷新工单。");
    return identity;
  }

  async function loadProjects(action) {
    if (projectRequest || action === "claim") return;
    clearTimeout(timer);
    const request = new AbortController();
    projectRequest = request;
    const revision = generation;
    const current = () => revision === generation && panel.open;
    reload.disabled = true;
    if (action !== "poll") {
      items.replaceChildren();
      error.hidden = true;
      status.textContent = "正在读取工单…";
    }
    try {
      if (action === "poll") {
        const identity = await readProjectMember(request.signal);
        if (current() && identity !== projectIdentity) {
          clearView();
          void load("read");
        }
        return;
      }
      const response = await fetch(projectPath, {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(projectTimeout + 5000)]),
      });
      if (response.status === 401 || response.status === 403) throw new Error("请以 souflow 成员身份登录后刷新工单。");
      if (!response.ok) throw new Error("候选工单读取失败，请刷新重试。");
      const result = await response.json();
      if (!current()) return;
      const identity = await readProjectMember(request.signal);
      if (!current()) return;
      if (identity !== response.headers.get(memberHeader)) throw new Error("成员身份已变化，请刷新工单。");
      projectIdentity = identity;
      renderProjects(result.projects);
    } catch (problem) {
      if (current()) {
        projectIdentity = undefined;
        items.replaceChildren();
        status.textContent = "候选工单暂不可查看。";
        error.textContent = problem instanceof TypeError || problem.name === "TimeoutError" ? "请求未完成，请重试。" : safeText(problem.message);
        error.hidden = false;
      }
    } finally {
      if (projectRequest === request) {
        projectRequest = undefined;
        reload.disabled = false;
        if (current() && projectIdentity) timer = setTimeout(() => void load("poll"), 2000);
      }
    }
  }

  async function load(action) {
    if (projectView()) return loadProjects(action);
    if (pending) return;
    clearTimeout(timer);
    pending = true;
    claim.disabled = true;
    reload.disabled = true;
    if (action !== "poll") { error.hidden = true; stickyError = false; }
    if (action !== "poll") status.textContent = action === "claim" ? "正在领取工单…" : "正在读取工单…";
    const revision = generation;
    try {
      if (action === "claim" && !requestId) {
        requestRepo = displayedRepo;
        requestId = crypto.randomUUID();
        if (requestRepo) sessionStorage.setItem(requestRepoKey, requestRepo);
        sessionStorage.setItem(requestKey, requestId);
      }
      const isRead = action === "read" || action === "poll";
      const options = isRead ? { signal: AbortSignal.timeout(5000) } : {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "claim" ? { requestId, ...(requestRepo ? { repo: requestRepo } : {}) } : {}),
        signal: AbortSignal.timeout(60_000),
      };
      const path = isRead ? "/api/github/issues" : `/api/github/issues/${action}`;
      const query = isRead && selection ? `?repo=${encodeURIComponent(selection.repo)}` : "";
      const response = await fetch(`${path}${query}`, options);
      const result = await response.json();
      if (!response.ok) throw new Error(safeText(result.error || "请求失败，请重试。"));
      if (action === "claim") {
        requestId = undefined;
        requestRepo = null;
        sessionStorage.removeItem(requestKey);
        sessionStorage.removeItem(requestRepoKey);
      }
      if (revision === generation && panel.open) {
        if (!stickyError) error.hidden = true;
        render(result);
      }
    } catch (problem) {
      if (revision === generation && panel.open) {
        status.textContent = action === "claim" ? "领取结果未确认；可重试以核对结果。" : "读取失败，列表可能不是最新状态。";
        if (action !== "poll" || error.hidden) {
          error.textContent = problem instanceof TypeError || problem.name === "TimeoutError" ? "请求未完成，请重试。" : safeText(problem.message);
          error.hidden = false;
          stickyError = action !== "poll";
        }
      }
    } finally {
      pending = false;
      claim.disabled = !canClaim;
      reload.disabled = false;
      if (revision !== generation && panel.open) void load("read");
      else if (panel.open) timer = setTimeout(() => void load("poll"), 2000);
    }
  }

  function clearView() {
    generation += 1;
    projectRequest?.abort();
    projectRequest = undefined;
    projectIdentity = undefined;
    clearTimeout(timer);
    lastRendered = undefined;
    displayedRepo = undefined;
    canClaim = false;
    claim.hidden = true;
    claim.disabled = true;
    reload.disabled = true;
    error.hidden = true;
    error.textContent = "";
    stickyError = false;
    items.replaceChildren();
    repo.textContent = "";
    mode.textContent = "";
    status.textContent = "";
  }

  function show(scope) {
    clearView();
    selection = scope;
    reload.textContent = selection || projectView() ? "刷新工单状态" : "同步 GitHub";
    status.textContent = "正在读取工单…";
    panel.showModal();
    reportView();
    void load("read");
  }

  if (projectTimeout > 0) {
    const memberLabel = document.querySelector("#member-label");
    const labelText = () => memberLabel.hidden ? "" : memberLabel.textContent;
    let previousLabel = labelText();
    new MutationObserver(() => {
      const label = labelText();
      if (label === previousLabel) return;
      previousLabel = label;
      if (!panel.open || !projectView()) return;
      clearView();
      void load("read");
    }).observe(memberLabel, { childList: true, subtree: true, characterData: true, attributeFilter: ["hidden"] });
    window.addEventListener("pagehide", () => { if (panel.open && projectView()) clearView(); });
    window.addEventListener("pageshow", event => { if (event.persisted && panel.open && projectView()) void load("read"); });
  }

  trigger.addEventListener("click", () => show());
  document.querySelector("#close-github").addEventListener("click", () => panel.close());
  panel.addEventListener("close", () => {
    if (projectView()) clearView();
    else {
      generation += 1;
      clearTimeout(timer);
    }
    reportView();
  });
  claim.addEventListener("click", () => void load("claim"));
  reload.addEventListener("click", () => void load(selection || projectView() ? "read" : "refresh"));
  return {
    get visible() { return panel.open; },
    get available() { return !trigger.hidden; },
    showIssues(repository, numbers) { show({ repo: repository.toLowerCase(), numbers: new Set(numbers) }); },
    setAvailable(visible) {
      trigger.hidden = !visible;
      if (visible) return;
      selection = undefined;
      clearView();
      if (panel.open) panel.close();
    },
  };
}
