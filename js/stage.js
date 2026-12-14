// Cadenza · stage — the session view: programme (sidebar) · score (timeline) · mixer (inspector).
import { h, $, swap, clear, uid, fmtTime, fmtAgo, fmtTokens, fmtNum, fmtDur, store, toast, confirmDlg, modal, debounce, copy, jsonBlock, baseName } from "./util.js";
import { app, cmd, titleOf, projectLabel, dirOf, rememberDir, setCurrent, refreshSessions, refreshPresets, refreshProviders, scheduleRefresh, watchSession, unwatchSession, markLocal, phaseOf, runtimeText, seedRowFromSnapshot, setShowArchived, isArchived as isArchivedInModel, markArchived as markArchivedInModel } from "./model.js";
import { bobDelay, applyBob, onBob } from "./beat.js";
import { Timeline } from "./timeline.js";
import { cueCard, hydrate } from "./approvals.js";
import { renderBlock } from "./blocks.js";
import { projectKeyOf } from "./core.js";
import { mixer } from "./mixer.js";
import { mark, tag, spin } from "./watchdog.js";

const S = {
  root: null,
  side: null, list: null, filter: { terms: [], raw: "" }, archInput: null,
  runTimer: 0, runtimeNodes: new Map(),
  head: null, tlRoot: null, cues: null, composer: null, input: null, perf: null,
  mixRoot: null,
  tl: null, tlId: null, snap: null, topic: null, perfTimer: 0, retryNote: null,
  // 头部**已经画出去**的那份签名（见 `headSignature`）。换掉 head DOM 的地方都必须把它清空，
  // 否则下一次「内容没变」的判断会拿旧签名放行，屏幕上留下的是骨架 / 空白。
  headSig: "",
  // 归档那一份归 model 管（拉取与对账都在它那里，见 `refreshSessions`）；节目单只读它决定画不画。
  archived: app.archived,
  collapsed: new Set(store.get("collapsedProjects", [])),
  // 子会话的折叠：按父 id 记（父子关系来自 /sessions 快照，本机记住「我收起了谁」）。
  collapsedParents: new Set(store.get("collapsedParents", [])),
  // 头部那个子会话面板：按会话记，纯内存——它是「此刻我在看谁的子树」，不是一条偏好。
  kidsOpen: new Set(),
  // 手机上「一屏一件事」的当前屏（`session` / `list` / `mixer` / `about`）。
  // ⚠️ 这里只存**名字**，怎么摆由 CSS 按宽度决定（≤760 整屏、≤1080 抽屉）。
  screen: "session",
};

/**
 * 手机上「一屏一件事」：`session`（会话）· `list`（节目单）· `mixer`（调音台）· `about`（概览）。
 * ⚠️ 布局判据仍在 CSS（`≤760` 用小路由的整屏，`761–1080` 用调音台抽屉），这里只往根上挂
 * `data-screen` 与 `drawer-mix` 两样东西——一个状态只在这一处写。
 * 二级屏的入口都走 `bus.emit("screen", …)`：hash 只由 `app.js` 写，返回键的栈才只有一个主人。
 */
export function setStageScreen(name) {
  S.screen = SCREENS.includes(name) ? name : "session";
  if (!S.root) return;
  S.root.dataset.screen = S.screen;
  S.root.classList.toggle("drawer-mix", S.screen === "mixer");
  if (S.screen === "about") renderAbout();
}

const SCREENS = ["session", "list", "mixer", "about"];
const goScreen = (name, push = true) => app.bus.emit("screen", { name, push });

export function mountStage(root) {
  S.root = root;
  root.classList.add("stage");
  S.list = h("div.prog-list", { role: "tree", "aria-label": "会话" });
  const search = h("input.inp.prog-search", { type: "search", placeholder: "筛选：title:… project:… status:waiting", "aria-label": "筛选会话", title: "支持 title:、id:、project:、status:（running/waiting/idle）；词之间按 AND 匹配，引号可包含空格" });
  search.addEventListener("input", debounce(() => { S.filter = parseSessionFilter(search.value); renderList(); }, 80));
  const archInput = h("input", { type: "checkbox", checked: app.showArchived, onchange: (e) => { setShowArchived(e.target.checked); } });
  S.archInput = archInput;
  // ⚠️ 勾上才去拉归档那份（`GET /sessions/archived`）：核心换了拉法之后，归档会话不在
  // `/sessions` 里，本地过滤再怎么对也画不出来——得先去拿。
  const arch = h("label.check.prog-arch", { title: "归档会话不在 GET /sessions 里：勾上才按需拉一次 GET /sessions/archived" }, archInput, "显示已归档");
  S.side = h("aside.programme", { "aria-label": "节目单" },
    h("div.prog-h",
      h("div", h("div.eyebrow", "Programme"), h("h2", "节目单")),
      h("button.btn.btn-primary.btn-sm", { type: "button", onclick: () => newSessionDialog(), "aria-keyshortcuts": "Alt+N" }, "+ 新乐章")),
    search, S.list, h("div.prog-f", arch));

  S.head = h("header.score-h");
  S.about = h("section.about", { "aria-label": "概览" });
  S.tlRoot = h("div.score-scroll", { tabindex: "-1" });
  S.cues = h("div.cues", { "aria-live": "polite" });
  S.perf = h("div.perf", { hidden: true, role: "status" });
  S.input = h("textarea.composer-inp", { rows: 1, placeholder: "写下下一句…  Enter 发送 · Shift+Enter 换行", "aria-label": "消息" });
  // 手机上那些键盘说法不成立（回车是换行、发送靠按钮）：窄到一栏时就只说「写下下一句」。
  const narrowQ = matchMedia("(max-width: 760px)");
  const ph = () => (narrowQ.matches ? "写下下一句…" : "写下下一句…  Enter 发送 · Shift+Enter 换行");
  S.input.placeholder = ph();
  narrowQ.addEventListener("change", () => { S.input.placeholder = ph(); });
  S.input.addEventListener("input", () => { autosize(); saveDraft(); });
  S.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  S.sendBtn = h("button.btn.btn-primary.composer-send", { type: "button", onclick: () => send(), "aria-label": "发送" }, "发送 ↵");
  S.stopBtn = h("button.btn.btn-danger.composer-stop", { type: "button", onclick: () => interrupt(), hidden: true, "aria-label": "中断" }, "■ 中断");
  S.qInfo = h("span.composer-q.dim");

  // ---- 附件（图片）----
  //
  // ⚠️ 核心那边是**两步**（`03` §9.1）：先 `POST /files` 把字节放进库、拿到 `ref`，
  // 再在 `session.send` 里发一个 `{kind:"image", sha256: ref, mediaType}`。头**不发明**
  // 第三种形状——核心的入口校验只认「地址在库里」的那种图片块。
  S.files = [];                                   // { id, file, type, url }
  S.filesRow = h("div.composer-files", { hidden: true });
  S.fileInput = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  S.fileInput.addEventListener("change", () => { addFiles([...S.fileInput.files]); S.fileInput.value = ""; });
  S.attachBtn = h("button.btn.btn-ghost.btn-sm.composer-attach", {
    type: "button", title: "加一张图（也可以直接粘贴 / 拖进来）", onclick: () => S.fileInput.click(),
    "aria-label": "添加图片",
  }, "＋ 图");

  // 粘贴：剪贴板里是图就直接吃下来（`⌘V` 一张截图是这个界面最常用的入口）。
  S.input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });

  // 拖放：整块输入区当投放目标。
  S.composer = h("div.composer");
  S.composer.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault(); S.composer.classList.add("dropping");
  });
  S.composer.addEventListener("dragleave", () => S.composer.classList.remove("dropping"));
  S.composer.addEventListener("drop", (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault(); S.composer.classList.remove("dropping"); addFiles(files);
  });

  S.composer.append(h("div.composer-box",
    S.filesRow,
    S.input,
    h("div.composer-actions", S.qInfo, h("span.sp"), S.attachBtn, S.stopBtn, S.sendBtn),
    S.fileInput));

  const center = h("section.score", { "aria-label": "总谱" }, S.head, S.tlRoot, S.perf, S.cues, S.composer);
  S.mixRoot = h("aside.mixer", { "aria-label": "调音台" });
  // 抽屉的遮罩：只在 761–1080 的调音台抽屉后面露出来（CSS 管），点它就收回会话屏。
  S.scrim = h("div.scrim", { "aria-hidden": "true", onclick: () => goScreen("session", false) });
  root.replaceChildren(S.side, center, S.mixRoot, S.about, S.scrim);
  // Esc 回会话屏（桌面窄窗口顺手；手机没这个键）
  addEventListener("keydown", (e) => { if (e.key === "Escape" && S.screen !== "session") { e.preventDefault(); goScreen("session", false); } });
  mixer.mount(S.mixRoot);

  // One source: every status-bearing piece of the stage redraws from the shared row.
  // 行变了 ⇒ 整块重画。**合并到一帧**：一次运行里 `session.phase` / `step.begin` / `step.end` /
  // `approval.*` 会连着来（核心每步就发好几条），每条都同步重画一遍节目单 + 头部 + 概览
  // 是白算——而且头部整块换掉会顺手扔掉焦点与 hover。
  // ⚠️ 只合并这两条**广播**；`open()` 那些直接调用仍然同步（点一行必须立刻见到头部）。
  app.bus.on("sessions", () => queueRows(false));
  app.bus.on("approvals", () => queueRows(true));
  // 任务表变了（拉到了新清单 / 有任务起落）⇒ 标题栏那个 chip 得跟着变，别等下一次 onRows。
  app.bus.on("jobs", () => { if (app.current && S.snap) renderHead(); });
  app.bus.on("current", (id) => open(id));
  app.core.on("event", onEvent);
  app.core.on("resync", (topic) => { if (topic === S.topic) reopen(); });
  app.core.on("reconnected", () => { if (app.current) reopen(); });
  renderList();
  renderIdle();

  // 节拍：写进 CSS 变量，改的时候重画一次（负延迟会跟着新周期重新对齐）
  applyBob();
  onBob(() => renderList());
  S.runTimer = setInterval(tickRuntime, 1000);
  tickRuntime();
}

