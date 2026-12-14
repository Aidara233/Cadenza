// Cadenza · model — global store over the core: sessions, projects, approvals, registries.
import { Emitter, store, toast, fmtDur } from "./util.js";
import { projectKeyOf } from "./core.js";
import { mark, tag } from "./watchdog.js";

export const app = {
  core: null,
  bus: new Emitter(),
  info: null,
  health: null,
  axes: null,                 // GET /axes
  providers: [],
  schema: null,
  network: null,              // GET /network-config（核心没有这个端点时为 null）
  shell: null,                // GET /shell-config（核心没有这个端点时为 null）
  presets: [],                // parsed from preset.list note
  sessions: new Map(),        // sessionId -> row from GET /sessions (+ /sessions/archived 勾着时) + local hints
  // 归档会话的 id。核心 2026-10-29 起把归档那份从 `/sessions` 里摘了出去 ⇒ 这里存的是
  // 「本机认为哪几条已归档」：新核心的行自带 `archivedAt`（对账见 refreshSessions），
  // 旧核心只有这一份，另外还兼任「刚归档、还没刷新到」的乐观标记。
  archived: new Set(store.get("archived", [])),
  showArchived: store.get("showArchived", false),  // 节目单要不要拉并画出归档会话
  archivedError: null,        // 上一次拉 /sessions/archived 的失败原因（404 不算：那是旧核心）
  projects: new Map(),        // pk -> { pk, dir }
  approvals: new Map(),       // askId -> { sessionId, askId, askKind, items, remember, deadlineAt, toolName, partial }
  current: null,              // open sessionId
  view: "stage",
};

const dirs = store.get("projectDirs", {});
export function rememberDir(pk, dir) {
  if (!pk || !dir || dirs[pk] === dir) return;
  dirs[pk] = dir;
  store.set("projectDirs", dirs);
  const p = app.projects.get(pk);
  if (p) { p.dir = dir; app.bus.emit("sessions"); }
}
export const dirOf = (pk) => app.projects.get(pk)?.dir || dirs[pk] || null;

let subscribedProjects = new Set();

export async function loadRegistries() {
  const c = app.core;
  const [info, health, axes, providers, schema, network, shell] = await Promise.allSettled([
    c.get("/info"), c.get("/health"), c.get("/axes"), c.get("/providers"), c.get("/provider-schema"),
    c.get("/network-config"), c.get("/shell-config"),
  ]);
  if (info.value) {
    app.info = info.value;
    const pk = await projectKeyOf(info.value.workingDirectory);
    rememberDir(pk, info.value.workingDirectory);
    app.homePk = pk;
  }
  if (health.value) app.health = health.value;
  if (axes.value) app.axes = axes.value;
  if (providers.value) app.providers = providers.value;
  if (schema.value) app.schema = schema.value;
  // Older cores have no /network-config — null means "this core can't do web tools".
  if (network.value) app.network = network.value;
  // Same for /shell-config — null means "this core has no shell tool".
  if (shell.value) app.shell = shell.value;
  app.bus.emit("registries");
}

export async function refreshNetwork() {
  try { app.network = await app.core.get("/network-config"); app.bus.emit("network"); }
  catch { app.network = null; app.bus.emit("network"); }
  return app.network;
}

export async function refreshShell() {
  try { app.shell = await app.core.get("/shell-config"); app.bus.emit("shell"); }
  catch { app.shell = null; app.bus.emit("shell"); }
  return app.shell;
}

export async function refreshProviders() {
  try { app.providers = await app.core.get("/providers"); app.bus.emit("providers"); } catch { }
}

export async function refreshPresets() {
  const ack = await app.core.command({ kind: "preset.list" });
  if (!ack.accepted) return app.presets;
  const note = ack.note || "";
  app.presets = /还没有预设/.test(note) ? [] : note.split(" / ").map((s) => s.trim()).filter(Boolean);
  app.bus.emit("presets");
  return app.presets;
}