// ---------------- programme (sidebar) ----------------
function parseSessionFilter(value) {
  const tokens = String(value).match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const fields = new Set(["title", "id", "project", "status", "parent", "turn"]);
  const terms = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const colon = token.indexOf(":");
    const key = colon > 0 ? token.slice(0, colon).toLowerCase() : "";
    let raw = colon > 0 ? token.slice(colon + 1) : token;
    let val;
    if (raw.startsWith('"')) {
      raw = raw.slice(1);
      if (raw.endsWith('"')) raw = raw.slice(0, -1);
      else {
        const next = tokens[++i];
        if (next) raw += " " + next.replace(/"$/g, "");
      }
      val = raw;
    } else val = raw.replace(/"$/g, "");
    if (val) terms.push({ key: fields.has(key) ? key : "", val: val.toLowerCase() });
  }
  return { raw: String(value), terms };
}
function escapeFilterRegExp(value) { return value.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&"); }

// phase（model.js 派生的四态）而不是协议 status：每步之间核心会落回 Idle，照着画会一跳一跳。
// 顶栏那几格（js/runstate.js）读同一张表：相位只有一个说法。
export const STATUS = {
  generating: { cls: "gen", label: "谱曲", glyph: "♩" },
  tools: { cls: "tool", label: "排练", glyph: "♩" },
  waiting: { cls: "wait", label: "候场", glyph: "𝄐" },
  idle: { cls: "idle", label: "休止", glyph: "𝄽" },
};

// 节目单以稳定 key 协调 DOM；普通状态更新会保留行和行内按钮，避免 hover 目标被移除。
const rowSig = (r) => [
  // ⚠️ `unreadable` 那一格**必须在签名里**：从「读不出来」变成读得出来时，`phaseOf` 两面
  // 都是 `idle`、`title` 两面都可能同形（都是 null）⇒ 少了它，那一行会一直停在旧画法。
  r.unreadable || "", phaseOf(r.sessionId), r.title, r.parentSessionId, app.sessions.get(r.parentSessionId)?.title, r.turn,
  r.retry ? r.retry.attempt + "/" + r.retry.max + "/" + r.retry.reason : "",
  r.doneAt || 0, r.lastError ? r.lastError.at : 0, r.active ? 1 : 0,
  r.goal && r.goal.active ? 1 : 0, S.archived.has(r.sessionId) ? 1 : 0,
  r.sessionId === app.current ? 1 : 0,
].join("|");

function rowNode(r, depth = 0, orphan = false, kids = { count: 0, drawable: 0, open: true, waiting: 0, running: 0 }) {
  const cache = S.rowNodes || (S.rowNodes = new Map());
  const sig = rowSig(r) + "|" + depth + "|" + (orphan ? 1 : 0) + "|" + kids.count + "|" + kids.drawable + "|" + (kids.open ? 1 : 0) + "|" + kids.waiting + "|" + kids.running + "|" + (S.filter.terms.length ? 1 : 0);
  let entry = cache.get(r.sessionId);
  if (!entry) {
    const li = sessionRow(r, depth, orphan, kids);
    entry = { li, sig };
    cache.set(r.sessionId, entry);
  } else if (entry.sig !== sig) {
    updateSessionRow(entry.li, r, depth, orphan, kids);
    entry.sig = sig;
  }
  return entry.li;
}

function syncChildren(parent, desired) {
  const keep = new Set(desired);
  for (const node of [...parent.children]) if (!keep.has(node)) node.remove();
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const at = parent.children[i] || null;
    if (node !== at) parent.insertBefore(node, at);
  }
}

function renderList() {
  if (!S.list) return;
  mark("list");
  // 开关可能被 model 拨回去（拉归档失败时），这里的勾子跟着对账，别让控件与事实不一致。
  if (S.archInput && S.archInput.checked !== !!app.showArchived) S.archInput.checked = !!app.showArchived;
  const groups = new Map();
  for (const pk of app.projects.keys()) groups.set(pk, []);
  for (const r of app.sessions.values()) {
    if (!groups.has(r.projectKey)) groups.set(r.projectKey, []);
    groups.get(r.projectKey).push(r);
  }
  const f = S.filter;
  const filtering = f.terms.length > 0;
  const wantedGroups = [];
  let groupsShown = 0;
  const pks = [...groups.keys()].sort((a, b) => (a === app.homePk ? -1 : b === app.homePk ? 1 : projectLabel(a).localeCompare(projectLabel(b))));
  for (const pk of pks) {
    const allRows = groups.get(pk);
    const byId = new Map(allRows.map((r) => [r.sessionId, r]));
    const children = new Map();
    for (const r of allRows) {
      const parentId = r.parentSessionId && byId.has(r.parentSessionId) ? r.parentSessionId : null;
      const list = children.get(parentId) || [];
      list.push(r);
      children.set(parentId, list);
    }
    const matches = (r) => !f.terms.length || f.terms.every(({ key, val }) => {
      const ph = phaseOf(r.sessionId);
      const values = {
        title: r.title || "", id: r.sessionId, project: projectLabel(pk),
        status: ph === "waiting" ? "waiting ask" : ph === "generating" || ph === "tools" ? "running active" : "idle",
        parent: r.parentSessionId || "", turn: String(r.turn ?? ""),
      };
      const text = key ? String(values[key] ?? "").toLowerCase() : [r.title, r.sessionId, projectLabel(pk), r.parentSessionId, ph, r.turn].join(" ").toLowerCase();
      return val.includes("*") ? new RegExp("^" + val.split("*").map(escapeFilterRegExp).join(".*") + "$", "i").test(text) : text.includes(val);
    });
    const baseVisible = (r) => (app.showArchived || !S.archived.has(r.sessionId) || r.sessionId === app.current) && matches(r);
    const included = new Set(allRows.filter(baseVisible).map((r) => r.sessionId));
    const matching = new Set(allRows.filter(matches).map((r) => r.sessionId));
    // Search results keep their ancestor chain visible as context, including archived parents.
    // ⚠️ **这里必须有 `seen`**（2026-11-15）：父子关系是核心给的，一旦 A→B→A 这种环出现，
    // 这个 `while` 就再也不返回——而它跑在「节目单重画」里，也就是**任何一条 sessions 事件**
    // 都会经过的地方：表现就是整页卡死、Worker 的心跳停、CSS 动画照动。
    // 同一处另一个祖先遍历（下面 `openChain`）本来就有 `!openChain.has(p)` 这道闸，
    // 只有这一个漏了。环不是我们该假设不会发生的事——`subtreeOf` 早就写了「环用 seen 挡」。
    if (filtering) for (const id of matching) {
      const seenChain = new Set([id]);
      let parent = byId.get(id)?.parentSessionId;
      while (parent && byId.has(parent) && !seenChain.has(parent)) {
        spin("S:filterChain", seenChain.size);
        seenChain.add(parent);
        included.add(parent);
        parent = byId.get(parent).parentSessionId;
      }
    }
    const ordered = [];
    const visited = new Set();
    // 折叠判据只有一处：筛选时一律展开（把搜到的行藏起来会让筛选看起来坏了），
    // 当前打开的那一条的祖先链也一律展开（否则打开子会话时它会从列表里凭空消失）。
    const openChain = new Set();
    if (app.current && byId.has(app.current)) {
      let p = byId.get(app.current).parentSessionId;
      while (p && byId.has(p) && !openChain.has(p)) { openChain.add(p); p = byId.get(p).parentSessionId; }
    }
    const expanded = (id) => filtering || openChain.has(id) || !S.collapsedParents.has(id);
    // 收起的父行：整棵子树不画，但**要标成已归位**——否则下面「孤儿/环」那一遍
    // 会把它们当成没画过、以顶层身份再冒出来一次。
    const skipSubtree = (r) => {
      if (visited.has(r.sessionId)) return;
      visited.add(r.sessionId);
      for (const child of children.get(r.sessionId) || []) skipSubtree(child);
    };
    // 收起时把子树里「在等你 / 在跑」的条数汇总到父行上：收起不等于失明，
    // 而那两件事正是收起之后最容易被漏掉的（核心的浮动行里也只有子会话状态）。
    const hiddenStats = (id) => {
      let waiting = 0, running = 0;
      const seen = new Set([id]);
      const stack = [...(children.get(id) || [])];
      while (stack.length) {
        const n = stack.pop();
        spin("S:hiddenStats", seen.size);
        if (seen.has(n.sessionId)) continue;
        seen.add(n.sessionId);
        // 归档的不算：它们不会再跑、也不会再问（只可能留下一条过期的 ask）。
        if (S.archived.has(n.sessionId)) continue;
        if (n.ask) waiting++;
        const ph = phaseOf(n.sessionId);
        if (ph === "generating" || ph === "tools") running++;
        stack.push(...(children.get(n.sessionId) || []));
      }
      return { waiting, running };
    };
    const walk = (r, depth, orphan = false) => {
      if (visited.has(r.sessionId)) return;
      visited.add(r.sessionId);
      spin("S:walk", visited.size);
      const show = included.has(r.sessionId);
      const kids = children.get(r.sessionId) || [];
      const open = expanded(r.sessionId);
      if (show) {
        const hidden = open ? { waiting: 0, running: 0 } : hiddenStats(r.sessionId);
        // 两个数不是一回事：`count` 是**未归档**的子会话数（用户要的那个数），
        // `drawable` 是「此刻会被画出来的行数」——勾着「显示已归档」时它更大。
        // 开关按 `drawable` 出现（有行可收才给开关），数字按 `count` 报（归档的不占名额）。
        ordered.push({
          row: r, depth, orphan,
          kids: {
            count: kids.filter((k) => !S.archived.has(k.sessionId)).length,
            drawable: kids.filter((k) => included.has(k.sessionId)).length,
            open, ...hidden,
          },
        });
      }
      if (!open) { for (const child of kids) skipSubtree(child); return; }
      for (const child of kids) walk(child, depth + (show ? 1 : 0));
    };
    for (const r of children.get(null) || []) walk(r, 0);
    // Orphans and malformed cycles remain directly openable as standalone rows.
    for (const r of allRows) if (!visited.has(r.sessionId)) walk(r, 0, true);
    for (const item of ordered) {
      const parentId = item.row.parentSessionId;
      if (parentId && (!byId.has(parentId) || !ordered.some((x) => x.row.sessionId === parentId))) {
        item.depth = 0;
        item.orphan = true;
      }
    }
    // 项目头那三个计数按「这个项目里可见的会话」算，不按「此刻画出来的行」算：
    // 收起一个父行不该让「♪ 2 个在跑」跟着掉成 0（那正是收起时最需要看见的信息）。
    const visible = allRows.filter((r) => included.has(r.sessionId));
    // Nothing left to show means no header either: a workspace whose sessions are all archived
    // (and whose archived session is not the one currently open) disappears with its rows.
    if (!visible.length) continue;
    const open = !S.collapsed.has(pk) || !!f;
    const waits = visible.filter((r) => r.ask).length;
    const runs = visible.filter((r) => { const ph = phaseOf(r.sessionId); return ph === "generating" || ph === "tools"; }).length;
    const state = S.groups || (S.groups = new Map());
    let group = state.get(pk);
    if (!group) {
      const head = h("button.prog-proj", { type: "button", onclick: () => {
        S.collapsed.has(pk) ? S.collapsed.delete(pk) : S.collapsed.add(pk);
        store.set("collapsedProjects", [...S.collapsed]); renderList();
      } }, h("span.pp-caret", { "aria-hidden": "true" }, "›"), h("span.pp-name"), h("span.chip.pp-home", "核心目录"), h("span.pp-badge.run"), h("span.pp-badge.wait"), h("span.pp-count.num"));
      const ul = h("ul.prog-sessions", { role: "group" });
      group = { el: h("div.prog-group", { dataset: { key: pk } }, head, ul), head, ul };
      state.set(pk, group);
    }
    group.head.setAttribute("aria-expanded", String(!!open));
    group.head.title = dirOf(pk) || pk;
    group.head.querySelector(".pp-name").textContent = projectLabel(pk);
    const home = group.head.querySelector(".pp-home");
    home.hidden = pk !== app.homePk;
    const runBadge = group.head.querySelector(".pp-badge.run");
    runBadge.hidden = !runs; runBadge.title = `${runs} 个在跑`; runBadge.textContent = runs ? "♪" + runs : "";
    const waitBadge = group.head.querySelector(".pp-badge.wait");
    waitBadge.hidden = !waits; waitBadge.title = `${waits} 个在等你`; waitBadge.textContent = waits ? "𝄐" + waits : "";
    group.head.querySelector(".pp-count").textContent = visible.length;
    group.ul.hidden = !open;
    if (open) {
      const desiredRows = ordered.map((item) => rowNode(item.row, item.depth, item.orphan, item.kids));
      syncChildren(group.ul, desiredRows);
    }
    wantedGroups.push(group.el);
    groupsShown++;
  }
  if (!app.sessions.size) {
    // 归档会话不在 `/sessions` 里 ⇒「一条都没有」与「一条未归档的都没有」不是同一句话，
    // 而这里只知道后者（不勾开关就不拉归档那份）。话只说知道的那部分。
    wantedGroups.push(h("div.empty.prog-empty", { dataset: { key: "empty" } },
      h("div.glyph", "𝄞"),
      h("div", app.showArchived ? "还没有会话" : "没有未归档的会话"),
      app.showArchived ? null : h("div.dim", "归档的那份要点下方「显示已归档」才会去拉"),
      h("button.btn.btn-sm", { type: "button", onclick: () => newSessionDialog() }, "开始第一首")));
  } else if (!groupsShown && f) {
    wantedGroups.push(h("div.dim.prog-none", { dataset: { key: "none" } }, "没有匹配「" + f + "」的会话"));
  } else if (!groupsShown) {
    wantedGroups.push(h("div.dim.prog-none", { dataset: { key: "none" } }, "所有会话都已归档 · 勾选下方「显示已归档」查看"));
  }
  const liveProjects = new Set(pks);
  for (const [pk, group] of S.groups || []) if (!liveProjects.has(pk)) { group.el.remove(); S.groups.delete(pk); }
  for (const [id] of S.rowNodes || []) if (!app.sessions.has(id)) S.rowNodes.delete(id);
  pruneTimelineCache();
  syncChildren(S.list, wantedGroups);
  tag("L:list:out");
}

// 归档 id 那一份住在 model（拉取与对账都在那边）；这里只是转出去给同一份视图用。
export const markArchived = markArchivedInModel;
export const isArchived = isArchivedInModel;

// bobDelay 现在住在 js/beat.js（节拍可调，相位对齐也在那里）

function sessionRow(r, depth = 0, orphan = false, kids = { count: 0, drawable: 0, open: true, waiting: 0, running: 0 }) {
  // ⚠️ 核心说这一行的 `spec.json` 读不出来时，画成它自己那一行（见 `unreadableRow`）。
  if (r.unreadable) return unreadableRow(r, depth);
  const st = STATUS[phaseOf(r.sessionId)] || STATUS.idle;
  const cur = r.sessionId === app.current;
  const label = r.retry ? `重奏 ${r.retry.attempt}/${r.retry.max}` : st.label;
  const err = !r.retry && st.cls === "idle" && r.lastError;
  // 刚跑完、还没打开看过（doneAt 由 model 在 phase 落回 Idle 时打，打开会话时清）
  const done = !!r.doneAt && !cur && st.cls === "idle";
  const runtime = h("span.pr-runtime.num", runtimeText(r));
  const parent = r.parentSessionId ? app.sessions.get(r.parentSessionId) : null;
  const relation = parent ? `子会话 · ${titleOf(parent.sessionId)}` : r.parentSessionId ? `父会话 ${r.parentSessionId} 已不在列表` : "顶层会话";
  orphan = orphan || (!!r.parentSessionId && !parent);
  // 开关按「有行可收」出现；数字只数**未归档**的（归档的不占名额）。
  const hasKids = kids.drawable > 0;
  const kidsWord = kids.count > 0
    ? `${kids.count} 个子会话`
    : "子会话都已归档";
  // 收起之后仍然要看得见的两件事（汇总自子树，判据在 renderList 的 hiddenStats）：
  const hiddenWait = !kids.open && kids.waiting > 0;
  const hiddenRun = !kids.open && kids.running > 0;
  // 折叠开关：它**不是**行按钮的一部分（按钮里再套按钮是非法的），
  // 所以它是 li 里的兄弟节点，占一格固定宽度（叶子行也留白，同一层的行才对得齐）。
  const toggle = h("span.pr-toggle", {
    role: hasKids ? "button" : null,
    tabindex: hasKids ? "0" : null,
    "aria-expanded": hasKids ? String(kids.open) : null,
    "aria-label": hasKids ? `${kids.open ? "收起" : "展开"} ${kidsWord}` : null,
    title: hasKids ? `${kids.open ? "收起" : "展开"} ${kidsWord}（已归档的不计）` : null,
    onclick: hasKids ? (e) => { e.stopPropagation(); toggleParent(r.sessionId, kids.open); } : null,
    onkeydown: hasKids ? (e) => {
      if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault(); e.stopPropagation(); toggleParent(r.sessionId, kids.open);
      }
    } : null,
  },
    hasKids ? h("span.pr-caret", { "aria-hidden": "true" }, kids.open ? "▾" : "▸") : null,
    hasKids && kids.count > 0 ? h("span.pr-kids.num", { "aria-hidden": "true" }, String(kids.count)) : null);
  const li = h("li.prog-li", { role: "treeitem", "aria-selected": String(cur), "aria-level": depth + 1, style: depth ? { "--tree-depth": depth } : null },
    toggle,
    h(`button.prog-row.st-${st.cls}${depth ? ".child" : ""}${orphan ? ".orphan" : ""}${r.retry ? ".retrying" : ""}${err ? ".errored" : ""}${done ? ".finished" : ""}${r.goal?.active ? ".goal" : ""}${cur ? ".current" : ""}${S.archived.has(r.sessionId) ? ".archived" : ""}${r.active ? "" : ".asleep"}${hasKids && !kids.open ? ".collapsed" : ""}`, {
      type: "button", onclick: () => setCurrent(r.sessionId),
      title: `${r.sessionId} · ${relation}${parent ? " · 父 id " + parent.sessionId : ""} · ${label}${hasKids ? ` · ${kidsWord}${kids.open ? "" : `（已收起${kids.waiting ? ` · ${kids.waiting} 个在等你` : ""}${kids.running ? ` · ${kids.running} 个在跑` : ""}）`}` : ""}${done ? " · 刚跑完，还没打开看过" : ""}${r.goal?.active ? " · 目标进行中" : ""}${r.retry ? " · " + r.retry.reason : ""}${err ? " · 上一步失败：" + r.lastError.message : ""}${r.active ? "" : " · 未载入内存"}`,
    },
      depth ? h("span.pr-tree", { "aria-hidden": "true" }, "↳") : null,
      h("span.pr-glyph", { "aria-hidden": "true", style: { animationDelay: bobDelay() } }, st.glyph),
      h("span.pr-main",
        h("span.pr-title", r.title || h("i.dim", "无题 " + r.sessionId.slice(0, 6))),
        h("span.pr-meta",
          h("span", err ? "失败 · 休止" : label),
          runtime,
          h("span.num.pr-turn", { title: `第 ${r.turn} 小节` }, `第 ${r.turn} 小节`),
          r.goal?.active ? h("span.pr-goal", { title: "目标进行中", "aria-label": "目标进行中" }, "⚑") : null,
          hiddenWait ? h("span.pr-kidwait.num", { title: `收起着的子树里有 ${kids.waiting} 个在等你` }, "𝄐" + kids.waiting) : null,
          hiddenRun ? h("span.pr-kidrun.num", { title: `收起着的子树里有 ${kids.running} 个在跑` }, "♩" + kids.running) : null,
          S.archived.has(r.sessionId) ? h("span", "已归档") : null)),
      st.cls === "tool" ? h("span.pr-tool", { title: "工具调用中", "aria-hidden": "true" }, "𝄀") : null,
      r.active ? h("span.pr-live", { "aria-label": "已载入", title: "已载入内存" }) : null));
  (S.runtimeNodes || (S.runtimeNodes = new Map())).set(r.sessionId, runtime);
  return li;
}