// ---------------- 归档会话 ----------------
// 核心 2026-10-29 起换了这个的拉法：`GET /sessions` 只回答**未归档**的那些，归档那份单独走
// `GET /sessions/archived`（行形状逐字相同，`ArchivedAt` 有值）。
//
// ⚠️ 所以「一个端点拿全 + 本地过滤」的旧写法在新核心上会**一条归档都画不出来**：过滤逻辑还在，
// 但那些行根本不在列表里。⇒ 默认仍然只拉未归档（首屏与 15 秒轮询不背归档那一坨），
// 勾上「显示已归档」才多打一次那个端点。
// ⚠️ 旧核心没有 `/sessions/archived`（404）且归档的仍混在 `/sessions` 里 ⇒ 404 按旧行为退回，
// 不当事、不报错。
export function markArchived(id, on) {
  if (!id) return;
  if (app.archived.has(id) === !!on) return;
  if (on) app.archived.add(id); else app.archived.delete(id);
  store.set("archived", [...app.archived]);
}
export const isArchived = (id) => app.archived.has(id);

/** 归档那一份。读不出来只影响归档视图，不该把活动会话的列表一起拖下水。 */
async function fetchArchivedRows() {
  try {
    const rows = await app.core.get("/sessions/archived");
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    // 404 = 这个核心还没有这个端点（归档的仍在 `/sessions` 里），不是错。
    if (error?.status !== 404) app.archivedError = error?.message || "读不出来";
    return [];
  }
}

/**
 * 「显示已归档」开关。**拉取跟着它走**：关着就一条归档的都不请求，打开时补一次。
 * 拉不到（真出错，不是旧核心的 404）就把开关拨回去——勾上了却一条都画不出来是个谎。
 */
export async function setShowArchived(on) {
  on = !!on;
  if (app.showArchived === on) return;
  app.showArchived = on;
  store.set("showArchived", on);
  app.archivedError = null;
  app.bus.emit("sessions");
  await refreshSessions();
  if (on && app.archivedError) {
    const why = app.archivedError;
    app.archivedError = null;
    app.showArchived = false;
    store.set("showArchived", false);
    app.bus.emit("sessions");
    toast("归档会话读取失败：" + why, "err", 6000);
  }
}

/** GET /sessions（+ 勾着时的 /sessions/archived）— 两个都不激活会话，可轮询。 */
export async function refreshSessions() {
  // ⚠️ **单飞**：15 秒那一轮、`scheduleRefresh`、事件后的补救会同时来（工具连发时尤其明显）。
  // 几份 `/sessions` 叠着跑时，后到的那份不过比先到的旧一点，却会把行改回去——表现是
  // 节目单/头部「一抖一抖地倒回去」，白烧的请求另算。同一时刻只跑一份，其余直接等它。
  if (refreshing) return refreshing;
  refreshing = refreshSessionsNow().finally(() => { refreshing = null; });
  return refreshing;
}
let refreshing = null;