/**
 * ⚠️ **「读不出来」的那一行**（`GET /sessions` 的 `unreadable` 那格，核心 2026-11-25 起会带）。
 *
 * 这不是「会话没了」：核心只是读不动那一份 `spec.json`（版本比它新 / 文件坏了），
 * `history.jsonl` 一条都没少。⇒ 三件刻意的事：
 *   · **点它不打开会话**（打开要去拉 `/sessions/{id}/state`，那条路对读不出来的会话注定失败）
 *     ——改成一句话把原因与处置说清楚，别让人点了才看到一个 500。
 *   · **不画小节号**：核心交的 `turn` 是 null（读不出来就是**没有**这份事实），画成 0 是猜。
 *   · **仍然留一个空的 `.pr-runtime`**：`tickRuntime` 按 id 找那个节点，找不到会对 null 取
 *     `textContent`（那会让节目单每秒崩一次）。占位比在每处加判空更稳。
 *
 * ⚠️ 类名沿用 `st-idle` + `errored`（同一相位在哪儿都是同一个颜色，见 `STATUS` 那段注释），
 * 不新造一套配色：这一行的区别在**文字**，不在颜色。
 */
function unreadableRow(r, depth = 0) {
  const id = r.sessionId;
  const newer = r.unreadable === "按更新的格式写的";
  const why = `读不出来：${r.unreadable}`;
  const hint = newer
    ? "这是更新的核心写的会话。用那个核心打开它——**别删**，删了里面的记录就没了。"
    : "这份配置坏了。重写它就好；历史那份（history.jsonl）不会因此消失。";
  const runtime = h("span.pr-runtime.num", "");
  const li = h("li.prog-li", { role: "treeitem", "aria-selected": "false", "aria-level": depth + 1, style: depth ? { "--tree-depth": depth } : null },
    h("span.pr-toggle", { "aria-hidden": "true" }),
    h(`button.prog-row.st-idle.errored${depth ? ".child" : ""}`, {
      type: "button",
      title: `${id} · ${why}\n${hint}`,
      onclick: () => toast(why + "。" + hint, newer ? "warn" : "err", 9000),
    },
      depth ? h("span.pr-tree", { "aria-hidden": "true" }, "↳") : null,
      h("span.pr-glyph", { "aria-hidden": "true" }, "✕"),
      h("span.pr-main",
        h("span.pr-title", h("i.dim", "会话 " + id.slice(0, 6))),
        h("span.pr-meta",
          h("span", why),
          runtime,
          S.archived.has(id) ? h("span", "已归档") : null))));
  (S.runtimeNodes || (S.runtimeNodes = new Map())).set(id, runtime);
  return li;
}

/** 收起 / 展开一个父行。状态落 localStorage：这是「我习惯怎么看这棵树」，不是会话事实。 */
export function toggleParent(id, expanded) {
  if (expanded) S.collapsedParents.add(id); else S.collapsedParents.delete(id);
  store.set("collapsedParents", [...S.collapsedParents]);
  renderList();
}

function updateSessionRow(li, r, depth = 0, orphan = false, kids = { count: 0, drawable: 0, open: true, waiting: 0, running: 0 }) {
  const fresh = sessionRow(r, depth, orphan, kids);
  li.setAttribute("aria-selected", fresh.getAttribute("aria-selected"));
  li.setAttribute("aria-level", fresh.getAttribute("aria-level"));
  li.style.cssText = fresh.style.cssText;
  // 折叠开关整只换掉：它的 onclick 闭包捕获了当时的 open 值，改属性改不掉那个闭包。
  // 它不是 hover 目标（行按钮才是），换掉不会闪。
  const oldToggle = li.querySelector(".pr-toggle");
  const newToggle = fresh.querySelector(".pr-toggle");
  if (oldToggle && newToggle) oldToggle.replaceWith(newToggle);
  const oldButton = li.querySelector(".prog-row");
  const newButton = fresh.querySelector(".prog-row");
  oldButton.className = newButton.className;
  oldButton.title = newButton.title;
  oldButton.replaceChildren(...newButton.childNodes);
  S.runtimeNodes.set(r.sessionId, oldButton.querySelector(".pr-runtime"));
}

function tickRuntime() {
  tag("T:runtime");
  const now = Date.now();
  for (const [id, node] of S.runtimeNodes || []) {
    const r = app.sessions.get(id);
    if (!r) { S.runtimeNodes.delete(id); continue; }
    const text = runtimeText(r, now);
    if (node.textContent !== text) node.textContent = text;
  }
  tag("T:runtime:out");
}

// ---------------- timeline cache ----------------
// 切回最近看过的会话时直接复用已经渲染好的时间线：DOM、分页游标、seen 集合都还在。
// 只放内存、最多 4 条；不落盘（历史里可能有敏感内容，且缓存只对本次页面有意义）。
const tlCache = new Map();     // sessionId -> { tl, at }
// 条数和总消息数双上限：8 个短会话可以都留着；一个翻过很多页的长会话
// 也不会因为「只数会话数」把内存吃穿（超预算时仍按最久未用淘汰）。
const TL_CACHE_MAX = 8;
const TL_CACHE_MAX_ITEMS = 2000;

function cacheTimeline(id, tl) {
  if (!id || !tl) return;
  tlCache.delete(id);
  tlCache.set(id, { tl, at: Date.now() });
  while (true) {
    let size = 0, items = 0;
    for (const v of tlCache.values()) { size++; items += v.tl.count || 0; }
    if (size <= TL_CACHE_MAX && items <= TL_CACHE_MAX_ITEMS) break;
    let victim = null;
    for (const [k, v] of tlCache) {
      if (k === app.current) continue;
      if (!victim || v.at < victim[1].at) victim = [k, v];
    }
    if (!victim) break;
    victim[1].tl.dispose();
    tlCache.delete(victim[0]);
  }
}

function dropTimeline(id) {
  const hit = tlCache.get(id);
  if (!hit) return;
  hit.tl.dispose();
  tlCache.delete(id);
}

function pruneTimelineCache() {
  for (const id of [...tlCache.keys()]) if (!app.sessions.has(id)) dropTimeline(id);
}

// ---------------- open a session ----------------
let openSeq = 0;

async function open(id) {
  mark("open");
  const my = ++openSeq;
  // 打开 = 检查过进度：这一场的「待查看」高亮到此为止（model 不会再替它打回来）
  const doneRow = id ? app.sessions.get(id) : null;
  if (doneRow?.doneAt) doneRow.doneAt = 0;
  if (S.topic) { unwatchSession(S.topic.slice(8)); S.topic = null; }
  // 摘下而非销毁：切回来的会话可直接挂回（缓存满了才真正 dispose）。
  if (S.tl) {
    S.tl.detach();
    cacheTimeline(S.tlId, S.tl);
  }
  S.tl = null; S.tlId = null; S.snap = null;
  renderList();
  if (!id) { renderIdle(); return; }
  if (!app.sessions.has(id)) await refreshSessions();
  if (my !== openSeq) return;
  // ⚠️ **这里不判「列表里没有就没有这个会话」**：归档会话在新契约里不在 `/sessions` 里，
  // 从时间线点进一个已归档的子会话、或重开页面恢复上次那一场，走的就是这条路。
  // 真相在 `/state`；行由快照补（`seedRowFromSnapshot`）。真没了的会话在下面 404 时退回门厅。

  S.root.classList.add("has-session");
  // 换了会话就回到会话屏（从节目单里点一行走的就是这条路——不回来，新会话会在列表屏背后打开）。
  if (S.screen !== "session") goScreen("session", false);
  swap(S.head, headSkeleton(id));
  S.headSig = "";                                  // 头部换了 DOM ⇒ 旧签名作废（见 headSignature）
  swap(S.tlRoot, h("div.tl-loading", h("div.tll-bars", h("i"), h("i"), h("i"), h("i")), h("span", "调音中…")));
  clear(S.cues);
  S.composer.hidden = false;
  // ⚠️ 换会话时**丢掉**没发出去的附件：它们属于刚才那次发送的意图（草稿是文字，附件不是）。
  clearFiles();
  S.input.value = store.get("draft." + id, "");
  autosize();

  try {
    // Snapshot first: highWater closes the gap between snapshot and subscription.
    const snap = await app.core.get(`/sessions/${encodeURIComponent(id)}/state`);
    if (my !== openSeq) return;
    S.snap = snap;
    if (snap.spec?.workingDirectory) rememberDir(snap.spec.projectKey, snap.spec.workingDirectory);
    markArchived(id, !!snap.spec?.archivedAt);
    // 归档的那一行不在 `/sessions` 里 ⇒ 用快照补一行；不补的话节目单和头部会按「没有这一行」画
    // （相位、运行计时、父子关系全掉）。
    if (!app.sessions.has(id)) seedRowFromSnapshot(id, snap);
    S.topic = "session:" + id;
    // The snapshot is the freshest truth we have at highWater; seed the shared row from it.
    markLocal(id, { status: snap.state?.status || "Idle", turn: snap.state?.turn ?? 0, ask: snap.ask?.askId ? { askId: snap.ask.askId, kind: snap.ask.kind, deadlineAt: snap.ask.deadlineAt } : null });
    // 缓存命中：挂回旧时间线，只补 lastSeq 之后的事件，不重拉 /history。
    // lastSeq 未知（旧核心没给 highWater）或比快照还新（核心重启、seq 重来）都不复用。
    let hit = tlCache.get(id);
    if (hit && (hit.tl.lastSeq == null || (typeof snap.highWater === "number" && snap.highWater < hit.tl.lastSeq))) {
      hit.tl.dispose();
      tlCache.delete(id);
      hit = null;
    }
    if (hit) {
      // 当前打开的时间线不再同时留在缓存里：它由 S.tl 持有，切走时才入缓存。
      tlCache.delete(id);
      S.tl = hit.tl; S.tlId = id;
      S.tl.onOpenSession = (childId) => setCurrent(childId);
      S.tl.onJob = (jobId) => mixer.openJobs(jobId);
      S.tl.attach(S.tlRoot);
      watchSession(id, S.tl.lastSeq);
    } else {
      S.tl = new Timeline(id, app.core, S.tlRoot);
      S.tlId = id;
      S.tl.onOpenSession = (childId) => setCurrent(childId);
      S.tl.onJob = (jobId) => mixer.openJobs(jobId);
      watchSession(id, snap.highWater);
      await S.tl.first();
    }
    if (my !== openSeq) return;
    if (snap.ask?.askId) seedAskFromState(id, snap.ask);
    renderHead();
    renderCues();
    renderPerf();
    mixer.show(id, snap);
    S.input.focus({ preventScroll: true });
  } catch (e) {
    if (my !== openSeq) return;
    // 404 = 真没有这个会话（不是「列表里没有」，那条路上面已经放行了）⇒ 退回门厅，
    // 顺手把 `lastSession` 清掉（`setCurrent(null)` 会做），下次开页面不要再白试一次。
    if (e.status === 404) { setCurrent(null); return; }
    const tooNew = e.status >= 500;
    swap(S.tlRoot, h("div.empty.tl-err",
      h("div.glyph", "𝄪"),
      h("div", tooNew ? "这个核心读不了这个会话（可能是更新的核心写的）。别删它——用写它的那个核心打开。" : "打不开：" + e.message),
      h("button.btn.btn-sm", { type: "button", onclick: () => reopen() }, "重试")));
  }
}

/** 强制重拉：resync / 断线重连 / 归档后重开都不能信任缓存。 */
function reopen() {
  const id = app.current;
  dropTimeline(id);
  if (S.tl) { S.tl.dispose(); S.tl = null; S.tlId = null; }
  app.current = null;
  setCurrent(id);
}

function seedAskFromState(id, ask) {
  const prev = app.approvals.get(ask.askId);
  if (prev && prev.items?.length) return;
  app.approvals.set(ask.askId, {
    sessionId: id, askId: ask.askId, askKind: ask.kind, toolName: ask.toolName,
    deadlineAt: ask.deadlineAt, items: ask.items || [], remember: ask.remember || [], partial: false,
  });
  app.bus.emit("approvals");
}

function renderIdle() {
  S.root.classList.remove("has-session");
  const waiting = [...app.approvals.values()];
  const recent = [...app.sessions.values()].slice(0, 6);
  swap(S.head);
  S.headSig = "";                                  // 头部空了 ⇒ 旧签名作废（见 headSignature）
  clear(S.about);
  S.composer.hidden = true;
  clear(S.cues);
  S.perf.hidden = true;
  swap(S.tlRoot, h("div.foyer",
    h("div.foyer-staff", { "aria-hidden": "true" }, h("i"), h("i"), h("i"), h("i"), h("i"), h("span.foyer-clef", "𝄞")),
    h("h1.foyer-title", "Cadenza"),
    h("p.foyer-sub", "华彩乐段：乐队停下，独奏者即兴。", h("br"), "这里是 Lilara 的舞台——你指挥，它演奏。"),
    h("div.foyer-actions",
      h("button.btn.btn-primary", { type: "button", onclick: () => newSessionDialog() }, "+ 新乐章"),
      h("button.btn", { type: "button", onclick: () => app.bus.emit("palette") }, "搜索与命令 ", h("kbd", "Ctrl"), h("kbd", "K"))),
    waiting.length ? h("div.foyer-sec", h("div.eyebrow", "在等你"), h("div.foyer-cards", ...waiting.map((a) => h("button.foyer-card.wait", { type: "button", onclick: () => setCurrent(a.sessionId) }, h("span", "𝄐"), h("b", titleOf(a.sessionId)), h("small", a.askKind === "permission" ? "授权 · " + (a.toolName || "") : "提问"))))) : null,
    recent.length ? h("div.foyer-sec", h("div.eyebrow", "最近的乐章"), h("div.foyer-cards", ...recent.map((r) => h("button.foyer-card", { type: "button", onclick: () => setCurrent(r.sessionId) }, h("span", (STATUS[phaseOf(r.sessionId)] || STATUS.idle).glyph), h("b", r.title || "无题 " + r.sessionId.slice(0, 6)), h("small", projectLabel(r.projectKey) + " · 第 " + r.turn + " 小节"))))) : null));
  mixer.show(null);
}

// ---------------- head ----------------
function headSkeleton(id) {
  return h("div.sh-main", h("div.eyebrow", "Movement"), h("h1.sh-title", titleOf(id)));
}