async function refreshSessionsNow() {
  tag("T:refresh");
  const started = Date.now();
  let rows, pks;
  try { [rows, pks] = await Promise.all([app.core.get("/sessions"), app.core.get("/projects")]); }
  catch { return; }
  const all = Array.isArray(rows) ? rows.slice() : [];
  if (app.showArchived) all.push(...await fetchArchivedRows());
  // 「这份快照到底改了什么」——什么都没改就**不发广播**（见函数末尾那段）。
  // 判据是**视图真的会读的那些格**（节目单 / 头部 / 顶栏 / 标签题都读这张表）：多一格就多一次
  // 无谓的比对，少一格则那一格会停住不刷新。
  let changed = false;
  const seen = new Set();
  for (const r of all) {
    seen.add(r.sessionId);
    const prev = app.sessions.get(r.sessionId);
    const before = rowKey(prev);
    const next = { ...prev, ...r, title: r.title, ask: r.ask?.askId ? r.ask : null, archivedAt: r.archivedAt || null };
    // ⚠️ `unreadable` 那一格**必须显式重置**：`{...prev, ...r}` 只覆盖「r 里有的键」，
    // 而读得出来的行**根本没有这个键** ⇒ 一个曾经读不出来、后来（换了核心/修好了）读得出来的会话
    // 会把旧值留在那份合并里，节目单上一直写着「读不出来」，直到刷新页面。
    next.unreadable = r.unreadable || null;
    // 子会话关系来自快照；核心字段可能在旧构建中缺省，缺省时保留已知关系。
    if (prev?.parentSessionId && !("parentSessionId" in r)) next.parentSessionId = prev.parentSessionId;
    // /sessions 不携带前端的持续时间字段；快照合并必须保留，否则 15 秒轮询会把运行计时冲掉。
    if (prev?.runSince && !r.runSince) next.runSince = prev.runSince;
    if (prev?.runElapsedMs != null && r.runElapsedMs == null) next.runElapsedMs = prev.runElapsedMs;
    // /sessions 的 status 是每步磁盘镜像，会在连续运行中短暂落回 Idle。
    // 运行计时只在 session.phase 事件里开始/结束；刷新快照不判定相位。
    if (prev?.liveAt > started) {
      // An event arrived while this snapshot was in flight: the snapshot is older than what we know.
      next.status = prev.status; next.turn = prev.turn; next.ask = prev.ask;
    } else if (next.status !== "Running") {
      next.retry = null; next.stepAt = null;
    }
    app.sessions.set(r.sessionId, next);
    if (before !== rowKey(next)) changed = true;
    // 行说它归档了 ⇒ 记进本地那份；说没归档 ⇒ 忘掉。这是归档/取消归档（可能是别的窗口干的）
    // 唯一会对账的地方：行的 `ArchivedAt` 是核心关于这一条的事实。
    markArchived(r.sessionId, !!r.archivedAt);
  }
  // ⚠️ 归档的在新契约里不在 `/sessions` 里 ⇒「没出现在列表里」不再等于「它没了」。
  // 正在打开的那一场必须留着，否则一取消勾选、或者 15 秒那一轮轮询，头部就按「没有这一行」画
  // （相位、运行计时、子会话关系全掉）。真被删掉的会话，`current` 早被 `del()` 清空了。
  for (const id of [...app.sessions.keys()]) if (!seen.has(id) && id !== app.current) { app.sessions.delete(id); changed = true; }
  for (const pk of pks) if (!app.projects.has(pk)) { app.projects.set(pk, { pk, dir: dirs[pk] || null }); changed = true; }
  for (const pk of [...app.projects.keys()]) if (!pks.includes(pk)) { app.projects.delete(pk); changed = true; }

  const asksBefore = askKey();

  // Asks seen in the list but not via events (e.g. after a core restart): keep a partial entry.
  for (const r of app.sessions.values()) {
    if (r.ask && !app.approvals.has(r.ask.askId)) {
      app.approvals.set(r.ask.askId, {
        sessionId: r.sessionId, askId: r.ask.askId, askKind: r.ask.kind, toolName: r.ask.toolName,
        deadlineAt: r.ask.deadlineAt, items: null, remember: [], partial: true,
      });
    }
  }
  for (const [askId, a] of app.approvals) {
    const r = app.sessions.get(a.sessionId);
    if (!r || r.ask?.askId !== askId) app.approvals.delete(askId);
  }
  syncSubscriptions();
  // ⚠️ **没改就不广播**（2026-12-06）：15 秒那一轮轮询在闲着的页面上拿回来的是一模一样的东西，
  // 而一次 `emit("sessions")` 会让舞台整棵节目单对账、头部整块重画、状态栏与顶栏各重画一遍。
  // 「刷新频率太高、渲染负担没必要」的很大一部分就是这条——**数据没变，却按变了一样重画**。
  // 事件那条路（`onGlobalEvent`）不受影响：它只在真的改了行的时候才 emit。
  if (changed) { app.bus.emit("sessions"); tag("E:sessions"); }
  if (askKey() !== asksBefore) { app.bus.emit("approvals"); tag("E:approvals"); }
  tag("T:refresh:out");
}