/**
 * 头部**会显示**的那些格拼成一行签名（判据与 `renderHead` 里读的是同一批字段）。
 *
 * 为什么要它（2026-12-06）：`renderHead` 是 `swap(S.head, …)` —— **整块重建**，
 * 一次几十个节点（带子会话面板或任务 chip 时更多），原来是**任何一条行事件**都重画一遍，
 * 而绝大多数时候面板上的字一个都没变。所以先比一比：一样就直接返回。
 * ⚠️ 加字段时两边必须一起改：签名漏一格，那一格就会**停住不更新**（比多画一遍糟得多）。
 * 判据就是这份清单——`renderHead` 里读的东西必须全在这儿。
 */
function headSignature(id) {
  const snap = S.snap || {};
  const spec = snap.spec || {};
  const row = app.sessions.get(id) || {};
  const parentId = spec.parentSessionId || "";
  const parent = parentId ? app.sessions.get(parentId) : null;
  const jobs = mixer.jobsSummary(id);
  const kids = childrenOf(id);
  return [
    id,
    spec.title || "", spec.projectKey || row.projectKey || "",
    spec.model?.providerId || "", spec.model?.modelId || "",
    snap.state?.turn ?? row.turn ?? 0,
    phaseOf(id),
    (snap.goal?.active || row.goal?.active) ? 1 : 0,
    parentId, parent ? parent.title || "" : "",
    spec.depth ?? "",
    // 子会话面板那一列：谁、叫什么、第几小节、什么相位、在不在等、归档没有、是不是正开着
    kids.map((k) => [k.sessionId, k.title || "", k.turn, phaseOf(k.sessionId),
      k.ask ? 1 : 0, S.archived.has(k.sessionId) ? 1 : 0, k.sessionId === app.current ? 1 : 0].join("~")).join(";"),
    kids.length, kids.filter((k) => !S.archived.has(k.sessionId)).length,
    S.kidsOpen.has(id) ? 1 : 0,
    spec.systemPromptPreset || "",
    // 归档那句是 `fmtAgo`（相对时间）：用原值，不用算好的那句话——时间自己走不叫「变了」
    spec.archivedAt || "",
    row.active === false ? 0 : 1,
    spec.workingDirectory || "",
    jobs ? jobs.running + "/" + jobs.total : "-",
  ].join("|");
}

function renderHead() {
  const id = app.current;
  const snap = S.snap;
  if (!id || !snap) return;
  const sig = headSignature(id);
  if (sig === S.headSig) { tag("L:head:skip"); return; }
  S.headSig = sig;
  tag("L:head");
  const row = app.sessions.get(id) || {};
  const spec = snap.spec || {};
  const status = phaseOf(id);
  const st = STATUS[status] || STATUS.idle;
  const archived = !!spec.archivedAt;
  // 派生关系（2026-10-26）：父 id 来自 spec（顶层会话这一格会省略），子会话来自 /sessions 快照。
  // ⚠️ 两格都只**显示**——能不能派生、深度够不够由核心判，这里绝不自己算。
  const parentId = spec.parentSessionId || "";
  const parentRow = parentId ? app.sessions.get(parentId) : null;
  const kids = childrenOf(id);
  // 头部这个数只数**未归档**的：归档是「这件事结束了」，不该继续占着「我有 N 个孩子在跑」。
  const liveKids = kids.filter((k) => !S.archived.has(k.sessionId));
  const kidsWord = liveKids.length > 0 ? `${liveKids.length} 个子会话` : "子会话都已归档";
  const kidsOpen = S.kidsOpen.has(id);
  // 后台任务：数据来自调音台刚拉的 `GET /sessions/{id}/jobs`（头不自己拉——一处来源）。
  // ⚠️ 没有数据（还没拉回来 / 旧核心没有这个端点）时**不显示**，而不是显示 0。
  const jobs = mixer.jobsSummary(id);
  swap(S.head,
    h("div.sh-main",
      h("div.sh-eyebrow",
        h("span.eyebrow", projectLabel(spec.projectKey || row.projectKey)),
        h("span.dim", "·"),
        h("span.eyebrow.mono", id)),
      h("h1.sh-title", spec.title || h("i.dim", "无题")),
      h("div.sh-meta",
        h(`span.sh-status.st-${st.cls}`, h("span.sh-dot"), st.label),
        h("span.chip.mono", { title: "提供商 / 模型" }, (spec.model?.providerId || "?") + " / " + (spec.model?.modelId || "?")),
        h("span.chip.num", { title: "回合" }, `第 ${snap.state?.turn ?? row.turn ?? 0} 小节`),
        (snap.goal?.active || row.goal?.active)
          ? h("span.chip.goal", { title: "主动性轴 = goal：模型停回合会自动续跑，直到调用 finish_goal" }, "⚑ 目标进行中")
          : null,
        parentId
          ? h("button.chip.sh-rel", {
              type: "button",
              title: parentRow ? `打开父会话 ${parentId}` : `父会话 ${parentId} 已不在列表（记录仍是它的子会话）`,
              onclick: parentRow ? () => setCurrent(parentId) : null,
            }, "↰ 子会话", h("span.dim", " · "), parentRow ? titleOf(parentId) : h("i.dim", "父会话已不在列表"),
            spec.depth != null ? h("span.dim", ` · 第 ${spec.depth} 层`) : null)
          : null,
        kids.length
          ? h("button.chip.sh-kids-toggle", {
              type: "button",
              "aria-expanded": String(kidsOpen),
              title: `${kidsOpen ? "收起" : "展开"}子会话列表 · ${kidsWord}${kids.length > liveKids.length ? ` · 另有 ${kids.length - liveKids.length} 个已归档` : ""}`,
              onclick: () => { kidsOpen ? S.kidsOpen.delete(id) : S.kidsOpen.add(id); renderHead(); },
            }, "⎇ ", kidsWord, h("span.sh-caret", { "aria-hidden": "true" }, kidsOpen ? "▾" : "▸"))
          : null,
        jobs && jobs.total
          ? h(`button.chip.sh-jobs${jobs.running ? ".running" : ""}`, {
              type: "button",
              title: jobs.running
                ? `这个会话有 ${jobs.running} 个后台任务在跑（共 ${jobs.total} 个）。点开看输出 / 停止；它们不随 session.interrupt 停下。`
                : `这个会话有 ${jobs.total} 个后台任务，都已结束。点开看输出。`,
              onclick: () => mixer.openJobs(),
            }, "⏳ ", jobs.running ? `${jobs.running} 在跑` : `${jobs.total} 个任务`,
            jobs.running && jobs.total > jobs.running ? h("span.dim", ` / ${jobs.total}`) : null)
          : null,
        spec.systemPromptPreset ? h("span.chip", { title: "系统提示词预设" }, "预设 " + spec.systemPromptPreset) : null,
        archived ? h("span.chip.plum", "已归档 " + fmtAgo(spec.archivedAt)) : null,
        row.active === false ? h("span.chip", { title: "未载入内存" }, "沉睡") : null,
        spec.workingDirectory ? h("button.chip.sh-cwd", { type: "button", title: "复制工作目录 " + spec.workingDirectory, onclick: () => copy(spec.workingDirectory) }, "⌂ " + baseName(spec.workingDirectory)) : null),
      kidsOpen && kids.length ? kidsPanel(id, kids) : null),
    h("div.sh-actions",
      // 手机上「一屏一件事」的三颗入口：☰ 节目单 · 𝄢 调音台 · ⋯ 概览（桌面各有别的去处，见 CSS）。
      h("button.icon-btn.sh-menu", { type: "button", title: "节目单", "aria-label": "节目单", onclick: () => goScreen("list") }, "☰"),
      h("button.icon-btn.sh-mixer", { type: "button", title: "调音台：轴 / 槽位 / 工具 / 任务", "aria-label": "调音台", onclick: () => goScreen("mixer") }, "𝄢"),
      h("button.btn.btn-sm", { type: "button", title: "推进一步（队列空也推，崩在步中后收回会话用）", onclick: () => cmd({ kind: "session.start", sessionId: id }) }, "▶ 推进"),
      h("button.btn.btn-sm", { type: "button", title: "把此前的上下文压成摘要检查点", onclick: () => compact() }, "𝄐 压缩"),
      h("button.btn.btn-sm.btn-ghost", { type: "button", title: "开一次回收窗口", onclick: () => cmd({ kind: "session.gc", sessionId: id }) }, "𝄒 回收"),
      h("button.icon-btn.sh-about", { type: "button", title: "概览（元信息与全部动作）", "aria-label": "概览", onclick: () => goScreen("about") }, "⋯"),
      h("button.icon-btn.sh-more", { type: "button", "aria-label": "更多操作", title: "更多", onclick: (e) => moreMenu(e.currentTarget) }, "⋯")));
  // 概览屏与头部同一份快照：这里顺带重画它，省得再挂一个「快照变了」的事件。
  tag("L:about");
  renderAbout();
  tag("L:head:out");
}

/**
 * 概览屏（手机上的 `⋯`）：会话头部在手机上只留「标题 + 相位 + 三颗入口」，
 * 项目 / id / 模型 / 回合 / 父子 / 工作目录 / 归档这些**看一眼才需要**的东西全搬到这一屏，
 * 连同全部动作（推进 / 压缩 / 回收 / 调音台 / 复制 id / 快照 / 归档 / 删除）。
 * 桌面宽度下这块 `display:none`（那边头部本来就有 chip、⋯ 菜单里也有全部动作）。
 */
function renderAbout() {
  const id = app.current;
  if (!S.about || !id) return;
  // ⚠️ 这一屏只在手机上（≤760）的「概览」屏可见，桌面上它是 `display: none`。
  // 原来 `renderHead` 每画一次头部就顺带把这一整块看不见的 DOM 重建一遍（≈60 个节点），
  // 而任何一条行事件都会走那里。⇒ 只在真的要看这一屏时画；切过来的那一刻
  // `setStageScreen` 会自己调一次（见上），不会留下一个空屏。
  if (S.screen !== "about") return;
  const spec = S.snap?.spec || {};
  const row = app.sessions.get(id) || {};
  const st = STATUS[phaseOf(id)] || STATUS.idle;
  const archived = !!spec.archivedAt;
  const kids = childrenOf(id);
  const live = kids.filter((k) => !S.archived.has(k.sessionId));
  const jobs = mixer.jobsSummary(id);
  const kv = (k, v) => h("div.kv-row", h("span.kv-k", k), h("span.kv-v", v));
  const act = (label, fn, cls = "btn") => h(`button.${cls}`, { type: "button", onclick: fn }, label);

  // ⚠️ 这一屏**不复制头部那几样东西的类名**：`.sh-status` / `.sh-kid` 已经被头部与 e2e 当成
  // 「头部那一格」在用（`7-sync` / `19-runstate` / `20-mobile` / `13-subagents`），同一份类名出现在
  // 第二屏，选择器就开始同时命中两处——`13-subagents` 的 `.sh-kid` 计数就是这么变成 4 的。
  // 相位这里只当一个普通字，样式自己一份（`.ab-phase`）。
  swap(S.about,
    h("header.about-h",
      h("div", h("div.eyebrow", "Overview"), h("h2", spec.title || "无题")),
      h("span.sp"),
      h(`span.ab-phase.st-${st.cls}`, h("span.sh-dot"), st.label)),
    h("section.card.about-card",
      h("div.card-h", h("h3", "这一场"), h("span.sp")),
      kv("项目", projectLabel(spec.projectKey || row.projectKey)),
      kv("会话 id", h("code", id)),
      kv("模型", h("code", `${spec.model?.providerId || "?"} / ${spec.model?.modelId || "?"}`)),
      kv("回合", `第 ${S.snap?.state?.turn ?? row.turn ?? 0} 小节`),
      spec.parentSessionId
        ? kv("父会话", h("button.link", { type: "button", onclick: () => setCurrent(spec.parentSessionId) }, spec.parentSessionId))
        : null,
      kids.length ? kv("子会话", `${kids.length} 个（${live.length} 个未归档）`) : null,
      spec.workingDirectory ? kv("工作目录", h("code", spec.workingDirectory)) : null,
      spec.systemPromptPreset ? kv("预设", spec.systemPromptPreset) : null,
      jobs?.total ? kv("后台任务", `${jobs.running} 个在跑 / 共 ${jobs.total} 个`) : null,
      (S.snap?.goal?.active || row.goal?.active) ? kv("主动性", "goal：停回合自动续跑，直到 finish_goal") : null,
      archived ? kv("归档", "已归档 " + fmtAgo(spec.archivedAt)) : null,
      row.active === false ? kv("内存", "未载入（沉睡）") : null),
    h("section.card",
      h("div.card-h", h("h3", "动作"), h("span.sp")),
      h("div.about-acts",
        act("▶ 推进一步", () => cmd({ kind: "session.start", sessionId: id })),
        act("压缩上下文", () => compact()),
        act("回收窗口", () => cmd({ kind: "session.gc", sessionId: id })),
        act("调音台", () => goScreen("mixer")),
        act("复制 id", () => copy(id)),
        act("原始快照", () => modal("会话快照 · /state", jsonBlock(S.snap), { wide: true })),
        act(archived ? "取消归档" : "归档", async () => {
          const ack = await cmd({ kind: "session.archive", sessionId: id, archived: !archived });
          if (ack.accepted) { markArchivedInModel(id, !archived); reopen(); }
        }),
        act("删除…", () => del(id), "btn btn-danger"))));
  // ⚠️ 这里**不画子会话面板**：节目单（☰）整屏就是那棵树，再挂一份 `.sh-kid` 会让头部的
  // 「子会话」面板与 e2e 的计数同时命中两处（见上面 `.ab-phase` 那段注释）。
  // 这一屏只留一格**读数**（有几个、几个未归档），要去点就去节目单。
}

function kidsPanel(id, kids) {
  const live = kids.filter((k) => !S.archived.has(k.sessionId));
  return h("div.sh-kidpanel", { role: "group", "aria-label": `子会话（${kids.length}）` },
    h("div.sh-kidlist", kids.map((k) => kidRow(k))),
    h("div.sh-kidfoot",
      h("span.dim", live.length === kids.length ? `共 ${kids.length} 个` : `${live.length} 个未归档 · 共 ${kids.length} 个`),
      h("span.sp"),
      live.length
        ? h("button.btn.btn-sm", { type: "button", title: "把它们逐个归档（核心先级联停，记录保留）", onclick: () => archiveSubagents(id) }, `归档全部子会话（${live.length}）`)
        : h("span.dim", "都归档了")));
}

function kidRow(k) {
  const st = STATUS[phaseOf(k.sessionId)] || STATUS.idle;
  const archived = S.archived.has(k.sessionId);
  const cur = k.sessionId === app.current;
  return h(`div.sh-kid${cur ? ".current" : ""}${archived ? ".archived" : ""}${k.ask ? ".waiting" : ""}`,
    h("span.sh-kid-glyph", { title: st.label, "aria-hidden": "true" }, st.glyph),
    h("button.sh-kid-open", { type: "button", title: `打开 ${k.sessionId}`, onclick: () => setCurrent(k.sessionId) },
      h("b", k.title || "无题 " + k.sessionId.slice(0, 6)),
      h("code", k.sessionId)),
    h("span.sh-kid-meta", `${st.label} · 第 ${k.turn} 小节`, k.ask ? h("span.sh-kid-ask", " · 在等你") : null),
    h("span.sp"),
    archived
      ? h("span.chip.plum", "已归档")
      : h("button.btn.btn-ghost.btn-sm", { type: "button", title: `归档 ${k.sessionId}（记录保留）`, onclick: () => archiveOne(k) }, "归档"));
}

/** 快照里的直接子会话（序就是 `/sessions` 的返回序）。判据只有 parentSessionId 一处。 */
export function childrenOf(id) {
  const out = [];
  for (const r of app.sessions.values()) if (r.parentSessionId === id) out.push(r);
  return out;
}

/** id 的整棵子树（**不含 id 自己**）。环用 seen 挡；默认只有一层，多层也不用改这里。 */
function subtreeOf(id) {
  const out = [];
  const seen = new Set([id]);
  let frontier = [id];
  while (frontier.length) {
    const next = [];
    for (const r of app.sessions.values()) {
      if (seen.has(r.sessionId) || !frontier.includes(r.parentSessionId)) continue;
      seen.add(r.sessionId);
      out.push(r);
      next.push(r.sessionId);
    }
    frontier = next;
  }
  return out;
}

/**
 * 批量归档：**逐个**发 `session.archive`。
 * ⚠️ 不发明一条「批量命令」：核心没有它，而头里合成一条会让「哪些成了、哪些被拒」失去出处
 * ——核心对「正在跑的会话」是逐条拒的（`IsRunning`），逐条发才分得清是谁没归档。
 */
async function archiveRows(rows, title, body) {
  if (!rows.length) { toast("没有要归档的会话", "warn"); return; }
  if (!(await confirmDlg({ title, ok: "归档", body }))) return;
  let done = 0;
  const refused = [];
  for (const r of rows) {
    const ack = await app.core.command({ kind: "session.archive", sessionId: r.sessionId, archived: true });
    if (ack.accepted) { done++; markArchived(r.sessionId, true); }
    else refused.push(`${r.title || r.sessionId.slice(0, 8)}：${ack.reason || "被拒"}`);
  }
  scheduleRefresh(60);
  if (refused.length) toast(`已归档 ${done} 个，${refused.length} 个没归档 · ${refused[0]}`, "err", 7000);
  else toast(`已归档 ${done} 个`, "ok");
}

/** **一键归档这个会话的子 agent**：它的整棵子树（默认一层，多层也不用改）。 */
export async function archiveSubagents(id) {
  const rows = subtreeOf(id).filter((r) => !S.archived.has(r.sessionId));
  const names = rows.slice(0, 3).map((r) => titleOf(r.sessionId)).join("、");
  return archiveRows(rows,
    `归档 ${rows.length} 个子会话？`,
    `把 ${names}${rows.length > 3 ? ` 等 ${rows.length} 个` : ""} 标为已归档：核心会先级联停掉它们的推进，记录保留（勾上「显示已归档」还能打开）。`);
}

/** 归档一个会话本身（头部子会话列表里那一行）。 */
async function archiveOne(r) {
  return archiveRows([r], "归档这个子会话？",
    `把 ${titleOf(r.sessionId)} 标为已归档：核心会先级联停掉它的推进，记录保留。`);
}

async function compact() {
  const ok = await confirmDlg({ title: "压缩上下文？", body: "此前的中段会被一条摘要替代。这会破坏提示词缓存前缀——这是它唯一的目的，也是它的代价。", ok: "压缩" });
  if (ok) cmd({ kind: "session.compact", sessionId: app.current });
}
function moreMenu(anchor) {
  const id = app.current;
  const spec = S.snap?.spec || {};
  const archived = !!spec.archivedAt;
  const row = app.sessions.get(id) || {};
  const close = () => menu.remove();
  const item = (label, fn, cls = "") => h(`button.menu-item${cls}`, { type: "button", role: "menuitem", onclick: () => { close(); fn(); } }, label);
  const kids = childrenOf(id);
  const liveKids = kids.filter((k) => !S.archived.has(k.sessionId));
  const menu = h("div.menu", { role: "menu" },
    // 窄屏时头部只剩「节目单 / 调音台 / ⋯」——推进 / 压缩 / 回收 要在这里还能找到，
    // 否则手机上手边就少三条最常用的动作（桌面也一并放在这儿，同一批操作不该有两种走法）。
    item("▶ 推进一步", () => cmd({ kind: "session.start", sessionId: id })),
    item("𝄐 压缩上下文", () => compact()),
    item("𝄒 开一次回收窗口", () => cmd({ kind: "session.gc", sessionId: id })),
    h("hr"),
    item(archived ? "取消归档" : "归档", async () => {
      const ack = await cmd({ kind: "session.archive", sessionId: id, archived: !archived });
      if (ack.accepted) { markArchived(id, !archived); reopen(); }
    }),
    // 一键归档子 agent：入口与头部面板里的那颗按钮同一条路（`archiveSubagents`），
    // 没有子会话时**不出现**——一个点了没反应的菜单项比没有更糟。
    liveKids.length ? item(`归档 ${liveKids.length} 个子会话…`, () => archiveSubagents(id)) : null,
    item("从内存摘出", () => cmd({ kind: "session.deactivate", sessionId: id }).then(() => scheduleRefresh())),
    row.active === false ? item("载入内存", () => cmd({ kind: "session.activate", sessionId: id }).then(() => scheduleRefresh())) : null,
    item("复制会话 id", () => copy(id)),
    item("查看原始快照", () => modal("会话快照 · /state", jsonBlock(S.snap), { wide: true })),
    h("hr"),
    item("删除会话…", () => del(id), ".danger"));
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.top = r.bottom + 6 + "px";
  menu.style.right = Math.max(8, innerWidth - r.right) + "px";
  menu.querySelector("button")?.focus();
  setTimeout(() => {
    const off = (e) => { if (!menu.contains(e.target)) { close(); document.removeEventListener("pointerdown", off, true); } };
    document.addEventListener("pointerdown", off, true);
    menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { close(); anchor.focus(); } });
  });
}