/**
 * 一行里**视图会读**的那些格拼成一行签名（`refreshSessionsNow` 用它判断「这份快照改了什么」）。
 * 只放这些格：`retry` / `stepAt` / `runSince` / `doneAt` / `lastError` 是本地由事件推出来的，
 * 快照会保留或清掉它们（清掉也是可见的变化，所以要带上）。
 */
function rowKey(r) {
  if (!r) return "";
  return [
    r.status, r.turn, r.title, r.parentSessionId, r.projectKey,
    r.archivedAt, r.unreadable, r.active === false ? 0 : 1,
    r.ask?.askId, r.ask?.kind, r.ask?.deadlineAt,
    r.retry ? r.retry.attempt + "/" + r.retry.max : "", r.stepAt || 0,
    r.runSince ? 1 : 0,
  ].join("\u0001");
}

/** 询问表里**有哪几条**（内容由 `approval.requested` 带进来，这里只同步「谁还在等着」）。 */
const askKey = () => [...app.approvals.keys()].sort().join(",");

// ---------------- subscriptions ----------------
// project:* for list changes; session:* for every session that is in memory (only those can run)
// plus the open one. Status events (state / step / error / retry) are published ONLY on the
// session stream, so a row whose stream we do not hear can never leave "Running" on its own.
let subscribedSessions = new Set();

function syncSubscriptions() {
  const want = new Set([...app.projects.keys()].map((pk) => "project:" + pk));
  for (const t of want) if (!subscribedProjects.has(t)) app.core.subscribe(t);
  for (const t of subscribedProjects) if (!want.has(t)) app.core.unsubscribe(t);
  subscribedProjects = want;

  const ws = new Set();
  // ⚠️ 读不出来的那一行（`status: "Unreadable"`）**不订阅**：它根本没有流可听，而下面那条
  // `status !== "Idle"` 会把它当成「值得听」的那一类拉进来（订阅一个不存在的流是空转）。
  for (const r of app.sessions.values()) if (!r.unreadable && (r.active || r.status !== "Idle" || r.sessionId === app.current)) ws.add(r.sessionId);
  for (const id of ws) if (!subscribedSessions.has(id) && id !== app.current) app.core.subscribe("session:" + id);
  for (const id of subscribedSessions) if (!ws.has(id) && id !== app.current) app.core.unsubscribe("session:" + id);
  subscribedSessions = ws;
}

/** The open session subscribes with its snapshot's highWater; model keeps it afterwards if it is active. */
export function watchSession(id, since) {
  app.core.subscribe("session:" + id, since);
  subscribedSessions.add(id);
}
export function unwatchSession(id) {
  const r = app.sessions.get(id);
  if (r && (r.active || r.status !== "Idle")) return; // still worth hearing
  app.core.unsubscribe("session:" + id);
  subscribedSessions.delete(id);
}

export function resetSubscriptions() { subscribedProjects = new Set(); subscribedSessions = new Set(); }

// ---------------- the one reducer ----------------
/**
 * Every event that changes "is it running / waiting / failed" goes through here, whichever stream it came on.
 * Views never keep their own copy; they read app.sessions and listen to bus "sessions".
 * Row fields: status · phase · turn · ask · stepAt (step start, ms) · runSince / runElapsedMs (one Idle-to-Idle interval, including Waiting) · retry {attempt,max,reason,until} · lastError {message,at}
 *
 * status 是协议原话（Running / WaitingForInput / Idle），phase 是**核心报的活动相位**：
 * 核心发 `session.phase`（Generating / Tools / Waiting / Idle，见 `Kernel/SessionPhase`），
 * 头**只显示、不派生**——模型调用与工具执行的边界只有核心知道，这里推出来的东西
 * 在核心改判据那天会静默分叉。旧核心不发这条时，才退回按 status 猜一个。
 */