async function del(id) {
  const ok = await confirmDlg({
    title: "删除这个会话？", danger: true, ok: "永久删除", typed: id.slice(0, 6),
    body: "目录、记录、状态一起没了，不可逆。它的文件声明也会一并释放。",
  });
  if (!ok) return;
  const ack = await cmd({ kind: "session.delete", sessionId: id }, { ok: "已删除" });
  if (ack.accepted) { setCurrent(null); scheduleRefresh(50); }
}
// ---------------- live events ----------------
function onEvent(p, topic, seq) {
  // 缓存里的会话若还订阅着（active），事件也喂给它的时间线：切回时 DOM 已经是最新的。
  const cached = p.sessionId === app.current ? null : tlCache.get(p.sessionId)?.tl;
  if (cached) {
    if (typeof seq === "number") cached.lastSeq = Math.max(cached.lastSeq ?? 0, seq);
    cached.apply(p);
  }
  if (!S.topic || topic !== S.topic || p.sessionId !== app.current) return;
  const tl = S.tl;
  if (!tl) return;
  if (typeof seq === "number") tl.lastSeq = Math.max(tl.lastSeq ?? 0, seq);
  switch (p.kind) {
    case "message.appended":
    case "tool.result.appended":
    case "release.recorded":
      tl.apply(p);
      // 后台任务的起落**没有自己的事件**：它只表现为一对合成调用（`job_output` 的自动回报）
      // 或者我们自己那条 `shell` / `dotnet_*` 的结果。⇒ 每个工具结果都叫一声，
      // 由调音台自己决定要不要拉（它有 400ms 去抖，且只在有在跑或正看着页签时真拉）。
      mixer.refreshJobsSoon();
      break;
    // ⚠️ **流式增量**（核心 2026-11）。只供显示：`blockIndex` + `deltaKind` 决定塞进哪一格，
    // 之后任何一条最终消息 / 步起止 / 状态 / 出错都会把它整块丢掉（见 timeline.applyDelta）。
    case "term.delta":
      tl.apply(p);
      break;
    // ⚠️ **一条调用开始跑了**（核心 2026-11-05）。它带来的是时间线上**第一样**关于这次调用的东西
    // ——比模型消息早得多（消息在步末才落盘）。交给时间线画成一张临时的「执行中」卡；
    // 这里**不**叫 `refreshJobsSoon`：调用刚开始跑，任务表还没变（结果成形才有 `job-…`）。
    case "tool.call.started":
      tl.apply(p);
      break;
    // Status itself is folded by model.onGlobalEvent (runs right after this) and redrawn in onRows.
    case "session.step.begin":
      // 新的一步 ⇒ 上一段临时正文作废（正常路径上 `message.appended` 已经收掉它；
      // 这一条保证「残留的临时气泡不会跨步活着」）。
      tl.clearLive();
      // 「执行中」那行同样跨不过步：上一步的调用要么已经随模型消息落盘（那张卡接手了结果），
      // 要么压根没落盘（被打断）——后一种情况下 `settleRunning` 会把结果画成孤儿，
      // 那是事实，不是残留。
      tl.settleRunning();
      S.retryNote = null;
      break;
    case "session.step.end":
      // 这一步结束了：拒答 / 空块那两条**不会发模型消息**，临时气泡只能在这里收。
      tl.clearLive();
      tl.settleRunning();
      S.retryNote = null;
      if (p.refused) tl.note("error", ["模型拒答了这一步", p.stopReason ? h("code", p.stopReason) : null]);
      break;
    case "session.state":
      // 落回非 Running ⇒ 这一步不再吐增量了；留着半个气泡就是对没发生的事撒谎。
      // 「执行中」那行同理：调用早该收尾了，还挂着「执行中」就是对没在跑的进程撒谎。
      // ⚠️ 这里只清**临时行**，不 `settleRunning`——`session.state` 是磁盘镜像、每步都发一条，
      // 在它上面判定「这条结果没主人了」太早（模型消息可能还在同一步的事件之后）。
      if (p.status !== "Running") { tl.clearLive(); tl.clearRunning(); }
      if (S.snap?.state) { S.snap.state.status = p.status; S.snap.state.turn = p.turn; }
      if (p.status !== "Running") S.retryNote = null;
      break;
    case "retry.attempt": {
      // One note per failing call, rewritten on each attempt — ten retries are not ten lines.
      // 单次上限来自 /providers 的缓存（会话的 providerId 在 /state 的 spec.model.providerId）：
      // 这一步会连着失败十来次，唯一能解释「为什么每次都卡在同一个时间点」的就是它。
      // ⚠️ 没配就不显示——缺键 = 协议默认，头不替核心编一个 100。
      const cap = providerTimeoutOf();
      const body = ["重奏 ", h("b.num", `${p.attempt} / ${p.maxAttempts}`), " · ", p.reason,
        h("span.dim", ` · ${(p.delayMs / 1000).toFixed(1)} 秒后再试`),
        cap ? h("span.dim", ` · 单次上限 ${cap} 秒`) : null];
      const nodes = body.filter((x) => x != null).map((x) => typeof x === "string" ? document.createTextNode(x) : x);
      if (S.retryNote?.isConnected) S.retryNote.querySelector("div").replaceChildren(...nodes);
      else S.retryNote = tl.note("retry", nodes);
      break;
    }
    case "axis.changed":
      if (S.snap) {
        S.snap.axes = { ...S.snap.axes, [p.axis]: p.value };
        // goal is derived from initiative; keep the header chip in sync without a refresh.
        if (p.axis === "initiative") S.snap.goal = { active: p.value === "goal" };
      }
      tl.note("axis", ["力度记号 · ", h("b", labelOfAxis(p.axis)), " → ", h("code", p.value)]);
      mixer.axis(p.axis, p.value);
      if (p.axis === "initiative") renderHead();
      break;
    case "spec.changed":
      if (S.snap?.spec) S.snap.spec.model = { ...S.snap.spec.model, ...p.model };
      tl.note("spec", ["换调 · ", h("code", (p.model?.providerId || "") + " / " + (p.model?.modelId || ""))]);
      renderHead(); mixer.refresh();
      break;
    case "error": {
      // 失败 ⇒ 这一段话**没有成为事实**（拒答 / 抛异常的步不落模型消息），
      // 临时气泡留着就是对没发生的事撒谎。
      tl.clearLive();
      if (S.retryNote?.isConnected) S.retryNote.classList.add("spent");
      S.retryNote = null;
      const content = [h("b", "不和谐音 · "), p.message];
      // 认得出「模型调用超时（N 秒）」时，给一条就地改大的路。判据用稳定片段 + 解析数字，
      // 不做整句匹配：核心改措辞时这里自然失效（只退化成普通红字），不会乱出按钮。
      const secs = timeoutOfMessage(p.message);
      if (secs) content.push(providerTimeoutFix(secs));
      tl.note("error", content);
      break;
    }
    case "session.compaction.completed":
      tl.note("compact", ["延长记号 · 上下文已压缩至 ", h("code", p.coveredThroughEventId), p.summaryTokens != null ? `（摘要 ${fmtTokens(p.summaryTokens)} tokens）` : ""]);
      mixer.refresh();
      break;
    case "session.reclaimed":
      tl.note("reclaim", ["回收 · ", p.reason]);
      break;
    case "approval.requested":
      tl.note("ask", [p.askKind === "permission" ? "等你授权" : "等你回答", "——见下方提示卡"]);
      break;
    case "approval.resolved":
      tl.note("ask", ["询问已了结 · ", h("code", p.outcome)]);
      break;
    case "usage.updated":
      mixer.usage(p);
      break;
    case "session.archived":
      if (S.snap?.spec) { if (p.archivedAt) S.snap.spec.archivedAt = p.archivedAt; else delete S.snap.spec.archivedAt; }
      markArchived(p.sessionId, !!p.archivedAt);
      renderHead(); renderList();
      break;
    case "plan.updated":
      // 与 /state.plan、GET /plan 逐字同形；只交给 mixer 重画，不往历史里塞记号。
      if (p.sessionId === app.current) mixer.plan(p.plan);
      break;
    case "session.deactivated":
      scheduleRefresh();
      break;
  }
}

function labelOfAxis(name) {
  return S.snap?.axisDefinitions?.find((d) => d.name === name)?.label || app.axes?.axes?.find((d) => d.name === name)?.label || name;
}

/** 本会话提供商的「调用超时」配置（null = 没配，由协议自己的默认值管）。 */
function providerTimeoutOf() {
  const pid = S.snap?.spec?.model?.providerId;
  const p = pid ? app.providers?.find((x) => x.id === pid) : null;
  return p?.timeoutSeconds || null;
}

/** 「模型调用超时（600 秒）」→ 600。只认这个稳定片段，认不出就返回 null。 */
function timeoutOfMessage(message) {
  const m = /模型调用超时[（(]\s*(\d+)\s*秒/.exec(String(message || ""));
  return m ? Number(m[1]) : null;
}

/** 超时失败的就地改大：把该提供商调到两倍（下一次调用生效，不用重建会话）。 */
function providerTimeoutFix(seconds) {
  const pid = S.snap?.spec?.model?.providerId;
  if (!pid) return null;
  const next = seconds * 2; // 越界（> 1800）时核心会拒，理由照它的 reason 显示——头不手抄区间
  const btn = h("button.btn.btn-sm.btn-ghost", { type: "button" }, `把「${pid}」的调用超时调到 ${next} 秒`);
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const ack = await cmd({ kind: "provider.upsert", id: pid, timeoutSeconds: next },
      { ok: `已把「${pid}」调到 ${next} 秒 · 下一次调用生效` });
    if (ack.accepted) refreshProviders(); else btn.disabled = false;
  });
  return h("div.mt", btn);
}

/**
 * 「有一行变了」的扇出**合并到一帧**。
 *
 * 为什么要有这条闸（2026-12-06）：核心每步会连着发 `session.phase` / `step.begin` / `step.end` /
 * `approval.*`，`onRows` 原来对**每一条**都跑一遍 `renderList()`（整棵节目单对账）+ `renderHead()`
 * （整块头部连同概览屏一起重建）。内容多数时候一个字都没变，画的却是同一块 DOM：白算，
 * 而且整块换掉意味着焦点、hover、`title` 提示全部重来一次。
 * ⇒ 现在同一帧里只画一次（帧率天花板 = 屏幕的帧率），最后一条事件之后最多等一帧。
 * ⚠️ 页面隐藏时 rAF 不跑：那时本来就没人看，切回来时挂起的那一次会立刻补上。
 */
const RQ = { raf: 0, cues: false };

function queueRows(withCues) {
  if (withCues) RQ.cues = true;
  if (RQ.raf) return;
  RQ.raf = requestAnimationFrame(flushRows);
}

function flushRows() {
  RQ.raf = 0;
  const cues = RQ.cues;
  RQ.cues = false;
  tag("L:rows");
  renderList();
  if (cues) renderCues();
  if (!app.current) { renderIdle(); return; }
  if (S.snap) { renderHead(); renderPerf(); }
}

/** Everything on the stage that shows "running / waiting / retrying" redraws from the shared row here. */
function onRows() { queueRows(false); }