export function onGlobalEvent(p, topic) {
  mark("evt:" + p.kind);
  const id = p.sessionId;
  const r = id ? app.sessions.get(id) : null;
  const touch = () => { if (r) r.liveAt = Date.now(); };
  let rows = false, asks = false;
  switch (p.kind) {
    case "session.created":
    case "session.deleted":
    case "session.archived":
    case "session.deactivated":
      if (topic.startsWith("project:")) scheduleRefresh();
      break;
    case "session.step.begin":
      if (r) {
        touch(); r.status = "Running"; r.stepAt = Date.parse(p.at) || Date.now(); r.retry = null; r.lastError = null; r.active = true;
        // 第一步开始时启动整段运行计时；后续 step.begin 沿用同一个起点。
        if (!r.runSince) { r.runElapsedMs = 0; r.runSince = Date.parse(p.at) || Date.now(); }
        rows = true;
      }
      break;
    case "session.step.end":
      if (r) { touch(); r.stepAt = null; r.retry = null; rows = true; }
      break;
    case "message.appended":
    case "tool.result.appended":
      // 只记账（liveAt 挡快照回写）：相位由核心的 `session.phase` 报，这里不推。
      // ⚠️ 也**不 emit "sessions"**：这两个事件不改节目单上的任何字，而 emit 会让
      // renderList() 整列重建 —— 行元素一换，CSS 的 bob 动画就从 0% 重跳一次。
      // 工具执行期间每个结果来一发，看起来就是每 0.2 秒抽一下。
      if (r) touch();
      break;
    case "session.phase": {
      // 四态由核心判（Kernel/SessionPhase）。头只把字符串落成小写键，不派生。
      if (r) {
        const prev = r.phase;
        const hadRunSince = !!r.runSince;
        touch();
        // 核心说不在等（Generating / Tools / Idle）⇒ 本地那条 ask 作废：
        // 中断、拒答、询问被顶替这几条路都不会再补一条 approval.resolved。
        if (r.ask && p.phase && p.phase !== "Waiting") { dropAsk(r.ask.askId); r.ask = null; }
        if (typeof p.phase === "string") {
          const wasActive = r.phase === "Generating" || r.phase === "Tools" || r.phase === "Waiting";
          const isActive = p.phase === "Generating" || p.phase === "Tools" || p.phase === "Waiting";
          const now = Date.now();
          // 一段连续运行从 Idle -> 任意活动相位开始，到回到 Idle 结束；Generating / Tools / Waiting
          // 之间的切换都属于同一段，核心每步发的 session.state=Idle 不参与计时。
          if (!wasActive && isActive && !hadRunSince) { r.runElapsedMs = 0; r.runSince = now; }
          else if (wasActive && !isActive) {
            if (r.runSince) r.runElapsedMs = (r.runElapsedMs || 0) + Math.max(0, now - r.runSince);
            r.runSince = null;
          } else if (isActive && !r.runSince) r.runSince = now; // 页面重连时恢复观测
          r.phase = p.phase;
        }
        if (typeof p.turn === "number") r.turn = p.turn;
        // 「跑完了、你还没看过」：从有活计落回 Idle，而且不是当前开着的那一场。
        // ⚠️ 只由「打开会话」清掉（见 stage.js 的 open）——那是「检查过进度」这个动作本身，
        //    不是时间到了自动消失：没看过的会话不该自己变暗。
        if (p.phase === "Idle" && (prev === "Generating" || prev === "Tools") && r.sessionId !== app.current) {
          r.doneAt = Date.now();
        }
        rows = true;
      }
      break;
    }
    case "session.state":
      if (r) {
        touch();
        r.status = p.status; r.turn = p.turn;
        if (p.status !== "Running") { r.stepAt = null; r.retry = null; }
        if (p.status !== "WaitingForInput" && r.ask) { dropAsk(r.ask.askId); r.ask = null; }
        rows = true;
      }
      break;
    case "retry.attempt":
      if (r) { touch(); r.status = "Running"; r.retry = { attempt: p.attempt, max: p.maxAttempts, reason: p.reason, until: Date.now() + (p.delayMs || 0) }; rows = true; }
      break;
    case "axis.changed":
      // Only initiative changes what a row shows, and it matters for background sessions too:
      // finish_goal flips the axis from inside the step, so no /sessions refresh is guaranteed.
      if (r && p.axis === "initiative") { touch(); r.goal = { active: p.value === "goal" }; rows = true; }
      break;
    case "error":
      // The core rolls its own status back to the persisted one but publishes only `error`
      // (no session.state). A failed step never leaves the session waiting, so it is idle now;
      // the follow-up refresh confirms against the core.
      if (r) {
        touch();
        r.lastError = { message: p.message, at: Date.now() };
        if (r.status === "Running") r.status = "Idle";
        // 失败/被杀的步不会再有下文：本地那条 ask 一并撤掉，否则会一直显示「等你」。
        if (r.ask) { dropAsk(r.ask.askId); r.ask = null; }
        r.stepAt = null; r.retry = null; rows = true;
        scheduleRefresh(400);
      }
      if (topic.startsWith("session:") && id !== app.current) toast(`「${titleOf(id)}」出错了：${p.message}`, "err", 6000);
      break;
    case "approval.requested":
      app.approvals.set(p.askId, {
        sessionId: id, askId: p.askId, askKind: p.askKind, items: p.items,
        remember: p.remember || [], deadlineAt: p.deadlineAt, toolName: toolNameOf(p), partial: false,
      });
      if (r) { touch(); r.status = "WaitingForInput"; r.ask = { askId: p.askId, kind: p.askKind, deadlineAt: p.deadlineAt }; r.stepAt = null; r.retry = null; rows = true; }
      if (topic === "approvals" && id !== app.current) toast(`会话「${titleOf(id)}」在等你回答`, "warn");
      asks = true;
      break;
    case "approval.resolved":
      // Arrives on two streams; idempotent. The local cue may already have dropped the entry —
      // the row must still leave "waiting" (that was the stuck-𝄐 bug).
      dropAsk(p.askId);
      if (r && r.ask?.askId === p.askId) {
        touch(); r.ask = null;
        // No session.state follows a cancel / supersede; an answer is followed by step.begin.
        if (r.status === "WaitingForInput") r.status = "Idle";
        rows = true;
      }
      asks = true;
      break;
  }
  if (rows) { if (p.kind === "session.state" || p.kind === "session.step.begin") syncSubscriptions(); app.bus.emit("sessions"); tag("E:sessions"); }
  if (asks) { app.bus.emit("approvals"); tag("E:approvals"); }
}

function dropAsk(askId) { app.approvals.delete(askId); }

/** Local optimistic transitions (cue answered / interrupt sent) go through the same row. */
export function markLocal(id, patch) {
  const r = app.sessions.get(id);
  if (!r) return;
  Object.assign(r, patch, { liveAt: Date.now() });
  app.bus.emit("sessions");
}

/**
 * 从 `/state` 快照补一行。**归档会话不在 `/sessions` 里的那个洞由它填**：节目单与头部要的
 * 是「这是哪一场、归哪个项目、父子关系、在不在等」，而这些 `/state` 逐格都有。
 * 只在真的缺这一行时调用（`open()` 打开一条没列出来的会话时）。
 */
export function seedRowFromSnapshot(id, snap) {
  const spec = snap?.spec || {};
  const state = snap?.state || {};
  const prev = app.sessions.get(id);
  const archivedAt = spec.archivedAt || null;
  const row = {
    ...prev,
    sessionId: id,
    projectKey: spec.projectKey || prev?.projectKey || "",
    title: spec.title || prev?.title || "",
    parentSessionId: spec.parentSessionId || prev?.parentSessionId || "",
    status: state.status || prev?.status || "Idle",
    turn: state.turn ?? prev?.turn ?? 0,
    ask: snap?.ask?.askId ? { askId: snap.ask.askId, kind: snap.ask.kind, deadlineAt: snap.ask.deadlineAt } : null,
    archivedAt,
    liveAt: Date.now(),
  };
  app.sessions.set(id, row);
  markArchived(id, !!archivedAt);
  const pk = row.projectKey;
  if (pk && !app.projects.has(pk)) app.projects.set(pk, { pk, dir: dirs[pk] || null });
  app.bus.emit("sessions");
  return row;
}