// ---------------- performance indicator ----------------
let perfKey = "";
function renderPerf() {
  syncComposer();
  const r = app.sessions.get(app.current) || {};
  // ⚠️ 判据是相位，不是 status：核心每步结束都会发一条 session.state
  // （值取当时的 State.Status），照它判会让这条提示一步闪一次——那正是「演奏中偶尔消失」。
  const ph = phaseOf(app.current);
  const active = ph === "generating" || ph === "tools" || ph === "waiting";
  if (!active) { clearInterval(S.perfTimer); perfKey = ""; S.perf.hidden = true; tag("L:perf:out"); return; }
  // Rebuild only when the shape changes, so the timer text does not flicker on every row event.
  const key = r.retry ? `retry:${r.retry.attempt}` : ph;
  S.perf.hidden = false;
  S.perf.classList.toggle("retrying", !!r.retry);
  S.perf.classList.toggle("tools", !r.retry && ph === "tools");
  if (key === perfKey) { tag("L:perf:out"); return; }
  perfKey = key;
  clearInterval(S.perfTimer);
  const t = h("span.perf-t.num");
  const label = r.retry ? `重奏 ${r.retry.attempt}/${r.retry.max}`
    : ph === "tools" ? "排练"
      : ph === "waiting" ? "候场"
        : "谱曲";
  swap(S.perf,
    h("span.perf-eq", { "aria-hidden": "true" }, h("i"), h("i"), h("i"), h("i"), h("i")),
    h("span.perf-l", label),
    r.retry ? h("span.perf-why", { title: r.retry.reason }, r.retry.reason) : null,
    t,
    h("span.sp"),
    ph !== "waiting" ? h("button.btn.btn-sm.btn-ghost", { type: "button", onclick: () => interrupt() }, "■ 中断") : null);
  const tick = () => {
    tag("T:perf");
    const row = app.sessions.get(app.current) || {};
    if (row.retry) {
      const left = row.retry.until - Date.now();
      t.textContent = left > 0 ? `${(left / 1000).toFixed(1)}s 后再试` : "再试中…";
    } else t.textContent = row.stepAt ? fmtDur(Date.now() - row.stepAt) : "";
  };
  tick();
  S.perfTimer = setInterval(tick, 200);
  tag("L:perf:out");
}
// ---------------- composer ----------------
function autosize() {
  const t = S.input;
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 260) + "px";
}
const saveDraft = debounce(() => {
  if (!app.current) return;
  tag("T:draft");
  const v = S.input.value;
  if (v) store.set("draft." + app.current, v); else store.del("draft." + app.current);
}, 250);

function syncComposer() {
  const ph = phaseOf(app.current);
  const run = ph === "generating" || ph === "tools";
  // ⚠️ 先比再写：这两个都是**每次行广播**都会走到的格子，`hidden = false` 或写一段一样的
  // 文字也会记一次属性 / 文本变化（而它多半一个字都没变）。
  if (S.stopBtn.hidden === run) S.stopBtn.hidden = !run;
  const text = run ? (ph === "tools" ? "排练中；发送 = 排进队列" : "谱曲中发送 = 排进队列，下一步推进") : "";
  if (S.qInfo.textContent !== text) S.qInfo.textContent = text;
}

// ---- 附件：加、画、清 ----
//
// ⚠️ **上限与核心那条同数**（`ControlServer.MaxUploadBytes` 32 MiB）：在这里先拒，
// 是因为「传了 200 MB 才被 413」纯属浪费用户的上行带宽——而 413 那句话他还要再读一遍。
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function addFiles(files) {
  const room = files.filter((f) => {
    if (!f.type.startsWith("image/")) { toast(`「${f.name || "粘贴的内容"}」不是图片（${f.type || "未知类型"}）`, "err"); return false; }
    if (f.size > MAX_IMAGE_BYTES) { toast(`「${f.name}」有 ${fmtNum(f.size)} 字节，超过 ${MAX_IMAGE_BYTES / 1048576} MiB 上限`, "err"); return false; }
    return true;
  });
  for (const f of room) S.files.push({ id: uid(), file: f, type: f.type, url: URL.createObjectURL(f) });
  renderFiles();
  if (room.length) S.input.focus();
}

function renderFiles() {
  S.filesRow.hidden = S.files.length === 0;
  S.filesRow.replaceChildren(
    h("span.composer-files-label.eyebrow", `附件 ${S.files.length}`),
    ...S.files.map((f) => h("div.composer-chip", { title: f.file.name || f.type },
      h("img", { src: f.url, alt: "" }),
      h("span.chip-name", f.file.name || "粘贴的图"),
      h("button.chip-x", {
        type: "button", "aria-label": "移除", onclick: () => {
          URL.revokeObjectURL(f.url);
          S.files = S.files.filter((x) => x.id !== f.id);
          renderFiles();
        },
      }, "×"))));
}

function clearFiles() {
  for (const f of S.files) URL.revokeObjectURL(f.url);
  S.files = [];
  renderFiles();
}

/**
 * 发出去。⚠️ **一条消息 = 一串块**（`01` §3.6）：文本一块、每张图一块，顺序就是用户看到的顺序。
 * ⚠️ 图片先上传再发（核心只认库里已有的地址）；任何一步失败都**不发**——
 * 发一条少了图的消息比不发更糟（模型会以为你只说了那句话）。
 */
async function send() {
  const text = S.input.value.trim();
  const id = app.current;
  if ((!text && S.files.length === 0) || !id) return;
  const waiting = [...app.approvals.values()].find((a) => a.sessionId === id);
  if (waiting) {
    const ok = await confirmDlg({ title: "顶替这次询问？", body: "它还在等你回答。直接发新消息会把那次询问作废（模型会看到「用户没回答，说了别的」）。", ok: "照发" });
    if (!ok) return;
  }

  S.sendBtn.disabled = true;
  try {
    const blocks = [];
    if (text) blocks.push({ kind: "text", text });

    for (const f of S.files) {
      // ⚠️ `file` 直接当 body 发（Blob 就是字节），`Content-Type` 用**浏览器的判断**：
      // 核心会再按 magic 认一次，两处不一致时以核心为准（它回执里的 mediaType）。
      let receipt;
      try { receipt = await app.core.postBytes("/files", f.file, f.type); }
      catch (e) { toast("这张图没上传成功：" + (e.message || "核心拒绝了"), "err"); return; }

      blocks.push({ kind: "image", sha256: receipt.ref, mediaType: receipt.mediaType || f.type });
    }

    const ack = await cmd({ kind: "session.send", sessionId: id, blocks }, { quiet: true });
    if (ack.accepted) {
      S.input.value = "";
      clearFiles();
      store.del("draft." + id);
      autosize();
      S.tl?.scrollEnd();
    }
  } finally {
    S.sendBtn.disabled = false;
  }
}

async function interrupt() {
  if (!app.current) return;
  const ack = await cmd({ kind: "session.interrupt", sessionId: app.current }, { ok: "已中断" });
  if (ack.accepted) S.tl?.note("interrupt", "休止 · 你让它停下了");
}

export function focusComposer() { if (!S.composer.hidden) S.input.focus(); }

// ---------------- cues (pending approvals for this session) ----------------
let cueSeq = 0;
async function renderCues() {
  if (!S.cues) return;
  const my = ++cueSeq;
  const id = app.current;
  const mine = [...app.approvals.values()].filter((a) => a.sessionId === id);
  for (const c of [...S.cues.children]) if (!mine.some((a) => a.askId === c.dataset.askId)) c.remove();
  for (const a of mine) {
    if (S.cues.querySelector(`[data-ask-id="${a.askId}"]`)) continue;
    await hydrate(a);
    if (my !== cueSeq || app.current !== id || S.cues.querySelector(`[data-ask-id="${a.askId}"]`)) continue;
    const card = cueCard(a, { onDone: () => setTimeout(() => card.remove(), 400) });
    S.cues.append(card);
    // 收起着的卡里没有可见的输入框：焦点给「展开」，别丢给一个 display:none 里的 textarea。
    const target = card.querySelector('.cue-fold[aria-expanded="false"]') || card.querySelector("input,textarea,button.btn-ok,button.btn-primary");
    target?.focus({ preventScroll: true });
  }
  S.root.classList.toggle("has-cue", mine.length > 0);
  if (S.snap) renderHead();
}
// ---------------- new session ----------------
export async function newSessionDialog(presetDir) {
  if (!app.providers.length) {
    const go = await confirmDlg({ title: "先配一个提供商", body: "核心没有提供商时不能建会话。去后台配一个？", ok: "去后台" });
    if (go) app.bus.emit("goto", "greenroom");
    return;
  }
  const dir = presetDir || dirOf(app.current && app.sessions.get(app.current)?.projectKey) || app.info?.workingDirectory || "";
  const title = h("input.inp", { placeholder: "比如：重构登录流程", "aria-label": "标题" });
  const cwd = h("input.inp.mono", { value: dir, "aria-label": "工作目录", spellcheck: false });
  const preset = h("select.sel", { "aria-label": "预设" }, h("option", { value: "" }, "（不指定 · 内置模板）"));
  const timeout = h("input.inp.num", { type: "number", min: 1, placeholder: "不超时", "aria-label": "询问超时（分钟）" });
  const browser = h("div.dirb");
  const err = h("div.form-err", { role: "alert" });
  refreshPresets().then((list) => { for (const p of list) preset.append(h("option", { value: p }, p)); });

  const form = h("form.newsess",
    h("p.dim", "标题只能在这里起一次——核心此后没有改名命令。"),
    h("label.field", h("span", h("b", "标题")), title),
    h("label.field", h("span", h("b", "工作目录"), " · 决定会话属于哪个项目（核心所在设备上的路径）"), h("div.row", cwd, h("button.btn.btn-sm", { type: "button", onclick: () => browse(cwd.value) }, "浏览…"))),
    browser,
    h("div.grid2",
      h("label.field", h("span", "系统提示词预设"), preset),
      h("label.field", h("span", "询问超时（分钟）"), timeout)),
    err,
    h("div.dlg-actions",
      h("button.btn.btn-ghost", { type: "button", onclick: () => m.close() }, "取消"),
      h("button.btn.btn-primary", { type: "submit" }, "开始演奏")));
  const m = modal("新乐章", form);
  title.focus();

  async function browse(path) {
    browser.classList.add("open");
    swap(browser, h("div.dim", "读取中…"));
    try {
      const q = path ? "?path=" + encodeURIComponent(path) : "";
      const d = await app.core.get("/directories" + q);
      const items = d.directories || [];
      swap(browser,
        h("div.dirb-h",
          d.parent != null || d.current ? h("button.btn.btn-ghost.btn-sm", { type: "button", onclick: () => browse(d.parent || "") }, "↑ 上一级") : null,
          h("code.dirb-cur", d.current || "盘符"),
          h("span.sp"),
          d.current ? h("button.btn.btn-sm.btn-ok", { type: "button", onclick: () => { cwd.value = d.current; browser.classList.remove("open"); clear(browser); } }, "选这里") : null),
        d.error ? h("div.form-err", d.error) : null,
        h("ul.dirb-list", ...items.map((x) => h("li", h("button", { type: "button", onclick: () => browse(x.path), ondblclick: () => { cwd.value = x.path; } }, "▸ ", x.name)))),
        !items.length && !d.error ? h("div.dim", "（没有子目录）") : null);
    } catch (e) {
      swap(browser, h("div.form-err", e.message), h("button.btn.btn-sm", { type: "button", onclick: () => browse("") }, "从盘符开始"));
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const payload = { kind: "session.create" };
    if (title.value.trim()) payload.title = title.value.trim();
    if (cwd.value.trim()) payload.cwd = cwd.value.trim();
    if (preset.value) payload.preset = preset.value;
    const t = parseInt(timeout.value, 10);
    if (t > 0) payload.askTimeoutMinutes = t;
    const ack = await app.core.command(payload);
    if (!ack.accepted) { err.textContent = ack.reason || "被拒绝了"; return; }
    if (ack.note && payload.cwd) rememberDir(ack.note, payload.cwd);
    else if (payload.cwd) projectKeyOf(payload.cwd).then((pk) => rememberDir(pk, payload.cwd));
    m.close();
    toast("新乐章已就位", "ok");
    await refreshSessions();
    setCurrent(ack.sessionId);
  });
}