export const isRunning = (id) => app.sessions.get(id)?.status === "Running";
export const statusOf = (id) => { const r = app.sessions.get(id); return !r ? "Idle" : r.ask ? "WaitingForInput" : r.status || "Idle"; };
/** 给眼睛看的四态：idle 休止 · waiting 候场 · generating 谱曲 · tools 排练 */
export const phaseOf = (id) => {
  const r = id ? app.sessions.get(id) : null;
  if (!r) return "idle";
  // 核心报的是 PascalCase（SessionPhase 常量）；这里只落成界面用的键。
  // ⚠️ 相位优先于本地 ask：核心说 Idle 就是真的停了，不能再因为一条过期的 ask 显示「等你」。
  const ph = r.phase;
  if (ph === "Generating") return "generating";
  if (ph === "Tools") return "tools";
  if (ph === "Waiting") return "waiting";
  if (ph === "Idle") return "idle";
  // 旧核心不发 session.phase：才退回 ask / status 猜（不是常态，别在这里长逻辑）。
  if (r.ask) return "waiting";
  return r.status === "Running" ? "generating" : "idle";
};

/**
 * 一段连续运行的时长文本。**判据只此一处**：节目单的行、顶栏那一格都读它。
 * - `runSince` 有值 ⇒ 正在跑，按此刻算（`runElapsedMs` 是此前累加的段，见 `onGlobalEvent`）；
 * - 停着 ⇒ 交最后一段的长度（`null` = 这一场还没跑过，交空串而不是 `—`）。
 */
export function runtimeText(row, now = Date.now()) {
  if (!row) return "";
  if (row.runSince) return fmtDur((row.runElapsedMs || 0) + Math.max(0, now - row.runSince));
  return row.runElapsedMs != null ? fmtDur(row.runElapsedMs) : "";
}

function toolNameOf(p) {
  if (p.askKind !== "permission") return "ask";
  const q = p.items?.[0]?.question || "";
  return /`([^`]+)`/.exec(q)?.[1] || null;
}

let refreshT = 0;
export function scheduleRefresh(ms = 120) {
  clearTimeout(refreshT);
  refreshT = setTimeout(refreshSessions, ms);
}

export function titleOf(id) {
  const r = app.sessions.get(id);
  return r?.title || (id ? "会话 " + id.slice(0, 6) : "");
}

export function projectLabel(pk) {
  const d = dirOf(pk);
  if (d) return d.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || d;
  return "项目 " + pk.slice(0, 8);
}

export function setCurrent(id) {
  if (app.current === id) return;
  app.current = id;
  if (id) store.set("lastSession", id); else store.del("lastSession");
  app.bus.emit("current", id);
}

/** Thin wrapper: send, toast on reject, return ack. */
export async function cmd(payload, { quiet = false, ok } = {}) {
  const ack = await app.core.command(payload);
  if (!ack.accepted) toast(ack.reason || "命令被拒绝", "err", 5200);
  else if (!quiet) toast(ok || ack.note || "已受理", "ok");
  return ack;
}
