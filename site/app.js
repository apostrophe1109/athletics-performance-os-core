const config = Object.freeze({
  gatewayUrl: "",
  sportProfileId: "SPORT_TJ",
  timezone: "Asia/Tokyo",
  locale: "ja-JP",
  requestTimeoutMs: 25000,
  ...(window.APOS_SITE_CONFIG || {})
});

const state = {
  layout: null,
  today: todayInTimezone(),
  selectedDate: null,
  viewMode: "day",
  context: null,
  dayContext: null,
  sessions: [],
  executions: [],
  historySessions: [],
  measurements: [],
  exercises: [],
  events: [],
  competitionSessions: [],
  profile: null,
  fetchedAt: null,
  dayCache: new Map(),
  loadedSessionRanges: new Set(),
  competitionLoaded: false,
  secondaryLoaded: false,
  backgroundLoading: false,
  secondaryView: "history",
  exerciseSearchQuery: "",
  exerciseSearchResults: null,
  exerciseSearchLoading: false,
  exerciseSearchError: "",
  measurementTrendsLoaded: false,
  measurementLoading: false,
  exerciseDetailCache: new Map(),
  exerciseDetailLoadingId: "",
  openDayMenuDetails: new Set(),
  sprintBaselineMeasurements: null,
  sprintBaselineLoading: null,
  webSessionToken: sessionStorage.getItem("aposWebSession") || ""
};
state.selectedDate = state.today;

const dashboard = document.querySelector("#dashboard");
const connectionDot = document.querySelector("#connection-dot");
const connectionLabel = document.querySelector("#connection-label");
const refreshButton = document.querySelector("#refresh-button");
refreshButton?.addEventListener("click", () => runUiAction(refreshButton, "最新データを同期中", () => refreshVisibleData()).catch(showFatalError));
installTapFeedback();

boot().catch(error => {
  if (error?.code === "WEB_AUTH_REQUIRED") showLogin("セッションの有効期限が切れました。もう一度認証してください。");
  else showFatalError(error);
});

async function boot() {
  showLoading();
  state.layout = await loadLayout();
  applyTheme(state.layout.theme || {});
  document.title = state.layout.siteTitle || "Athletics Performance OS";
  document.querySelector("#site-title").textContent = state.layout.siteTitle || "Athletics Performance OS";
  assertConfigured();

  if (!state.webSessionToken) {
    showLogin();
    return;
  }
  setConnection("idle", "今日の練習を取得中");
  await loadDashboardData();
}

async function loadDashboardData({ fromLogin = false } = {}) {
  if (!fromLogin) showLoading();
  state.today = todayInTimezone();
  state.selectedDate = state.today;
  state.viewMode = "day";
  if (!await loadDayData(state.today, { force: true, render: false })) return;
  state.fetchedAt = new Date();
  renderDashboard({ motion: fromLogin });
  setConnection("ready", "今日を表示");
  void loadBackgroundData();
}

// One sequence for the day, week and month views, including cache hits.
let selectionId = 0;
let selecting = false;
let displayFailed = false;

async function selectPeriod(mode, date, task) {
  const id = ++selectionId;
  const current = () => id === selectionId && mode === state.viewMode && date === state.selectedDate;
  state.viewMode = mode;
  state.selectedDate = date;
  selecting = true;
  displayFailed = false;
  try {
    const result = await task(current);
    return current() ? result : null;
  } catch (error) {
    if (current() || error?.code === "WEB_AUTH_REQUIRED") throw error;
    return null;
  } finally {
    if (current()) selecting = false;
  }
}

async function loadDayData(date, { force = false, render = true } = {}) {
  const result = await selectPeriod("day", date, async current => {
    const cached = state.dayCache.get(date);
    if (!force && cached) return cached;
    const page = await records("sessions", { sessionDate: date, sportProfileId: config.sportProfileId }, "sessionDate", "ASC", 20);
    if (!current()) return null;
    const sessions = (page.records || []).filter(isVisibleSession);
    await hydrateExerciseDetailsForIds(exerciseIdsFromSessions(sessions.filter(s => !planLines(s.bridge).length && !isRestDay(s))), { render: false });
    if (!current()) return null;
    replaceSessionsForRange(date, date, sessions);
    const context = { sessions, menuItems: [], menuItemsLoaded: false };
    state.dayCache.set(date, context);
    state.loadedSessionRanges.add(date + "|" + date);
    return context;
  });
  if (!result || state.dayCache.get(date) !== result || state.viewMode !== "day" || date !== state.selectedDate || selecting) return null;
  state.dayContext = result;
  if (render) renderDashboard();
  if (!result.menuItemsLoaded) void hydrateDayMenuItems(date, result.sessions);
  return result;
}

async function hydrateDayMenuItems(date, sessions) {
  const context = state.dayCache.get(date);
  if (!context || context.menuItemsLoaded) return;
  const sessionIds = sessions.map(item => item.sessionId).filter(Boolean).slice(0, 5);
  context.menuItemsLoaded = true;
  if (!sessionIds.length) return;
  try {
    const results = await Promise.all(sessionIds.map(sessionId =>
      records("menuItems", { sessionId }, "orderNo", "ASC", 50)
    ));
    context.menuItems = results
      .flatMap(result => result.records || [])
      .filter(item => !["ARCHIVED", "CANCELLED"].includes(item.itemStatus))
      .sort((a, b) => Number(a.orderNo || 0) - Number(b.orderNo || 0));
    await hydrateExerciseDetailsForIds(
      context.menuItems.map(item => item.exerciseId || item.sourceExerciseId).filter(Boolean),
      { render: false }
    );
    if (state.dayCache.get(date) !== context) return;
    if (state.viewMode === "day" && state.selectedDate === date) {
      state.dayContext = context;
      renderDashboard();
    }
  } catch (error) {
    context.menuItemsLoaded = false;
    if (error?.code === "WEB_AUTH_REQUIRED") return showFatalError(error);
    console.warn("menu item intensity load failed", error);
  }
}

async function loadCompetitionData() {
  const [profiles, events, sessions] = await Promise.all([
    records("sportProfiles", { sportProfileId: config.sportProfileId }, "sportProfileId", "ASC", 1),
    records("events", { sportProfileId: config.sportProfileId, startDate: { $gte: state.today }, status: { $ne: "ARCHIVED" } }, "startDate", "ASC", 10),
    records("sessions", { sportProfileId: config.sportProfileId, sessionDate: { $gte: state.today, $lte: addDays(state.today, 120) } }, "sessionDate", "ASC", 100)
  ]);
  state.profile = profiles.records?.[0] || null;
  state.events = events.records || [];
  state.competitionSessions = (sessions.records || []).filter(isCompetitionSession);
  state.competitionLoaded = true;
  renderDashboard();
}

async function loadSecondaryData() {
  const historyStart = addDays(state.today, -14);
  const historyEnd = addDays(state.today, -1);
  const [executions, historySessions, measurements, exercises] = await Promise.all([
    records("executions", { sportProfileId: config.sportProfileId, executionDate: { $gte: historyStart, $lte: state.today } }, "executionDate", "DESC", 50),
    records("sessions", { sportProfileId: config.sportProfileId, sessionDate: { $gte: historyStart, $lte: historyEnd }, planStatus: { $ne: "ARCHIVED" } }, "sessionDate", "DESC", 30),
    records("measurements", { sportProfileId: config.sportProfileId }, "date", "DESC", 6),
    records("exercises", { sportProfileId: config.sportProfileId, status: { $ne: "ARCHIVED" } }, "yukiName", "ASC", 6)
  ]);
  state.executionWindowComplete = executions.total == null ? (executions.records || []).length < 50 : (executions.records || []).length >= Number(executions.total);
  state.executions = executions.records || [];
  state.historySessions = historySessions.records || [];
  state.measurements = measurements.records || [];
  state.exercises = exercises.records || [];
  state.secondaryLoaded = true;
  state.fetchedAt = new Date();
  renderDashboard();
}

async function loadBackgroundData({ force = false } = {}) {
  if (state.backgroundLoading) return;
  if (!force && state.competitionLoaded && state.secondaryLoaded) return;
  state.backgroundLoading = true;
  try {
    if (force || !state.competitionLoaded) await loadCompetitionData();
    if (force || !state.secondaryLoaded) await loadSecondaryData();
    setConnection("ready", "最新データ");
  } catch (error) {
    if (error?.code === "WEB_AUTH_REQUIRED") {
      showLogin("セッションの有効期限が切れました。もう一度認証してください。");
      return;
    }
    console.warn("background load failed", error);
    setConnection("ready", "主要データ表示中");
  } finally {
    state.backgroundLoading = false;
  }
}

async function loadDayContext(date, { force = false, motion = false } = {}) {
  const cached = !force && state.dayCache.has(date);
  if (!cached) setConnection("idle", "日別データ取得中");
  const context = await loadDayData(date, { force, render: false });
  if (!context || context !== state.dayContext || selecting) return false;
  renderDashboard({ motion });
  setConnection("ready", cached ? "キャッシュ表示" : "最新データ");
  return true;
}

let painted = null;
let detailRevision = 0;
const easeOut = "cubic-bezier(.16,.86,.23,1)";
function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
}

function play(node, frames, duration = 300, delay = 0) {
  if (!node?.animate || prefersReducedMotion()) return;
  try {
    return node.animate(frames, { duration, delay, easing: easeOut, fill: "backwards" });
  } catch { /* Keep the fully rendered view on older browsers. */ }
}

function markTabs(nav) {
  const selected = nav.querySelector("[aria-pressed=true]");
  nav.dataset.slot = String(Array.from(nav.children).indexOf(selected));
}

function syncTabs(nav, next) {
  if (nav.dataset.slot === next.dataset.slot) return;
  nav.dataset.slot = next.dataset.slot;
  Array.from(nav.children).forEach((tab, i) => {
    tab.dataset.active = next.children[i].dataset.active;
    tab.setAttribute("aria-pressed", tab.dataset.active);
  });
}

function revealPeriod(view, old, now) {
  if (prefersReducedMotion()) return;
  const levels = ["day", "week", "month"];
  const change = old ? levels.indexOf(now.mode) - levels.indexOf(old.mode) : 0;
  const dir = old && !change ? Math.sign(daysBetween(old.date, now.date)) : 0;
  const start = dir ? "translateX(" + dir * 32 + "px)" : change < 0 ? "scale(.96)" :
    change > 0 ? "scale(1.035)" : "translateY(14px)";
  for (const part of view.querySelectorAll(".field-focus,.section-head,.day-view > .field-note,.field-sequence,.day-menu")) {
    play(part, [{ opacity: .32, transform: start }, { opacity: 1, transform: "none" }], 315);
  }
  const stamp = view.querySelector(".date-figure");
  if (stamp) {
    const digits = stamp.querySelectorAll("b");
    digits.forEach((digit, i) => {
      if (!change && old && old.date.slice(5).replace("-", "")[i] === digit.textContent) return;
      play(digit, [{ transform: "translateY(" + (dir || 1) * 95 + "%)" }, { transform: "none" }], 345, i * 24);
    });
  }
  const rail = view.querySelector(".date-rail");
  if (rail && dir && startOfWeek(old.date) === startOfWeek(now.date)) {
    const delta = daysBetween(now.date, old.date) * 100;
    play(rail.querySelector(".rail-marker"), [{ transform: "translateX(" + delta + "%)" }, { transform: "none" }], 340);
  } else if (rail) {
    play(rail, [{ opacity:.45, transform:start }, { opacity:1, transform:"none" }]);
  }
  const rows = view.querySelectorAll(".field-steps li,.day-menu-row,.field-day,button.month-day");
  rows.forEach((item, i) => {
    const wave = now.mode === "month" ? ((dir < 0 ? 6 - i % 7 : i % 7) + Math.floor(i / 7)) * 13 : Math.min(i, 6) * 23;
    play(item, [{ opacity: .22, transform: "translate(" + dir * 14 + "px,10px) scale(.98)" },
      { opacity: 1, transform: "none" }], 290, wave);
  });
}

function renderDashboard({ motion = false } = {}) {
  if (selecting || displayFailed || !state.webSessionToken) return;
  const shell = dashboard.querySelector(".training-shell");
  const old = shell ? painted : null;
  const now = { date: state.selectedDate, mode: state.viewMode, tab: state.secondaryView };
  const move = !old || old.date !== now.date || old.mode !== now.mode;
  const fresh = renderTrainingWorkspace();
  const other = renderSecondaryWorkspace();
  markTabs(fresh.querySelector(".view-tabs"));
  markTabs(other.querySelector(".secondary-tabs"));
  const proposed = fresh.querySelector(".view-content");
  proposed.aposSnapshot = proposed.innerHTML;
  const focus = document.activeElement;
  const position = focus?.closest(".period-nav,.date-rail");
  const slot = position ? Array.from(position.querySelectorAll("button")).indexOf(focus) : -1;
  const pickDay = focus?.closest(".field-day,.month-day");
  if (!old) {
    dashboard.replaceChildren(fresh, other);
  } else {
    syncTabs(shell.querySelector(".view-tabs"), fresh.querySelector(".view-tabs"));
    syncTabs(dashboard.querySelector(".secondary-tabs"), other.querySelector(".secondary-tabs"));
    const update = (selector, source, force = false) => {
      const live = dashboard.querySelector(selector);
      const next = source.querySelector(selector);
      if (force || !live.isEqualNode(next)) live.replaceWith(next);
    };
    const former = shell.querySelector(".view-content");
    if (move || former.aposSnapshot !== proposed.aposSnapshot) {
      update(".view-content", fresh, true);
    }
    update(".field-goal", fresh);
    const form = dashboard.querySelector(".exercise-search");
    if (form && now.tab === "exercises" && form.dataset.query === state.exerciseSearchQuery) {
      // Keep the live input, selection and unfinished IME composition.
      update(".secondary-panel .section-head", other);
      update(".exercise-results", other);
      const submit = form.querySelector(".exercise-search__button");
      submit.disabled = state.exerciseSearchLoading;
      submit.textContent = state.exerciseSearchLoading ? "検索中…" : "検索";
    } else {
      update(".secondary-content", other, old.tab !== now.tab);
    }
  }
  painted = now;
  dashboard.setAttribute("aria-busy", "false");
  document.body.dataset.authState = "ready";
  const view = dashboard.querySelector(".view-content");
  if (move && (motion || !old)) {
    if (old && shell.getBoundingClientRect().top < 0) window.scrollTo(0, 0);
    if (pickDay) dashboard.querySelector(".view-tab[data-active=true]")?.focus({preventScroll:true});
    else if (slot >= 0) {
      const key = position.classList.contains("date-rail") ? ".date-rail [aria-pressed=true]" : ".period-nav button";
      view.querySelectorAll(key)[key.startsWith(".date") ? 0 : slot]?.focus({preventScroll:true});
    }
    revealPeriod(view, old, now);
    const announce = document.querySelector("#period-status");
    if (announce) announce.textContent = view.querySelector(".field-focus h2,.section-head")?.textContent ?
      (now.mode === "day" ? formatJapaneseDate(now.date) + " " : "") + view.querySelector(".field-focus h2,.section-head").textContent : "";
  }
  if (old && old.tab !== now.tab) {
    const tabs = ["history","exercises","measurements"];
    const shift = Math.sign(tabs.indexOf(now.tab) - tabs.indexOf(old.tab)) * 22;
    play(dashboard.querySelector(".secondary-content"), [
      { opacity:.2, transform:"translateX(" + shift + "px)" }, { opacity:1, transform:"none" }]);
  }
}


function renderGoalProgress() {
  const wrap = element("section", "field-goal");
  const profile = state.profile;
  const pb = Number(profile?.personalBest);
  const target = Number(profile?.targetValue);
  const event = nextCompetition();
  const deltas = target > 0 && pb > 0 ? Math.max(0, target - pb).toFixed(2) + " m" : "—";
  const label = !state.competitionLoaded ? "次戦を確認中" : !event ? "次戦未登録" :
    ["次戦", formatJapaneseDate(event.startDate), event.startTime, event.eventName,
      "あと" + daysBetween(state.today, dateOnly(event.startDate)) + "日"].filter(Boolean).join("　");
  wrap.append(element("p", "", label));
  const values = element("div", "goal-progress__values");
  values.append(metaItem("長期目標", target > 0 ? target.toFixed(2) + " m" : "—"),
    metaItem("自己ベスト", pb > 0 ? pb.toFixed(2) + " m" : "—"), metaItem("目標との差", deltas));
  wrap.append(values);
  return wrap;
}

function renderTrainingWorkspace() {
  const shell = element("section", "training-shell panel--wide");
  shell.append(renderViewTabs());

  const content = element("div", "view-content");
  if (state.viewMode === "week") content.append(renderWeekView());
  else if (state.viewMode === "month") content.append(renderMonthView());
  else content.append(renderDayView());
  shell.append(content, renderGoalProgress());
  return shell;
}

// The read-only goals panel follows the daily prescription.
function renderViewTabs() {
  const nav = element("nav", "view-tabs");
  nav.setAttribute("aria-label", "表示単位");
  [
    ["day", "日別"],
    ["week", "週間"],
    ["month", "月間"]
  ].forEach(([mode, label]) => {
    const button = element("button", "view-tab", label);
    button.type = "button";
    button.dataset.active = String(state.viewMode === mode);
    button.setAttribute("aria-pressed", String(state.viewMode === mode));
    button.addEventListener("click", () => runUiAction(button, "表示を切り替え中", () => switchViewMode(mode)).catch(showFatalError));
    nav.append(button);
  });
  return nav;
}

async function switchViewMode(mode) {
  return showPeriod(mode, state.selectedDate || state.today);
}

function isVisibleSession(session) {
  return session && !["ARCHIVED", "CANCELLED"].includes(String(session.planStatus || "").toUpperCase());
}

function isRestDay(s) {
  if (!s || /ACTIVE[ _-]*REST|アクティブレスト/i.test([s.role, s.title, s.intensity].join(" "))) return false;
  return /^(?:COMPLETE[ _-]+)?REST$/i.test(String(s.role || "").trim()) ||
    /noTraining\s*=\s*true/i.test(s.requirements || "") || s.noTraining === true;
}

// Parse only the three-column session format. Never infer a dose from the aim of the session.
function planLines(value) {
  const raw = String(value || "").trim();
  if (!raw.includes("｜")) return [];
  const rows = raw.split(/\r?\n/).filter(s => s.trim()).map(s => s.split("｜").map(t => t.trim()));
  return rows.every(row => row.length === 3 && row[0] && row[1]) ? rows : [];
}

function loadLabel(s) {
  const value = String(s?.intensity || "").trim();
  return ({ HIGH: "高強度", MEDIUM: "中強度", LOW: "低強度", MAX: "最大強度",
    VERY_HIGH: "高強度", RECOVERY: "回復", REST: "休養" })[value] || value;
}

function fieldNote(parent, label, value, mode = "") {
  if (!value) return;
  const line = element("div", "field-note " + mode);
  line.append(element("strong", "", label), element("span", "", hideExerciseMasterIds(value)));
  parent.append(line);
}

function dateFigure(date, stamp) {
  const time = element("time", "field-stamp");
  time.setAttribute("datetime", date);
  time.setAttribute("aria-label", stamp);
  const figure = element("span", "date-figure");
  figure.setAttribute("aria-hidden", "true");
  const digits = date.slice(5).replace("-", "");
  Array.from(digits).forEach((n, i) => {
    if (i === 2) figure.append(element("i", "", "."));
    figure.append(element("b", "", n));
  });
  const meta = element("span", "date-meta");
  meta.append(element("span", "", date.slice(0,4)), element("strong", "", (date === state.today ? "今日 " : "") + weekdayName(date) + "曜"));
  time.append(figure, meta);
  return time;
}

function dateRail(date) {
  const nav = element("nav", "date-rail");
  nav.setAttribute("aria-label", "同じ週の日付を選択");
  const first = startOfWeek(date);
  for (let i = 0; i < 7; i++) {
    const day = addDays(first, i);
    const button = element("button", "rail-day");
    button.type = "button";
    button.setAttribute("aria-label", formatJapaneseDate(day));
    button.setAttribute("aria-pressed", String(day === date));
    if (day === state.today) button.setAttribute("aria-current", "date");
    if (day === date) button.append(element("span", "rail-marker"));
    button.append(element("span", "", weekdayName(day)), element("strong", "", day.slice(-2)));
    button.addEventListener("click", () => runUiAction(button, "日別データを読み込み中",
      () => loadDayContext(day, { motion: true })).catch(showFatalError));
    nav.append(button);
  }
  return nav;
}

// This cursor only identifies the item being read. It never records completion.
function stepSequence(list) {
  const group = element("section", "field-sequence");
  const bar = element("div", "step-bar");
  const title = element("h3", "field-heading", "実施順・量・強度・休息");
  const toggle = element("button", "step-toggle", "1種目ずつ");
  const prev = element("button", "", "← 前");
  const next = element("button", "", "次 →");
  const count = element("span", "step-count");
  count.setAttribute("role", "status");
  const controls = element("div", "step-controls");
  controls.append(prev, count, next);
  controls.hidden = true;
  prev.type = next.type = toggle.type = "button";
  toggle.setAttribute("aria-pressed", "false");
  let current = -1;
  function point(index) {
    const active = index >= 0;
    const rows = Array.from(list.children);
    const row = rows[index];
    if (active && !row) return;
    if (rows[current]) rows[current].removeAttribute("aria-current");
    title.hidden = active;
    controls.hidden = !active;
    toggle.textContent = active ? "一覧に戻る" : "1種目ずつ";
    toggle.setAttribute("aria-pressed", String(active));
    bar.dataset.tracking = String(active);
    current = index;
    bar.style.setProperty("--position", String((index + 1) / rows.length));
    if (!active) {
      toggle.scrollIntoView({block:"nearest",behavior:"auto"});
      return;
    }
    row.setAttribute("aria-current", "step");
    prev.disabled = index === 0;
    next.disabled = index === rows.length - 1;
    count.textContent = pad(index + 1) + " / " + pad(rows.length);
    count.setAttribute("aria-label", count.textContent + " " + row.textContent);
    play(count, [{transform:"translateY(5px)",opacity:.25},{transform:"none",opacity:1}],210);
    row.scrollIntoView({ block:"center", behavior:prefersReducedMotion() ? "auto" : "smooth" });
  }
  toggle.addEventListener("click", () => point(current < 0 ? 0 : -1));
  prev.addEventListener("click", () => point(current - 1));
  next.addEventListener("click", () => point(current + 1));
  bar.append(title, controls, toggle);
  group.append(bar, list);
  return group;
}

function renderDayView() {
  const wrap = element("div", "day-view");
  wrap.append(renderPeriodNavigator("day"), dateRail(state.selectedDate));
  const context = state.dayContext || {};
  const date = state.selectedDate;
  const sessions = (context.sessions || []).filter(s => isVisibleSession(s) && dateOnly(s.sessionDate) === date);
  const stamp = (date === state.today ? "今日　" : "") + date.slice(0, 4) + "年" + formatJapaneseDate(date);
  if (!sessions.length) {
    const blank = element("section", "field-focus");
    blank.append(dateFigure(date, stamp), element("h2", "", "計画未登録"),
      element("p", "", "この日の予定はまだありません。休養日の登録もありません。"));
    wrap.append(blank);
    return wrap;
  }
  sessions.forEach(s => {
    const rest = isRestDay(s);
    const live = planLines(s.bridge);
    const rows = live.length ? live : planLines(s.notes);
    const items = (context.menuItems || []).filter(item => item.sessionId === s.sessionId);
    const focus = element("section", "field-focus");
    focus.dataset.rest = String(rest);
    const cap = element("div", "field-cap");
    cap.append(dateFigure(date, stamp),
      element("span", "field-badge", rest ? "REST" : ["計画", loadLabel(s), Number(s.plannedDurationMin) > 0 && "約" + s.plannedDurationMin + "分"].filter(Boolean).join(" · ")));
    focus.append(cap, element("h2", "", rest ? (s.title?.includes("完全休養") ? s.title : "完全休養") : s.title || s.role || "練習計画"));
    if (rest) {
      if (s.purpose) focus.append(element("p", "", s.purpose));
      if (s.notes && !rows.length && s.migrationStatus === "NATIVE") fieldNote(focus, "方針", s.notes);
      if (items.length || rows.length) fieldNote(focus, "要確認", "休養日と明細が重複しています。", "field-stop");
      wrap.append(focus);
      return;
    }
    if (s.mainAdaptation && s.mainAdaptation !== s.title) fieldNote(focus, "主目的", s.mainAdaptation);
    fieldNote(focus, "目安", s.purpose);
    fieldNote(focus, "意識", s.cue, "field-cue");
    wrap.append(focus);
    fieldNote(wrap, "終了基準", s.stopCondition, "field-stop");
    fieldNote(wrap, "実施条件", s.requirements);
    if (rows.length && !items.length) {
      const list = element("ol", "field-steps");
      rows.forEach(([title, dose, pause], index) => {
        const li = element("li");
        const id = title.trim().match(/^(EX\d{2,4})\b/i)?.[1]?.toUpperCase();
        const link = element(id ? "button" : "strong", "field-title", hideExerciseMasterIds(title));
        if (id) {
          link.type = "button";
          link.setAttribute("aria-label", link.textContent + "の種目解説");
          link.addEventListener("click", () => runUiAction(link, "種目詳細を読み込み中", () => openExerciseDetail(id)).catch(showFatalError));
        }
        li.append(element("span", "field-index", pad(index + 1)), link, element("span", "field-dose", dose),
          element("span", "field-pause", pause && !/^[-—―]$/.test(pause) ? pause.replace(/^(?:休息|レスト)\s*/, "") : ""));
        list.append(li);
      });
      wrap.append(stepSequence(list));
    } else if (!items.length && String(s.notes || "").includes("｜") && String(s.notes).includes("\n")) {
      fieldNote(wrap, "計画原文", s.notes);
    } else {
      wrap.append(renderDayMenuSections({ ...context, menuItems: items }, [s]));
    }
    if (rows.length) fieldNote(wrap, "次の判断", live.length ? s.notes : s.bridge);
  });
  return wrap;
}

function renderDayMenuSections(context, sessions) {
  const panel = element("section", "day-menu");
  const heading = element("div", "day-menu__heading");
  heading.append(
    element("span", "eyebrow", "PROGRAM"),
    element("h3", "", "その日の練習内容")
  );
  panel.append(heading);

  const entries = dayMenuEntries(context, sessions).filter(item => !isOmittedMenuItem(item.title));
  if (!entries.length) {
    panel.append(empty("この日の詳細メニューは正本に登録されていません。"));
    return panel;
  }

  const block = element("section", "day-menu-section");
  const blockHead = element("div", "day-menu-section__head");
  blockHead.append(
    element("strong", "", "実行する順番"),
    element("span", "day-menu-section__count", `${entries.length}項目`)
  );

  const list = element("ul", "day-menu-section__list");
  entries.forEach((item, index) => {
    const recoveryOnly = isRecoveryOnlyItem(item.title);
    const score = recoveryOnly ? null : (Number.isFinite(item.intensityScore) ? item.intensityScore : null);
    const row = element("li", "day-menu-row");
    row.dataset.intensityBand = recoveryOnly ? "low" : intensityBand(score);

    const detailKey = dayMenuDetailKey(item, index);
    const expanded = state.openDayMenuDetails.has(detailKey);
    const toggle = element("button", "day-menu-row__toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.title = recoveryOnly ? "休息・タップで詳細表示" : `強度 ${score}/10・タップで詳細表示`;

    const copy = element("div", "day-menu-row__copy");
    const titleLine = element("div", "day-menu-row__title");
    titleLine.append(
      element("strong", "", item.title)
    );
    copy.append(titleLine);
    if (item.detail) copy.append(element("span", "", item.detail));

    const meta = element("div", "day-menu-row__meta");
    if (recoveryOnly) meta.append(element("span", "day-menu-row__intensity", "休息"));
    else if (score !== null) meta.append(element("span", "day-menu-row__intensity", `${score}/10`));
    if (item.dose) meta.append(element("span", "day-menu-row__dose", item.dose));
    meta.append(element("span", "day-menu-row__chevron", "⌄"));
    toggle.append(copy, meta);

    const detail = element("div", "day-menu-row__detail");
    detail.dataset.open = String(expanded);
    const detailInner = element("div", "day-menu-row__detail-inner");
    renderDayMenuDetail(detailInner, item, score, state.exerciseDetailCache.get(item.exerciseId) || null);
    detail.append(detailInner);

    toggle.addEventListener("click", () => {
      runUiAction(toggle, "詳細データを読み込み中", () => toggleDayMenuDetail(detailKey, item, score, toggle, detail, detailInner)).catch(showFatalError);
    });
    row.append(toggle, detail);
    list.append(row);
  });
  block.append(blockHead, list);
  panel.append(block);
  return panel;
}

function hideExerciseMasterIds(value) {
  return String(value || "")
    .replace(/[（(]\s*EX\s*\d{2,4}\s*[）)]/gi, "")
    .replace(/(?:^|[\s　・:：/／-])EX\s*\d{2,4}(?=$|[\s　・:：/／-])/gi, match => match.replace(/EX\s*\d{2,4}/i, ""))
    .replace(/EX\s*\d{2,4}/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([、。・／/:：])/g, "$1")
    .trim();
}

function exerciseIdsFromSessions(sessions) {
  const ids = [];
  (Array.isArray(sessions) ? sessions : []).forEach(session => {
    [session?.bridge, session?.requirements].filter(Boolean).forEach(value => {
      for (const match of String(value).matchAll(/\bEX\d{2,4}\b/gi)) ids.push(match[0].toUpperCase());
    });
  });
  return [...new Set(ids)];
}

function bridgeExerciseIdMap(raw) {
  const map = new Map();
  String(raw || "")
    .split(/→|\n+/)
    .map(value => value.trim())
    .filter(Boolean)
    .forEach(value => {
      const match = value.match(/\b(EX\d{2,4})\b/i);
      if (!match) return;
      map.set(hideExerciseMasterIds(value), match[1].toUpperCase());
    });
  return map;
}

async function hydrateExerciseDetailsForIds(ids, { render = true } = {}) {
  const unique = [...new Set((ids || []).filter(Boolean).map(value => String(value).toUpperCase()))];
  const missing = unique.filter(id => !state.exerciseDetailCache.has(id));
  if (!missing.length) return;
  const results = await Promise.all(missing.map(id =>
    api("getRecord", { entity: "exercises", key: id })
      .then(result => result.record || null)
      .catch(error => {
        if (error?.code === "WEB_AUTH_REQUIRED") throw error;
        console.warn("exercise intensity master load failed", id, error);
        return null;
      })
  ));
  results.filter(Boolean).forEach(exercise => state.exerciseDetailCache.set(exercise.exerciseId, exercise));
  if (render && state.viewMode === "day") renderDashboard();
}

function canonicalExerciseIntensityScore(exerciseId, text, session, explicitValue = "") {
  const exercise = exerciseId ? state.exerciseDetailCache.get(String(exerciseId).toUpperCase()) : null;
  const masterScore = itemIntensityScore(exercise?.intensity);
  if (masterScore !== null) return masterScore;
  return resolvedTrainingIntensity(text, session, explicitValue);
}

function isOmittedMenuItem(value) {
  return /^(?:WU|PRIMER|MAIN|CD|ウォームアップ|プライマー|メイン|補強|クールダウン)\s*[:：]?\s*(?:なし|無し|省略|中止|実施しない)[。．]?$/i.test(String(value || "").trim());
}

function isRecoveryOnlyItem(value) {
  const text = String(value || "").trim().replace(/\s+/g, "");
  if (!text) return false;
  return /^CD[:：]/i.test(text)
    || /^(?:完全)?(?:休息|休養|回復|REST)$/i.test(text)
    || /^\d+(?:〜|~|-)?\d*分(?:間)?(?:完全)?(?:回復|休息|休養)$/i.test(text)
    || /^\d+(?:〜|~|-)?\d*秒(?:間)?(?:完全)?(?:回復|休息|休養)$/i.test(text);
}

function compactBridgeItems(raw) {
  const parts = String(raw || "")
    .split(/→|\n+/)
    .map(value => hideExerciseMasterIds(value))
    .filter(Boolean);
  const output = [];

  const runPart = value => {
    const match = String(value || "").match(/^(\d{2,3})m\b/i);
    if (!match) return null;
    return {
      distance: `${match[1]}m`,
      closesSet: /[=＝]\s*1セット(?:目)?\s*$/.test(value)
    };
  };
  const shortRest = value => /^\d+(?:〜\d+)?秒(?:休息)?$/.test(String(value || "").trim());

  for (let i = 0; i < parts.length;) {
    const first = runPart(parts[i]);
    if (!first) {
      output.push(parts[i]);
      i += 1;
      continue;
    }

    const distances = [first.distance];
    let j = i + 1;
    let closed = first.closesSet;
    while (!closed && j + 1 < parts.length && shortRest(parts[j])) {
      const nextRun = runPart(parts[j + 1]);
      if (!nextRun) break;
      distances.push(nextRun.distance);
      closed = nextRun.closesSet;
      j += 2;
    }

    if (!closed || distances.length < 2) {
      output.push(parts[i]);
      i += 1;
      continue;
    }

    let setCount = 1;
    let betweenSetRest = "";
    const restMatch = String(parts[j] || "").match(/^(\d+(?:〜\d+)?)分休息$/);
    if (restMatch) {
      betweenSetRest = restMatch[1];
      j += 1;
    }
    const repeatMatch = String(parts[j] || "").match(/^同内容(\d+)セット目$/);
    if (repeatMatch) {
      setCount = Number(repeatMatch[1]);
      j += 1;
    }

    output.push(`(${distances.join("+")})×${setCount}set${betweenSetRest ? ` rest${betweenSetRest}min` : ""}`);
    i = j;
  }

  return output;
}

function dayMenuEntries(context, sessions) {
  const menu = context.menuItems || [];
  if (menu.length) {
    const entries = menu.map((item, index) => {
      const title = hideExerciseMasterIds(item.exerciseNameSnapshot || item.exerciseName || item.menuName || `メニュー ${index + 1}`);
      const detail = item.cue || item.purpose || "";
      const searchable = [title, detail, item.category, item.block, item.section].filter(Boolean).join(" ");
      return {
        title,
        detail,
        dose: doseText(item),
        section: inferDayMenuSection(searchable),
        intensityScore: canonicalExerciseIntensityScore(
          item.exerciseId || item.sourceExerciseId || null,
          searchable,
          sessions.find(session => session.sessionId === item.sessionId) || sessions[0] || null,
          item.intensity
        ),
        intensityEstimated: false,
        exerciseId: item.exerciseId || item.sourceExerciseId || null,
        session: sessions.find(session => session.sessionId === item.sessionId) || sessions[0] || null
      };
    });
    return appendRequirementExerciseEntries(groupHighSpeedConversionEntries(entries), sessions);
  }

  const bridgeEntries = sessions.flatMap(session => {
    const exerciseIdMap = bridgeExerciseIdMap(session.bridge);
    return compactBridgeItems(session.bridge).map(value => {
      const exerciseId = exerciseIdMap.get(value) || null;
      return {
        title: value,
        detail: "",
        dose: "",
        section: inferDayMenuSection(value),
        intensityScore: canonicalExerciseIntensityScore(exerciseId, value, session),
        intensityEstimated: false,
        exerciseId,
        session
      };
    });
  });
  if (bridgeEntries.length) return appendRequirementExerciseEntries(groupHighSpeedConversionEntries(bridgeEntries), sessions);

  return appendRequirementExerciseEntries(sessions.map(session => ({
    title: session.title || session.role || "セッション",
    detail: session.purpose || "",
    dose: sessionDoseText(session),
    section: inferDayMenuSection([session.role, session.title, session.purpose].filter(Boolean).join(" ")),
    intensityScore: sessionIntensity(session),
    intensityEstimated: false,
    exerciseId: null,
    session
  })), sessions);
}

function appendRequirementExerciseEntries(entries, sessions) {
  const output = Array.isArray(entries) ? [...entries] : [];
  const sessionList = Array.isArray(sessions) ? sessions : [];
  const canonicalIndex = output.findIndex(item => item?.exerciseId === "EX064");

  const session = sessionList.find(item => /EX064|三段跳び接地ポジションアイソメトリック/.test(String(item?.requirements || "")));
  if (!session) return output;

  const requirements = String(session.requirements || "");
  const phase1 = /Phase1/.test(requirements);
  const entry = {
    title: "三段跳び接地ポジションアイソメトリック",
    detail: phase1 ? "Phase1｜股関節周囲の認識・動員" : "種目マスターの現行Phase｜接地支持プライマー",
    dose: /各10〜15秒×1/.test(requirements) ? "3ポジション 各10〜15秒×1" : "現行Phaseを低量実施",
    section: "primer",
    intensityScore: resolvedTrainingIntensity("三段跳び接地ポジションアイソメトリック 神経筋プライミング", session, phase1 ? "MODERATE-HIGH" : null),
    intensityEstimated: false,
    exerciseId: "EX064",
    session
  };

  if (canonicalIndex >= 0) {
    output.splice(canonicalIndex, 1, { ...output[canonicalIndex], ...entry });
    return output;
  }

  const matchingBridgeIndex = output.findIndex(item => /EX064|三段跳び接地ポジションアイソメトリック/.test(String(item?.title || "")));
  if (matchingBridgeIndex >= 0) {
    output.splice(matchingBridgeIndex, 1, entry);
    return output;
  }

  let insertAt = output.findIndex(item => /高速変換|メディシン|ポゴ|20m(?:ダッシュ|プライマー)|(?:^|\s)(?:60m|80m|100m|120m|150m)\b|全助走|トリプル|跳躍/.test(String(item?.title || "")));
  if (insertAt < 0) insertAt = output.length;
  output.splice(insertAt, 0, entry);
  return output;
}

function groupHighSpeedConversionEntries(entries) {
  const source = Array.isArray(entries) ? entries : [];
  const output = [];
  let index = 0;

  while (index < source.length) {
    const start = source[index];
    if (!isHighSpeedConversionStart(start?.title)) {
      output.push(start);
      index += 1;
      continue;
    }

    const sequences = [];
    const groupedEntries = [];
    const session = start.session || null;

    while (index < source.length && isHighSpeedConversionStart(source[index]?.title)) {
      const sequenceEntries = [source[index]];
      const steps = [stripHighSpeedConversionPrefix(source[index].title)];
      groupedEntries.push(source[index]);
      index += 1;

      while (index < source.length && !isHighSpeedConversionStart(source[index]?.title)) {
        const entry = source[index];
        const title = String(entry?.title || "").trim();
        steps.push(title);
        sequenceEntries.push(entry);
        groupedEntries.push(entry);
        index += 1;
        if (isHighSpeedConversionDash(title)) break;
      }

      const sequence = { steps: steps.filter(Boolean), entries: sequenceEntries, restAfter: "" };
      if (
        index < source.length
        && isHighSpeedConversionRecovery(source[index]?.title)
        && index + 1 < source.length
        && isHighSpeedConversionStart(source[index + 1]?.title)
      ) {
        sequence.restAfter = String(source[index].title || "").trim();
        groupedEntries.push(source[index]);
        index += 1;
      }
      sequences.push(sequence);

      if (index >= source.length || !isHighSpeedConversionStart(source[index]?.title)) break;
    }

    const setCount = highSpeedConversionSetCount(session, sequences);
    const rest = highSpeedConversionRest(session, sequences);
    const normalizedSequences = sequences.map(sequence => sequence.steps.map(normalizeHighSpeedConversionStep));
    const firstFlow = normalizedSequences[0]?.join(" → ") || "導入刺激 → 低振幅ポゴ → 20mダッシュ";
    const scores = groupedEntries
      .map(item => Number(item?.intensityScore))
      .filter(Number.isFinite);

    output.push({
      title: "高速変換コンプレックス",
      detail: `合計${setCount}セット\n1セット＝${firstFlow}${setCount > 1 ? `（同じ流れを${setCount}回）` : ""}`,
      dose: `合計${setCount}セット`,
      section: "primer",
      intensityScore: scores.length ? Math.max(...scores) : resolvedTrainingIntensity("高速変換コンプレックス 20mダッシュ", session),
      intensityEstimated: false,
      exerciseId: null,
      session,
      complexSteps: normalizedSequences,
      complexSetCount: setCount,
      complexRest: rest
    });
  }

  return output.filter(Boolean);
}

function isHighSpeedConversionStart(value) {
  return /^高速変換[：:]\s*/.test(String(value || "").trim());
}

function stripHighSpeedConversionPrefix(value) {
  return String(value || "").trim().replace(/^高速変換[：:]\s*/, "");
}

function isHighSpeedConversionDash(value) {
  return /20m(?:ダッシュ|プライマー)/.test(String(value || ""));
}

function isHighSpeedConversionRecovery(value) {
  return /^(?:完全回復)?\s*\d+(?:〜\d+)?分(?:完全)?(?:回復|休息)?$|^\d+(?:〜\d+)?分完全休息$/.test(String(value || "").trim());
}

function highSpeedConversionSetCount(session, sequences) {
  const sequenceList = Array.isArray(sequences) ? sequences : [];
  const sequenceCount = Math.max(1, sequenceList.length);
  const requirements = String(session?.requirements || "");
  const explicitSet = requirements.match(/高速変換[^。\n]*?(\d+)セット/);
  if (explicitSet) return Math.max(1, Number(explicitSet[1]));

  const stepText = sequenceList.flatMap(sequence => sequence.steps || []).join(" ");
  const embeddedSet = stepText.match(/×\s*1\s*を\s*(\d+)セット/);
  if (embeddedSet) return Math.max(1, Number(embeddedSet[1]));

  const each = requirements.match(/各(\d+)ラウンド/);
  if (each && sequenceCount > 1) return Math.max(1, Number(each[1])) * sequenceCount;
  const single = requirements.match(/(\d+)ラウンド(?:のみ)?/);
  if (single && sequenceCount === 1) return Math.max(1, Number(single[1]));
  return sequenceCount;
}

function highSpeedConversionRest(session, sequences) {
  const texts = [
    ...(Array.isArray(sequences) ? sequences.flatMap(sequence => [sequence.restAfter, ...(sequence.steps || [])]) : []),
    session?.requirements,
    session?.bridge
  ].filter(Boolean).map(String);
  for (const text of texts) {
    const match = text.match(/(\d+(?:〜\d+)?)分(?:完全)?(?:回復|休息)/);
    if (match) return `${match[1]}分完全回復`;
  }
  return "当日の指定どおり";
}

function normalizeHighSpeedConversionStep(value) {
  return String(value || "")
    .trim()
    .replace(/×\s*1\s*を\s*\d+\s*セット/g, "×1")
    .replace(/[（(]\s*\d+(?:〜\d+)?分(?:完全)?(?:回復|休息)\s*[）)]/g, "")
    .trim();
}

function dayMenuDetailKey(item, index) {
  return `${state.selectedDate}|${index}|${item.exerciseId || item.title}`;
}

async function toggleDayMenuDetail(key, item, score, toggle, detail, detailInner) {
  const opening = !state.openDayMenuDetails.has(key);
  if (!opening) {
    state.openDayMenuDetails.delete(key);
    toggle.setAttribute("aria-expanded", "false");
    detail.dataset.open = "false";
    return;
  }

  state.openDayMenuDetails.add(key);
  toggle.setAttribute("aria-expanded", "true");
  detail.dataset.open = "true";
  let exercise = state.exerciseDetailCache.get(item.exerciseId) || null;
  let sprintBaselines = state.sprintBaselineMeasurements;
  renderDayMenuDetail(detailInner, item, score, exercise, sprintBaselines);

  const tasks = [];
  if (item.exerciseId && !exercise) {
    tasks.push(
      api("getRecord", { entity: "exercises", key: item.exerciseId })
        .then(result => {
          exercise = result.record || null;
          if (exercise) state.exerciseDetailCache.set(item.exerciseId, exercise);
        })
        .catch(error => console.warn("day menu exercise detail load failed", error))
    );
  }
  if (isTimedSprintItem(item)) {
    tasks.push(
      ensureSprintBaselines()
        .then(records => { sprintBaselines = records; })
        .catch(error => console.warn("sprint baseline load failed", error))
    );
  }

  if (!tasks.length) return;
  await Promise.all(tasks);
  if (state.openDayMenuDetails.has(key)) {
    renderDayMenuDetail(detailInner, item, score, exercise, sprintBaselines);
  }
}

function renderDayMenuDetail(container, item, score, exercise, sprintBaselines = null) {
  container.replaceChildren();

  if (Array.isArray(item?.complexSteps) && item.complexSteps.length) {
    container.append(renderHighSpeedConversionTable(item, score));
    appendDayMenuGuide(container, "狙い", exercise?.mainPurpose || dayMenuSectionPurpose(item.section));
    appendDayMenuGuide(container, "意識するポイント", exercise?.cue || dayMenuSectionCue(item.section));
    appendDayMenuGuide(container, "終了基準", exercise?.stopCondition || item.session?.stopCondition);
    return;
  }

  const recoveryOnly = isRecoveryOnlyItem(item?.title);
  const facts = element("div", "day-menu-detail__facts");
  if (recoveryOnly) {
    facts.append(
      dayMenuFact("区分", "休息・回復"),
      dayMenuFact("時間", item.title),
      dayMenuFact("目的", "次の高品質な反復に向けて回復する")
    );
  } else {
    facts.append(
      dayMenuFact("強度", `${score}/10`),
      dayMenuFact("設定", item.dose || exercise?.initialPrescription || sprintSettingSummary(item, score)),
      dayMenuFact("休息", exercise?.rest || dayMenuRestFromTitle(item.title) || "メニュー表記どおり")
    );
  }
  container.append(facts);

  if (isTimedSprintItem(item)) container.append(renderSprintTiming(item, score, sprintBaselines));

  const steps = buildDayMenuSteps(item, exercise, score);
  if (steps.length) appendDayMenuSteps(container, steps);

  appendDayMenuGuide(container, "狙い", exercise?.mainPurpose || dayMenuSectionPurpose(item.section));
  appendDayMenuGuide(container, "意識するポイント", exercise?.cue || item.detail || dayMenuSectionCue(item.section));
  appendDayMenuGuide(container, "成功の感覚", exercise?.successFeeling);
  appendDayMenuGuide(container, "避けること", exercise?.avoid);
  appendDayMenuGuide(container, "終了基準", exercise?.stopCondition || item.session?.stopCondition);
  appendDayMenuGuide(container, "三段跳への接続", exercise?.bridge);
}

function renderHighSpeedConversionTable(item, score) {
  const section = element("section", "high-speed-complex");
  const count = Math.max(1, Number(item.complexSetCount) || 1);
  const sequence = item.complexSteps?.[0] || [];
  const flow = sequence.join(" → ") || "導入刺激 → 低振幅ポゴ → 20mダッシュ";

  const head = element("div", "high-speed-complex__head");
  head.append(
    element("h4", "", "高速変換｜セット構成"),
    element("strong", "high-speed-complex__total", `合計 ${count}セット`)
  );

  const table = element("table", "high-speed-complex__table");
  const body = document.createElement("tbody");
  [
    ["強度", `${score}/10`],
    ["総セット数", `${count}セット`],
    ["1セットの構成", flow],
    ["繰り返し", count > 1 ? `上の1セットを${count}回実施` : "1回実施"],
    ["セット間休息", item.complexRest || "当日の指定どおり"]
  ].forEach(([label, value]) => {
    const row = document.createElement("tr");
    const th = document.createElement("th");
    const td = document.createElement("td");
    th.scope = "row";
    th.textContent = label;
    td.textContent = value;
    row.append(th, td);
    body.append(row);
  });
  table.append(body);

  section.append(
    head,
    element("p", "high-speed-complex__definition", "20mダッシュ完了までで1セット。下の構成をセット数ぶん繰り返します。"),
    table
  );
  return section;
}

function dayMenuFact(label, value) {
  const fact = element("div", "day-menu-detail__fact");
  fact.append(element("span", "", label), element("strong", "", value || "—"));
  return fact;
}

function appendDayMenuGuide(parent, label, value) {
  if (!String(value || "").trim()) return;
  const section = element("section", "day-menu-detail__section");
  section.append(element("h4", "", label), element("p", "", value));
  parent.append(section);
}

function appendDayMenuSteps(parent, steps) {
  const section = element("section", "day-menu-detail__section day-menu-detail__section--steps");
  section.append(element("h4", "", "練習の手順"));
  const list = element("ol", "day-menu-detail__steps");
  steps.forEach(step => list.append(element("li", "", step)));
  section.append(list);
  parent.append(section);
}

function buildDayMenuSteps(item, exercise, score) {
  if (Array.isArray(item?.complexSteps) && item.complexSteps.length) {
    const steps = item.complexSteps.map((sequence, index) => `${index + 1}セット目：${sequence.join(" → ")}。20mダッシュ完了までを1セットとして数える。`);
    if (Number(item.complexSetCount) > item.complexSteps.length && item.complexSteps.length === 1) {
      steps.push(`同じ一連の流れを合計${item.complexSetCount}セットになるまで繰り返す。セット間は当日の指定休息を確保する。`);
    }
    return steps;
  }

  const splitSteps = splitSprintProcedure(item, score);
  if (splitSteps.length) return splitSteps;

  const instructions = String(exercise?.instructions || "")
    .split(/→|\n+|。+/)
    .map(value => value.trim())
    .filter(Boolean)
    .slice(0, 8);
  if (instructions.length >= 2) return instructions;

  const steps = [];
  if (isTimedSprintItem(item)) {
    const target = sprintSettingSummary(item, score);
    steps.push("開始前に走路・スタート位置・計時方法を確認し、当日の基準をそろえる。");
    steps.push(`${item.title}を${target}で実施する。最初の1本は力みより姿勢と接地の質を優先する。`);
    steps.push("本数間は次の反復で同じ走姿勢を再現できるまで回復し、タイムだけを追って休息を削らない。");
  } else {
    steps.push(dayMenuFallbackInstructions(item));
    if (exercise?.cue || item.detail) steps.push(`主キューは「${exercise?.cue || item.detail}」。1反復で意識するポイントを増やし過ぎない。`);
  }
  return steps.filter(Boolean).slice(0, 8);
}

function splitSprintProcedure(item, score) {
  const title = String(item.title || "");
  if (!/^\(\s*\d{2,3}m(?:\s*\+\s*\d{2,3}m)+\s*\)×\d+set/i.test(title)) return [];
  const bridgeParts = String(item.session?.bridge || "")
    .split(/→|\n+/)
    .map(value => value.trim())
    .filter(Boolean);
  const distances = sprintDistances(title);
  if (!distances.length) return [];
  const startIndex = bridgeParts.findIndex(part => new RegExp(`^${distances[0]}m\\b`, "i").test(part));
  if (startIndex < 0) return [dayMenuFallbackInstructions(item)];

  const steps = [];
  for (let i = startIndex; i < bridgeParts.length && steps.length < 8; i++) {
    const part = bridgeParts[i];
    const run = part.match(/^(\d{2,3})m\s*(\d{2,3})?(?:\s*[〜~\-]\s*(\d{2,3}))?\s*[%％]?/i);
    if (run) {
      const distance = Number(run[1]);
      const band = targetPercentForDistance(item, score, distance);
      steps.push(`${distance}m：MAX ${formatPercentBand(band)}を目安に走る。姿勢・接地・リズムを崩さず、区間終盤まで速度を運ぶ。`);
      continue;
    }
    if (/^\d+(?:〜\d+)?秒(?:休息)?$/.test(part)) {
      steps.push(`${part.replace(/休息$/, "")}休息。完全に落ち着き過ぎず、次の区間で速さを再構築できる状態に整える。`);
      continue;
    }
    if (/^\d+(?:〜\d+)?分休息$/.test(part)) {
      steps.push(`ここまでを1セットとして${part}。呼吸・脚の張り・接地感を整えてから次セットへ進む。`);
      continue;
    }
    const repeat = part.match(/^同内容(\d+)セット目$/);
    if (repeat) {
      steps.push(`同じ内容を${repeat[1]}セット目まで実施する。1セット目より2〜3％以上低下したら追加しない。`);
      break;
    }
    if (steps.length && !/^\d/.test(part)) break;
  }
  return steps;
}

async function ensureSprintBaselines() {
  if (Array.isArray(state.sprintBaselineMeasurements)) return state.sprintBaselineMeasurements;
  if (state.sprintBaselineLoading) return state.sprintBaselineLoading;
  state.sprintBaselineLoading = records(
    "measurements",
    { sportProfileId: config.sportProfileId, measurementType: "SPRINT_TIME" },
    "date",
    "DESC",
    100
  )
    .then(result => {
      state.sprintBaselineMeasurements = result.records || [];
      return state.sprintBaselineMeasurements;
    })
    .finally(() => { state.sprintBaselineLoading = null; });
  return state.sprintBaselineLoading;
}

function isTimedSprintItem(item) {
  const title = String(item?.title || "");
  return item?.section === "sprint"
    || /^\(\s*\d{2,3}m(?:\s*\+\s*\d{2,3}m)+/.test(title)
    || /\d{2,3}m.*(?:ダッシュ|スプリント|全力走|流し|テンポ|ビルドアップ)/i.test(title);
}

function sprintDistances(title) {
  return [...String(title || "").matchAll(/(\d{2,3})m\b/gi)].map(match => Number(match[1]));
}

function targetPercentForDistance(item, score, distance) {
  const bridge = String(item.session?.bridge || "");
  const match = bridge.match(new RegExp(`${distance}m\\s*(\\d{2,3})(?:\\s*[〜~\\-]\\s*(\\d{2,3}))?\\s*[%％]`, "i"));
  if (match) return [Number(match[1]), Number(match[2] || match[1])];

  const title = String(item.title || "");
  if (/神経プライマー/.test(title) && /ダッシュ/.test(title)) return [95, 100];
  if (/ビルドアップ/.test(title)) return [80, 90];
  if (/テンポ/.test(title)) return [70, 80];
  if (/流し/.test(title)) return [80, 90];
  if (/全力|max-v/i.test(title)) return [98, 100];
  if (score >= 10) return [98, 100];
  if (score === 9) return [95, 98];
  if (score === 8) return [90, 94];
  if (score === 7) return [85, 89];
  if (score === 6) return [80, 84];
  return [70, 79];
}

function sprintSettingSummary(item, score) {
  if (!isTimedSprintItem(item)) return item.dose || "当日の指定どおり";
  const distances = sprintDistances(item.title);
  if (!distances.length) return `MAX ${formatPercentBand(targetPercentForDistance(item, score, null))}`;
  return distances.map(distance => `${distance}m ${formatPercentBand(targetPercentForDistance(item, score, distance))}`).join(" / ");
}

function formatPercentBand(band) {
  const [low, high] = band || [];
  if (!Number.isFinite(low)) return "指定％";
  return low === high ? `${low}%` : `${low}〜${high}%`;
}

function renderSprintTiming(item, score, measurements) {
  const section = element("section", "day-menu-timing");
  const head = element("div", "day-menu-timing__head");
  head.append(element("h4", "", "設定タイム"), element("span", "", "距離別MAX × 指定速度％"));
  section.append(head);

  if (!Array.isArray(measurements)) {
    section.append(element("p", "day-menu-timing__loading", "登録済みのスプリント基準記録を確認中…"));
    return section;
  }

  const distances = sprintDistances(item.title);
  if (!distances.length) {
    section.append(element("p", "day-menu-timing__loading", `目標速度：MAX ${formatPercentBand(targetPercentForDistance(item, score, null))}`));
    return section;
  }

  const grid = element("div", "day-menu-timing__grid");
  distances.forEach(distance => {
    const band = targetPercentForDistance(item, score, distance);
    const baseline = bestSprintBaseline(distance, measurements);
    const explicitTarget = explicitSprintTargetTime(item, distance);
    const card = element("div", "day-menu-timing__card");
    card.append(element("strong", "day-menu-timing__distance", `${distance}m`), element("span", "day-menu-timing__percent", `MAX ${formatPercentBand(band)}`));
    if (explicitTarget) {
      card.append(
        element("b", "day-menu-timing__target", explicitTarget),
        element("small", "", "正本に保存された設定タイム / 設計値")
      );
    } else if (baseline) {
      card.append(
        element("b", "day-menu-timing__target", sprintTargetTimeText(baseline.timeSec, band, distance)),
        element("small", "", `参考MAX ${Number(baseline.timeSec).toFixed(2)}秒 / ${formatShortDate(baseline.date)}${baseline.dataQuality === "LIMITED" || baseline.measurementMethod === "UNREPORTED" ? " / 条件未統一" : ""}`)
      );
    } else {
      card.append(
        element("b", "day-menu-timing__target day-menu-timing__target--missing", "基準記録未登録"),
        element("small", "", "距離別MAXを登録すると設定タイムを自動算出します。")
      );
    }
    grid.append(card);
  });
  section.append(grid);
  section.append(element("p", "day-menu-timing__note", "設定タイムは距離別MAXの平均速度比から算出する参考値です。比較時は計時方式・スタート・走路・シューズ等の条件をそろえてください。"));
  return section;
}

function explicitSprintTargetTime(item, distance) {
  const sources = [item?.session?.requirements, item?.session?.notes, item?.session?.bridge, item?.detail]
    .filter(Boolean)
    .map(String);
  const pattern = new RegExp(`${distance}m\\s*[:：]?\\s*(\\d{1,2}(?:\\.\\d+)?)\\s*[〜~\\-]\\s*(\\d{1,2}(?:\\.\\d+)?)\\s*秒`, "i");
  for (const source of sources) {
    const match = source.match(pattern);
    if (match) return `${match[1]}〜${match[2]}秒`;
  }
  return "";
}

function bestSprintBaseline(distance, measurements) {
  return measurements
    .filter(item => Number(item.distanceM) === Number(distance) && Number(item.timeSec || item.measurementValue) > 0)
    .map(item => ({ ...item, timeSec: Number(item.timeSec || item.measurementValue) }))
    .sort((a, b) => a.timeSec - b.timeSec)[0] || null;
}

function sprintTargetTimeText(maxTimeSec, band, distance) {
  const [low, high] = band;
  const fastest = maxTimeSec / (high / 100);
  const slowest = maxTimeSec / (low / 100);
  const digits = distance <= 60 ? 2 : 1;
  return `${fastest.toFixed(digits)}〜${slowest.toFixed(digits)}秒`;
}

function dayMenuSectionPurpose(section) {
  const map = {
    warmup: "体温と可動域を上げ、次の高速動作へ安全につなげる。",
    primer: "神経系を起こし、接地とリズムを鋭くしてメイン練習の質を高める。",
    sprint: "高い走速度と姿勢を保ち、助走速度・スピード持久力へつなげる。",
    main: "助走から踏切・跳躍局面の質を高め、三段跳の実戦動作へつなげる。",
    supplemental: "メイン動作を支える筋力・体幹・出力を補強する。",
    cooldown: "緊張を下げ、回復へ移行する。",
    other: "当日のセッション目的に沿って必要な適応を積み上げる。"
  };
  return map[section] || map.other;
}

function dayMenuSectionCue(section) {
  const map = {
    warmup: "動きを急がず、痛みのない範囲で徐々に可動域と速度を上げる。",
    primer: "力み過ぎず、短い接地とリズムを優先する。",
    sprint: "本数より質を優先し、姿勢・接地・速度が崩れたら休息を延ばす。",
    main: "助走リズムと踏切姿勢を優先し、無理に距離だけを追わない。",
    supplemental: "反動でごまかさず、狙った部位と姿勢を保つ。",
    cooldown: "呼吸を整え、身体の緊張を落とす。",
    other: "当日の目的と指定された量・強度を優先する。"
  };
  return map[section] || map.other;
}

function dayMenuFallbackInstructions(item) {
  const title = String(item.title || "");
  const split = title.match(/^\(([^)]+)\)×(\d+)set(?:\s+rest([0-9〜]+)min)?/i);
  if (split) {
    return `${split[1]}を1セットとして${split[2]}セット実施する。セット内は表記順に走り、${split[3] ? `セット間は${split[3]}分休息する。` : "セット間は十分に回復してから次へ進む。"}`;
  }
  return item.dose ? `${item.title}を「${item.dose}」の設定で実施する。` : `${item.title}を当日のメニュー表記どおり実施する。`;
}

function dayMenuRestFromTitle(title) {
  const match = String(title || "").match(/rest([0-9〜]+)min/i);
  return match ? `${match[1]}分` : "";
}

function intensityBand(score) {
  if (!Number.isFinite(score)) return "medium";
  if (score <= 3) return "low";
  if (score <= 7) return "medium";
  return "high";
}

function resolvedTrainingIntensity(text, session, explicitValue = "") {
  const explicit = itemIntensityScore(explicitValue);
  if (explicit !== null) return explicit;
  return judgeTrainingIntensity(text, session);
}

function itemIntensityScore(value) {
  const raw = String(value || "").trim().toUpperCase().replace(/[・〜~_\s]/g, "-");
  if (!raw) return null;
  const tenScale = raw.match(/(?:^|[^0-9])(10|[1-9])\s*\/\s*10(?:$|[^0-9])/);
  if (tenScale) return Math.max(1, Math.min(10, Number(tenScale[1])));
  if (raw.includes("REST") || raw.includes("RECOVERY")) return 1;
  if (raw.includes("MAX") || raw.includes("COMPETITION")) return 10;
  if (raw.includes("VERY-HIGH")) return 9;
  if (raw.includes("HIGH") && (raw.includes("MEDIUM") || raw.includes("MIDDLE"))) return 8;
  if (raw.includes("HIGH")) return 8;
  if (raw.includes("LOW") && (raw.includes("MEDIUM") || raw.includes("MIDDLE"))) return 4;
  if (raw.includes("MEDIUM") || raw.includes("MIDDLE")) return 6;
  if (raw.includes("LOW")) return 3;
  return null;
}

function bridgeIntensityEstimate(value, session) {
  return judgeTrainingIntensity(value, session);
}

function judgeTrainingIntensity(value, session) {
  const text = String(value || "");
  const normalized = text.toLowerCase();
  if (isRecoveryOnlyItem(text)) return 1;
  const explicitTenScale = text.match(/強度\s*(10|[1-9])\s*\/\s*10/);
  if (explicitTenScale) return Math.max(1, Math.min(10, Number(explicitTenScale[1])));
  const percentages = [...text.matchAll(/(\d{2,3})(?:\s*[〜~\-]\s*(\d{2,3}))?\s*%/g)]
    .flatMap(match => [Number(match[1]), Number(match[2] || match[1])])
    .filter(Number.isFinite);
  if (percentages.length) {
    const peak = Math.max(...percentages);
    if (peak >= 100) return 10;
    if (peak >= 95) return 9;
    if (peak >= 90) return 8;
    if (peak >= 80) return 7;
    if (peak >= 70) return 6;
    if (peak >= 60) return 5;
    return 3;
  }

  const compoundRun = /^\(\s*\d{2,3}m(?:\s*\+\s*\d{2,3}m)+\s*\)×\d+set/i.test(text.trim());
  if (compoundRun) return Math.max(8, sessionIntensity(session) || 8);
  if (/アクティブレスト|active[\s_-]*rest/i.test(text)) return 2;
  if (/ジャンプスクワット/.test(normalized)) return 7;
  if (/フライングスプリット/.test(normalized)) return 7;
  if (/^\d+(?:〜\d+)?秒(?:休息)?$/.test(text.trim())) return 1;
  if (/^\d+(?:〜\d+)?分休息$/.test(text.trim())) return 1;
  if (/^(?:休息|rest|完全休養|完全休息)$/i.test(text.trim())) return 1;
  if (/クール|整理運動|静的ストレッチ|呼吸/.test(normalized)) return 1;
  if (/ウォーム|動的モビリティ|モビリティ|可動域|aマーチ|マーチ/.test(normalized)) return 2;
  if (/aスキップ|スキップ|低振幅ポゴ|ポゴ|ロープフロー|ドリル/.test(normalized)) return 3;
  if (/デッドバグ|ヒラメ筋|soleus|アイソ|プランク|ヒップリフト|補強|体幹/.test(normalized)) return 4;
  if (/メディシン|medicine|\bmb\b|直上投げ|後方投げ/.test(normalized)) return 5;
  if (/ビルドアップ|流し|神経プライマー|primer/.test(normalized)) return 6;
  if (/ランスルー|助走通過|踏切通過|助走チェック/.test(normalized)) return 7;
  if (/全助走.*(?:tj|トリプル|三段跳)|(?:tj|トリプル|三段跳).*全助走|competition|本番/.test(normalized)) return 10;
  if (/バウンディング|ホップ|ステップ|ジャンプ|跳躍|踏切/.test(normalized)) return 8;
  if (/ダッシュ|全力走|max-v|スプリント|tempo|テンポ|\(\s*\d{2,3}m\s*\+|\d{2,3}m/.test(normalized)) {
    return Math.max(8, sessionIntensity(session) || 8);
  }
  if (/スクワット|deadlift|デッドリフト|rdl|split squat|スプリットスクワット|ハイクリーン|クリーン|ベンチ|プレス|筋力|strength/.test(normalized)) {
    return Math.max(6, Math.min(8, sessionIntensity(session) || 6));
  }

  return sessionIntensity(session) || 5;
}

function inferDayMenuSection(value) {
  const text = String(value || "").toLowerCase();
  if (/クール|整理運動|静的ストレッチ/.test(text)) return "cooldown";
  if (/ウォーム|ストレッチ|可動域|モビリティ|腹圧/.test(text)) return "warmup";
  if (/リバースブリッジ|スキップ|ポゴ|ドリル|ロープフロー|プライオ|神経プライマー/.test(text)) return "primer";
  if (/ダッシュ|全力走|max-v|スプリント|流し|テンポ/.test(text)) return "sprint";
  if (/跳躍|助走|踏切|トリプル|バウンディング|ホップ|ステップ|ジャンプ/.test(text)) return "main";
  if (/メディシン|mb|プランク|ヒップリフト|スクワット|補強|体幹|投げ/.test(text)) return "supplemental";
  return "other";
}

function sessionDoseText(session) {
  return [
    session.plannedDistanceM && `${session.plannedDistanceM}m`,
    session.plannedReps && `${session.plannedReps}回`,
    session.plannedSets && `${session.plannedSets}セット`,
    session.plannedWeightKg && `${session.plannedWeightKg}kg`,
    session.plannedRestSec && `休息${session.plannedRestSec}秒`
  ].filter(Boolean).join(" / ");
}

function slotType(sessions) {
  return !sessions.length ? "empty" : sessions.every(isRestDay) ? "rest" :
    sessions.some(isRestDay) ? "conflict" : "plan";
}

function slotTitle(sessions) {
  return ({ empty: "未登録", rest: "完全休養", conflict: "休養と練習が重複" })[slotType(sessions)] ||
    sessions.map(s => s.title || s.mainAdaptation || s.role || "計画").join(" ／ ");
}

function renderWeekView() {
  const wrap = element("div", "week-view");
  wrap.append(renderPeriodNavigator("week"));
  const start = startOfWeek(state.selectedDate || state.today);
  const dates = Array.from({ length: 7 }, (_, index) => addDays(start, index));
  const groups = dates.map(daySessions);
  const count = kind => groups.filter(g => slotType(g) === kind).length;
  const header = sectionHeader(start.slice(0, 4) + "年 " + formatShortDate(start) + " – " + formatShortDate(dates[6]),
    ["練習 " + count("plan") + "日", "休養 " + count("rest") + "日", "未登録 " + count("empty") + "日",
      count("conflict") && "要確認 " + count("conflict") + "日"].filter(Boolean).join("　"));
  wrap.append(header);
  const list = element("div", "field-week");
  dates.forEach((date, i) => {
    const sessions = groups[i];
    const card = element("button", "field-day");
    card.type = "button";
    card.dataset.type = slotType(sessions);
    if (date === state.today) card.setAttribute("aria-current", "date");
    card.append(element("span", "", formatShortDate(date) + " " + weekdayName(date)),
      element("strong", "", slotTitle(sessions)), element("span", "", card.dataset.type === "plan" ?
        sessions.map(loadLabel).filter(Boolean).join(" / ") : "›"));
    card.addEventListener("click", () => runUiAction(card, "日別データを読み込み中",
      () => loadDayContext(date, { motion: true })).catch(showFatalError));
    list.append(card);
  });
  wrap.append(list);
  return wrap;
}

function renderMonthView() {
  const wrap = element("div", "month-view");
  wrap.append(renderPeriodNavigator("month"));
  const [year, month] = (state.selectedDate || state.today).split("-").map(Number);
  wrap.append(sectionHeader("月間トレーニング", `${year}年${month}月`));

  const grid = element("div", "month-grid");
  ["月", "火", "水", "木", "金", "土", "日"].forEach(label => grid.append(element("div", "month-label", label)));

  const first = `${year}-${pad(month)}-01`;
  const lead = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  for (let i = 0; i < lead; i++) grid.append(element("div", "month-day month-day--empty"));

  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let day = 1; day <= count; day++) {
    const date = `${year}-${pad(month)}-${pad(day)}`;
    const sessions = daySessions(date);
    const primary = sessions[0] || null;
    const cell = element("button", "month-day");
    cell.type = "button";
    cell.dataset.today = String(date === state.today);
    cell.dataset.type = slotType(sessions);
    cell.setAttribute("aria-label", formatJapaneseDate(date) + " " + slotTitle(sessions));
    cell.append(element("span", "month-day__number", String(day)));
    const tag = ({ empty: "—", rest: "休", conflict: "！" })[cell.dataset.type] ||
      ({ HIGH: "高", MEDIUM: "中", LOW: "低", MAX: "最大", RECOVERY: "回復" })[primary?.intensity] || "計画";
    cell.append(element("span", "field-tag", tag), element("span", "month-day__main", slotTitle(sessions)));
    cell.addEventListener("click", () => runUiAction(cell, "日別データを読み込み中", () => loadDayContext(date, { motion: true })).catch(showFatalError));
    grid.append(cell);
  }
  wrap.append(grid);
  return wrap;
}

function renderPeriodNavigator(mode) {
  const labels = {
    day: ["← 前日", "翌日 →"],
    week: ["← 前週", "翌週 →"],
    month: ["← 前月", "翌月 →"]
  };
  const nav = element("div", "period-nav");
  const previous = element("button", "period-nav__button", labels[mode][0]);
  const today = element("button", "period-nav__today", "今日へ");
  const next = element("button", "period-nav__button", labels[mode][1]);
  previous.type = today.type = next.type = "button";
  previous.addEventListener("click", () => runUiAction(previous, "期間データを読み込み中", () => navigatePeriod(mode, -1)).catch(showFatalError));
  next.addEventListener("click", () => runUiAction(next, "期間データを読み込み中", () => navigatePeriod(mode, 1)).catch(showFatalError));
  today.addEventListener("click", () => runUiAction(today, "今日のデータを読み込み中", () => navigateToToday(mode)).catch(showFatalError));
  nav.append(previous, today, next);
  return nav;
}

async function navigatePeriod(mode, direction) {
  const current = state.selectedDate || state.today;
  const date = mode === "month" ? addMonths(current, direction) : addDays(current, direction * (mode === "week" ? 7 : 1));
  return showPeriod(mode, date);
}

async function navigateToToday(mode) {
  const today = todayInTimezone();
  const changed = today !== state.today;
  state.today = today;
  return showPeriod(mode, today, { force: changed });
}

async function showPeriod(mode, date, { force = false, motion = true } = {}) {
  if (mode === "day") return loadDayContext(date, { force, motion });
  const ready = await selectPeriod(mode, date, async current => {
    const start = startOfWeek(date);
    const range = mode === "week" ? { start, end: addDays(start, 6) } : monthRange(date);
    const key = range.start + "|" + range.end;
    if (!force && state.loadedSessionRanges.has(key)) return true;
    setConnection("idle", "期間データ取得中");
    const result = await records("sessions", {
      sessionDate: { $gte: range.start, $lte: range.end }, sportProfileId: config.sportProfileId
    }, "sessionDate", "ASC", 100);
    if (!current()) return false;
    for (const day of state.dayCache.keys()) {
      if (day >= range.start && day <= range.end) state.dayCache.delete(day);
    }
    replaceSessionsForRange(range.start, range.end, result.records || []);
    state.loadedSessionRanges.add(key);
    return true;
  });
  if (!ready || selecting || mode !== state.viewMode || date !== state.selectedDate) return false;
  renderDashboard({ motion });
  setConnection("ready", "最新データ");
  return true;
}

function replaceSessionsForRange(start, end, incoming) {
  const outside = state.sessions.filter(item => {
    const date = dateOnly(item.sessionDate);
    return !date || date < start || date > end;
  });
  const merged = new Map(outside.map(item => [item.sessionId, item]));
  incoming.forEach(item => merged.set(item.sessionId, item));
  state.sessions = [...merged.values()].sort((a, b) => String(a.sessionDate).localeCompare(String(b.sessionDate)));
}

function sessionOutline(session) {
  if (!session) return [];
  const raw = String(session.bridge || "").trim();
  if (!raw) return session.purpose ? [session.purpose] : [];
  return compactBridgeItems(raw);
}

function sessionHighlights(session, maxItems = 3) {
  if (!session) return [];
  const outline = sessionOutline(session);
  if (!outline.length) return [];
  const mainPattern = /全助走|短助走|トリプル|跳躍|踏切|ダッシュ|全力走|スプリント|max-v|ハングクリーン|クリーン|スクワット|bsq|バウンディング|テンポ|ポゴ|メディシン|mb|投げ/i;
  const warmupPattern = /ウォーム|ストレッチ|モビリティ|可動域|腹圧|深部体幹/i;
  const prioritized = [
    ...outline.filter(item => mainPattern.test(item) && !warmupPattern.test(item)),
    ...outline.filter(item => !mainPattern.test(item) && !warmupPattern.test(item)),
    ...outline.filter(item => warmupPattern.test(item))
  ];
  return [...new Set(prioritized)].slice(0, maxItems);
}

function compactTrainingLabel(session) {
  if (!session) return "—";
  const raw = [session.role, session.title, session.intensity].filter(Boolean).join(" ").toUpperCase();
  if (/REST/.test(raw) && !/ACTIVE/.test(raw)) return "REST";
  if (/RECOVERY|ACTIVE_REST|CONDITION/.test(raw)) return "REC";
  if (/COMPETITION|MEET|SPECIFIC|SIMULATION/.test(raw)) return "SPEC";
  if (/WEIGHT|POWER|STRENGTH|CLEAN|SQUAT/.test(raw)) return "POW";
  if (/TRIPLE|JUMP|跳躍/.test(raw)) return "JUMP";
  if (/RUN-UP|CONTROL|APPROACH|助走/.test(raw)) return "RUN";
  if (/PLYOMETRIC|ELASTIC|BOUND|POGO/.test(raw)) return "ELASTIC";
  if (/SPEED|SPRINT|MAX-V|ENDURANCE/.test(raw)) return "SPEED";
  return shortLabel(session.role || session.title || "PLAN").slice(0, 8);
}

function monthMainText(session) {
  const highlights = sessionHighlights(session, 2);
  if (highlights.length) return highlights.join(" / ");
  return session.title || session.purpose || session.role || "";
}

function renderSecondaryWorkspace() {
  const shell = element("section", "secondary-workspace panel--wide");
  const nav = element("nav", "secondary-tabs");
  nav.setAttribute("aria-label", "データセクション");
  [
    ["history", "実施記録"],
    ["exercises", "種目ライブラリ"],
    ["measurements", "計測基準・記録"]
  ].forEach(([view, label]) => {
    const button = element("button", "secondary-tab", label);
    button.type = "button";
    button.dataset.active = String(state.secondaryView === view);
    button.setAttribute("aria-pressed", String(state.secondaryView === view));
    button.addEventListener("click", () => runUiAction(button, "データを読み込み中", () => switchSecondaryView(view)).catch(showFatalError));
    nav.append(button);
  });

  const content = element("div", "secondary-content");
  if (state.secondaryView === "exercises") content.append(renderExercises());
  else if (state.secondaryView === "measurements") content.append(renderMeasurements());
  else content.append(renderHistory());
  shell.append(nav, content);
  return shell;
}

async function switchSecondaryView(view) {
  ++detailRevision;
  state.secondaryView = view;
  if (view !== "measurements" || state.measurementTrendsLoaded || state.measurementLoading) {
    renderDashboard({ motion: true });
    return;
  }
  state.measurementLoading = true;
  renderDashboard({ motion: true });
  try {
    const result = await records("measurements", { sportProfileId: config.sportProfileId }, "date", "DESC", 30);
    state.measurements = result.records || [];
    state.measurementTrendsLoaded = true;
  } finally {
    state.measurementLoading = false;
    renderDashboard({ motion: true });
  }
}

async function searchExerciseLibrary(query) {
  ++detailRevision;
  const normalized = String(query || "").trim();
  const revision = (state.searchRevision || 0) + 1;
  state.searchRevision = revision;
  state.exerciseSearchLoading = false;
  state.exerciseSearchQuery = normalized;
  state.exerciseSearchError = "";
  if (!normalized) {
    state.exerciseSearchResults = null;
    renderDashboard();
    return;
  }
  state.exerciseSearchLoading = true;
  renderDashboard();
  try {
    const result = await api("searchExercises", { query: normalized, includeArchived: false, limit: 20 });
    if (revision === state.searchRevision) state.exerciseSearchResults = result.results || [];
  } catch (error) {
    if (error?.code === "WEB_AUTH_REQUIRED") throw error;
    if (revision !== state.searchRevision) return;
    state.exerciseSearchResults = [];
    state.exerciseSearchError = error?.message || "検索できませんでした。";
  } finally {
    if (revision === state.searchRevision) {
      state.exerciseSearchLoading = false;
      renderDashboard();
    }
  }
}

function renderHistory() {
  const panel = element("section", "secondary-panel");
  panel.append(sectionHeader("最近の実施記録", "保存済み記録＋REST予定"));
  const list = element("div", "card-list");
  const items = combinedHistoryItems().slice(0, 8);
  if (!state.secondaryLoaded) list.append(empty("バックグラウンドで読み込み中…"));
  else if (!items.length) list.append(empty("実施記録はまだありません。"));
  items.forEach(item => {
    if (item.kind === "rest") {
      list.append(recordCard(
        "REST予定（実施記録なし）",
        formatJapaneseDate(item.date),
        `${item.session.title || "完全休養"} / 当日の実施記録は0件。予定と実施済みは区別します。`
      ));
      return;
    }
    const execution = item.execution;
    list.append(recordCard(
      execution.exerciseName || "実施記録",
      formatJapaneseDate(dateOnly(execution.executionDate)),
      [execution.successes, execution.improvements, execution.voiceTranscriptNormalized].filter(Boolean).join(" / ")
    ));
  });
  panel.append(list);
  return panel;
}

function combinedHistoryItems() {
  const executionDates = new Set(state.executions.map(item => dateOnly(item.executionDate)).filter(Boolean));
  const executionItems = state.executions.map(execution => ({
    kind: "execution",
    date: dateOnly(execution.executionDate),
    sortKey: `${dateOnly(execution.executionDate)}T${execution.recordedAt || "23:59:59"}`,
    execution
  }));
  const restItems = state.historySessions
    .filter(session => isExplicitCompletedRest(session, executionDates))
    .map(session => ({
      kind: "rest",
      date: dateOnly(session.sessionDate),
      sortKey: `${dateOnly(session.sessionDate)}T23:59:58`,
      session
    }));
  return [...executionItems, ...restItems].sort((a, b) => String(b.sortKey).localeCompare(String(a.sortKey)));
}

function isExplicitCompletedRest(session, executionDates) {
  const date = dateOnly(session?.sessionDate);
  if (!state.executionWindowComplete || !date || date >= state.today || executionDates.has(date)) return false;
  return isVisibleSession(session) && isRestDay(session);
}

function renderExercises() {
  const panel = element("section", "secondary-panel");
  const count = state.exerciseSearchResults === null ? state.exercises.length : state.exerciseSearchResults.length;
  panel.append(sectionHeader("種目ライブラリ", state.exerciseSearchLoading ? "検索中" : `${count}件表示`));

  const form = element("form", "exercise-search");
  form.dataset.query = state.exerciseSearchQuery;
  const input = element("input", "exercise-search__input");
  input.type = "search";
  input.value = state.exerciseSearchQuery;
  input.placeholder = "種目名・別名・目的で検索";
  input.setAttribute("aria-label", "種目ライブラリを検索");
  const submit = element("button", "exercise-search__button", state.exerciseSearchLoading ? "検索中…" : "検索");
  submit.type = "submit";
  submit.disabled = state.exerciseSearchLoading;
  form.append(input, submit);
  if (state.exerciseSearchQuery) {
    const clear = element("button", "exercise-search__clear", "クリア");
    clear.type = "button";
    clear.addEventListener("click", () => searchExerciseLibrary("").catch(showFatalError));
    form.append(clear);
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    runUiAction(submit, "種目マスターを検索中", () => searchExerciseLibrary(input.value)).catch(showFatalError);
  });
  panel.append(form);

  const list = element("div", "card-list exercise-results");
  if (state.exerciseSearchLoading) {
    list.append(empty("正本の種目マスターを検索しています…"));
  } else if (state.exerciseSearchError) {
    list.append(element("div", "error", state.exerciseSearchError));
  } else {
    const entries = state.exerciseSearchResults === null
      ? state.exercises.slice(0, 6).map(exercise => ({ exercise, matchedFields: [] }))
      : state.exerciseSearchResults;
    if (!entries.length) list.append(empty("該当する種目はありません。別のキーワードを試してください。"));
    entries.forEach(entry => {
      const exercise = entry.exercise || entry;
      list.append(exerciseLibraryCard(exercise, entry.matchedFields || []));
    });
  }
  panel.append(list);
  return panel;
}

function exerciseLibraryCard(exercise, matchedFields = []) {
  const card = element("button", "record-card exercise-card");
  card.type = "button";
  const top = element("div", "record-card__top");
  top.append(
    element("h3", "", exercise.yukiName || exercise.generalName || "種目"),
    pill(exercise.category || "EXERCISE", true)
  );
  card.append(top);
  const body = [
    exercise.mainPurpose,
    exercise.initialPrescription,
    exercise.rest ? `休息 ${exercise.rest}` : ""
  ].filter(Boolean).join(" / ");
  if (body) card.append(element("p", "", body));
  if (matchedFields.length) card.append(element("p", "exercise-match", `一致: ${matchedFields.join("・")}`));
  card.append(element("span", "exercise-card__open", "詳細を見る →"));
  card.addEventListener("click", () => runUiAction(card, "種目詳細を読み込み中", () => openExerciseDetail(exercise.exerciseId)).catch(showFatalError));
  return card;
}

async function openExerciseDetail(exerciseId) {
  if (!exerciseId || selecting) return;
  const revision = ++detailRevision, period = selectionId;
  const current = () => revision === detailRevision && period === selectionId && state.webSessionToken && !displayFailed;
  let exercise = state.exerciseDetailCache.get(exerciseId);
  if (!exercise) {
    try {
      const result = await api("getRecord", { entity: "exercises", key: exerciseId });
      if (!current()) return;
      exercise = result.record || null;
      if (!exercise) throw new Error("種目マスターの詳細を取得できませんでした。");
      state.exerciseDetailCache.set(exerciseId, exercise);
    } catch (error) {
      if (current() || error?.code === "WEB_AUTH_REQUIRED") throw error;
      return;
    }
  }
  if (current() && !document.querySelector(".exercise-dialog[open]")) showExerciseDetailDialog(exercise);
}

function showExerciseDetailDialog(exercise) {
  const dialog = element("dialog", "exercise-dialog");
  const card = element("div", "exercise-dialog__card");
  const top = element("div", "exercise-dialog__top");
  const heading = element("div");
  heading.append(
    element("span", "eyebrow eyebrow--cyan", exercise.category || "EXERCISE MASTER"),
    element("h2", "", exercise.yukiName || exercise.generalName || "種目詳細")
  );
  const close = element("button", "icon-button", "×");
  close.type = "button";
  close.setAttribute("aria-label", "閉じる");

  top.append(heading, close);

  const summary = element("div", "exercise-detail-summary");
  summary.append(
    metaItem("強度", exercise.intensity || "未登録"),
    metaItem("標準設定", exercise.initialPrescription || "未登録"),
    metaItem("休息", exercise.rest || "未登録")
  );
  card.append(top, summary);
  appendExerciseDetail(card, "目的", exercise.mainPurpose);
  appendExerciseDetail(card, "やり方・手順", exercise.instructions);
  appendExerciseDetail(card, "意識するポイント", exercise.cue);
  appendExerciseDetail(card, "成功の感覚", exercise.successFeeling);
  appendExerciseDetail(card, "対象能力", exercise.targetAbility);
  appendExerciseDetail(card, "避けること", exercise.avoid);
  appendExerciseDetail(card, "終了基準", exercise.stopCondition);
  appendExerciseDetail(card, "三段跳への接続", exercise.bridge);
  appendExerciseDetail(card, "器具", exercise.equipment);

  dialog.append(card);
  document.body.append(dialog);
  dialog.setAttribute("aria-label", heading.querySelector("h2").textContent);
  const origin = document.activeElement;
  let closing = false;
  const dismiss = () => {
    if (closing || !dialog.open) return;
    closing = true;
    const exit = play(dialog, [{opacity:1,transform:"none"}, {opacity:0,transform:"translateY(26px) scale(.98)"}], 145);
    const finish = () => { if (dialog.open) dialog.close(); };
    if (exit?.finished?.then) exit.finished.then(finish, finish);
    else finish();
  };
  close.addEventListener("click", dismiss);
  dialog.addEventListener("click", e => { if (e.target === dialog) dismiss(); });
  dialog.addEventListener("cancel", e => { e.preventDefault(); dismiss(); });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (origin?.isConnected) origin.focus({ preventScroll:true });
  });
  dialog.showModal();
  play(dialog, [{opacity:.35,transform:"translateY(52px) scale(.965)"}, {opacity:1,transform:"none"}], 355);
  play(summary, [{opacity:.18,transform:"translateY(9px)"}, {opacity:1,transform:"none"}], 280, 80);
}

function appendExerciseDetail(parent, label, value) {
  if (!String(value || "").trim()) return;
  const section = element("section", "exercise-detail-section");
  section.append(element("h3", "", label), element("p", "", value));
  parent.append(section);
}

function renderMeasurements() {
  const panel = element("section", "secondary-panel");
  panel.append(sectionHeader("計測基準・記録", state.measurementTrendsLoaded ? "値の出所・計測条件を明示" : "参考値の根拠を表示"));
  if (state.measurementLoading) {
    const loading = element("div", "metric-grid");
    loading.append(empty("計測データを読み込み中…"));
    panel.append(loading);
    return panel;
  }

  const sprintItems = state.measurements.filter(item => item.measurementType === "SPRINT_TIME");
  const conditionItems = state.measurements.filter(item => item.measurementType !== "SPRINT_TIME");

  const sprintBlock = element("section", "measurement-block");
  const sprintHead = element("div", "measurement-block__head");
  sprintHead.append(
    element("h3", "", "スプリント基準記録"),
    element("p", "", "設定タイム算出に使う距離別の参考MAX。実測・申告の別と計測条件をそのまま表示します。")
  );
  sprintBlock.append(sprintHead);
  const sprintGrid = element("div", "metric-grid metric-grid--sprint");
  const sprintGroups = sprintMeasurementGroups(sprintItems);
  if (!sprintGroups.length) sprintGrid.append(empty("スプリント基準記録はまだありません。"));
  sprintGroups.forEach(([distance, items]) => sprintGrid.append(sprintBaselineMetricCard(distance, items)));
  sprintBlock.append(sprintGrid);
  panel.append(sprintBlock);

  const conditionBlock = element("section", "measurement-block");
  const conditionHead = element("div", "measurement-block__head");
  conditionHead.append(
    element("h3", "", "コンディション実測"),
    element("p", "", "睡眠・安静時心拍・HRVなど、正本に実測記録がある項目だけを表示します。推定値は作りません。")
  );
  conditionBlock.append(conditionHead);
  const conditionGrid = element("div", "metric-grid");
  const groups = groupMeasurements(conditionItems);
  if (!groups.length) {
    conditionGrid.append(empty("現在、日々のコンディション実測値は正本に登録されていません。登録されるまで推定表示は行いません。"));
  } else {
    groups.slice(0, 8).forEach(([type, items]) => conditionGrid.append(measurementMetricCard(type, items)));
  }
  conditionBlock.append(conditionGrid);
  panel.append(conditionBlock);
  return panel;
}

function sprintMeasurementGroups(items) {
  const groups = new Map();
  items.forEach(item => {
    const distance = Number(item.distanceM);
    if (!Number.isFinite(distance) || distance <= 0) return;
    if (!groups.has(distance)) groups.set(distance, []);
    groups.get(distance).push(item);
  });
  return [...groups.entries()].sort((a, b) => a[0] - b[0]);
}

function sprintBaselineMetricCard(distance, items) {
  const baseline = bestSprintBaseline(distance, items) || items.at(-1) || {};
  const card = element("article", "metric-card metric-card--baseline");
  const top = element("div", "metric-card__top");
  top.append(
    element("span", "metric-card__label", `${distance}m 基準MAX`),
    element("span", "metric-card__date", sprintMeasurementDateLabel(baseline))
  );
  const value = element("div", "metric-card__value");
  value.append(
    element("strong", "", Number.isFinite(Number(baseline.timeSec || baseline.measurementValue)) ? `${Number(baseline.timeSec || baseline.measurementValue).toFixed(2)}` : "—"),
    element("span", "", baseline.unit || "s")
  );
  card.append(top, value);

  const source = element("div", "metric-card__source");
  source.append(
    element("span", "", measurementQualityLabel(baseline)),
    element("span", "", measurementMethodLabel(baseline.measurementMethod))
  );
  card.append(source);
  if (baseline.measurementConditions) card.append(element("p", "metric-card__conditions", baseline.measurementConditions));
  if (baseline.notes) card.append(element("p", "metric-card__note", baseline.notes));
  return card;
}

function sprintMeasurementDateLabel(item) {
  const text = `${item?.measurementConditions || ""} ${item?.notes || ""}`;
  if (/実計測日不明/.test(text)) return `実計測日 不明 / 登録 ${formatShortDate(item?.date)}`;
  return `計測 ${formatShortDate(item?.date)}`;
}

function measurementMethodLabel(method) {
  const labels = {
    MANUAL: "手動計時",
    ELECTRONIC: "電子計時",
    VIDEO: "動画計時",
    UNREPORTED: "計時方式未報告"
  };
  return labels[String(method || "").toUpperCase()] || "計時方式未登録";
}

function measurementQualityLabel(item) {
  if (String(item?.dataQuality || "").toUpperCase() === "LIMITED") return "参考値・条件限定";
  if (String(item?.evaluation || "").toUpperCase() === "REFERENCE_ONLY") return "参考値";
  return "実測記録";
}

function groupMeasurements(items) {
  const groups = new Map();
  items.forEach(item => {
    const type = item.measurementType || item.exerciseName || "MEASUREMENT";
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(item);
  });
  return [...groups.entries()]
    .map(([type, values]) => [type, values.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))])
    .sort((a, b) => String(b[1].at(-1)?.date || "").localeCompare(String(a[1].at(-1)?.date || "")));
}

function measurementMetricCard(type, items) {
  const latest = items.at(-1) || {};
  const card = element("article", "metric-card");
  const top = element("div", "metric-card__top");
  top.append(
    element("span", "metric-card__label", measurementLabel(type)),
    element("span", "metric-card__date", formatJapaneseDate(dateOnly(latest.date)))
  );
  const value = element("div", "metric-card__value");
  value.append(
    element("strong", "", latest.measurementValue ?? "—"),
    element("span", "", latest.unit || "")
  );
  card.append(top, value);

  const numeric = items
    .map(item => Number(item.measurementValue))
    .filter(number => Number.isFinite(number));
  if (numeric.length >= 2) card.append(measurementSparkline(numeric));
  else card.append(element("p", "metric-card__note", "推移グラフは同じ項目が2点以上になると表示されます。"));
  return card;
}

function measurementSparkline(values) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 240 56");
  svg.setAttribute("class", "metric-sparkline");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "計測値の推移");
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const points = values.map((value, index) => {
    const x = values.length === 1 ? 120 : 6 + (index / (values.length - 1)) * 228;
    const y = 48 - ((value - min) / range) * 40;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", points);
  line.setAttribute("class", "metric-sparkline__line");
  svg.append(line);
  return svg;
}

function measurementLabel(type) {
  const labels = {
    RESTING_HR: "安静時心拍数",
    HRV: "HRV",
    SLEEP_DURATION: "睡眠時間",
    SLEEP_SCORE: "睡眠スコア",
    ACTIVE_KCAL: "消費カロリー",
    SPO2: "血中酸素",
    BODY_TEMPERATURE: "体表温度",
    TJ_JUMP_DISTANCE: "三段跳 跳躍距離",
    TJ_RUNUP_STEP: "助走歩数",
    CALF_CIRC: "ふくらはぎ周径",
    FOREARM_CIRC: "前腕周径"
  };
  return labels[type] || String(type || "計測").replaceAll("_", " ");
}

function intensityCard(score) {
  const box = element("div", "intensity-card");
  box.dataset.intensityBand = intensityBand(score);
  box.append(
    element("span", "intensity-card__label", "練習強度"),
    element("strong", "", score === null ? "— / 10" : `${score} / 10`)
  );
  const track = element("span", "intensity-track");
  const fill = element("span", "intensity-track__fill");
  fill.style.width = `${score === null ? 0 : score * 10}%`;
  track.append(fill);
  box.append(track);
  return box;
}

function intensityMini(score) {
  const mini = element("span", "intensity-mini", score === null ? "—/10" : `${score}/10`);
  if (score !== null) mini.dataset.intensityBand = intensityBand(score);
  return mini;
}

function sessionIntensity(session) {
  if (!session) return null;
  const raw = String(session.intensity || session.role || "").toUpperCase().replace(/[・〜~_\s]/g, "-");
  if (!raw) return null;
  if (raw.includes("REST") || raw.includes("RECOVERY")) return 1;
  if (raw.includes("MAX") || raw.includes("PERFORMANCE") || raw.includes("COMPETITION")) return 10;
  if (raw.includes("HIGH") && raw.includes("MEDIUM")) return 8;
  if (raw.includes("HIGH")) return 9;
  if (raw.includes("LOW") && raw.includes("MEDIUM")) return 5;
  if (raw.includes("SHARP")) return 6;
  if (raw.includes("MEDIUM")) return 6;
  if (raw.includes("LOW")) return 3;
  return 5;
}

function intensityText(score) {
  return score === null ? "— / 10" : `${score} / 10`;
}

function doseText(item) {
  return [
    item.durationSec && `${item.durationSec}秒`,
    item.distanceM && `${item.distanceM}m`,
    item.reps && `${item.reps}回`,
    item.sets && `${item.sets}セット`,
    item.weightKg && `${item.weightKg}kg`
  ].filter(Boolean).join(" × ") || "—";
}

function menuItem(index, title, subtitle, dose) {
  const row = element("article", "menu-item");
  row.append(element("span", "menu-item__index", pad(index)));
  const copy = element("div", "menu-item__copy");
  copy.append(element("strong", "", title));
  if (subtitle) copy.append(element("span", "", subtitle));
  row.append(copy, element("span", "menu-item__dose", dose || "—"));
  return row;
}

function metaItem(label, value) {
  const item = element("div", "meta-item");
  item.append(element("span", "", label), element("strong", "", value || "—"));
  return item;
}

function daySessions(date) {
  return state.sessions.filter(session => dateOnly(session.sessionDate) === date && isVisibleSession(session));
}

function isCompetitionSession(session) {
  if (!session || ["ARCHIVED", "CANCELLED"].includes(String(session.planStatus || "").toUpperCase())) return false;
  const role = String(session.role || "").toUpperCase();
  if (/PRE[\s_-]*COMPETITION|SIMULATION|TAPER|COMPETITION[\s_-]+TRANSFER/.test(role)) return false;
  return session.mainAdaptation === "COMPETITION_EXPRESSION"
    || /(?:^|[\s/|])COMPETITION(?:$|[\s/|])/.test(role);
}

function nextCompetition() {
  const fromEvents = state.events.filter(e => e.eventType === "COMPETITION" && dateOnly(e.startDate) >= state.today && !["ARCHIVED", "CANCELLED", "COMPLETED"].includes(String(e.status || "").toUpperCase()));
  const fromSessions = state.competitionSessions.filter(s => isCompetitionSession(s) && dateOnly(s.sessionDate) >= state.today).map(s => ({ startDate: dateOnly(s.sessionDate), startTime: s.startTime || "", eventName: s.title || "三段跳競技" }));
  return [...fromEvents, ...fromSessions].sort((a, b) => dateOnly(a.startDate).localeCompare(dateOnly(b.startDate)))[0] || null;
}

function sectionHeader(title, note) {
  const head = element("div", "section-head");
  const copy = element("div");
  copy.append(element("h2", "", title));
  if (note) copy.append(element("span", "section-note", note));
  head.append(copy);
  return head;
}

function recordCard(title, badge, body) {
  const card = element("article", "record-card");
  const top = element("div", "record-card__top");
  top.append(element("h3", "", String(title || "—")), pill(String(badge || ""), true));
  card.append(top);
  if (body) card.append(element("p", "", String(body)));
  return card;
}

function pill(text, muted = false) {
  return element("span", `pill${muted ? " pill--muted" : ""}`, text);
}

function empty(message) {
  return element("div", "empty", message);
}

function element(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = hideExerciseMasterIds(text);
  return node;
}

async function verifyWebSession() {
  try {
    const result = await authRequest("/auth/verify", {});
    return result.success === true;
  } catch {
    return false;
  }
}

function showLogin(message = "") {
  document.querySelector(".exercise-dialog[open]")?.close();
  painted = null;
  ++selectionId;
  selecting = false;
  dashboard.replaceChildren();
  dashboard.setAttribute("aria-busy", "false");
  document.body.dataset.authState = "login";
  setConnection("idle", "本人認証が必要");
  const panel = element("section", "panel panel--wide login-panel");
  const form = element("form", "login-form");
  form.dataset.state = "idle";
  const kicker = element("span", "login-kicker", "APOS / SECURE ACCESS");
  const title = element("h2", "", "本人認証");
  const copy = element("p", "login-copy", "認証情報を確認すると、自動的にパフォーマンス環境を開きます。Face ID・自動入力にも対応しています。");
  const label = element("label", "login-label", "パスフレーズ");
  label.htmlFor = "web-password";
  const input = element("input", "login-input");
  input.id = "web-password";
  input.name = "password";
  input.type = "password";
  input.autocomplete = "current-password";
  input.required = true;
  const button = element("button", "login-button", "認証する");
  button.type = "submit";
  const progress = element("div", "login-progress");
  progress.setAttribute("aria-hidden", "true");
  progress.append(element("span", "login-progress__line"));
  const status = element("p", "login-status", message);
  status.setAttribute("aria-live", "polite");

  const launch = element("div", "login-launch", "APOS");
  launch.setAttribute("aria-hidden", "true");

  let autoTimer = null;
  let authInFlight = false;
  let queuedAuto = false;
  let lastAttemptedPassword = "";
  let observedValue = "";
  let watchTimer = null;

  const scheduleAutoLogin = () => {
    clearTimeout(autoTimer);
    const value = input.value;
    if (!value) {
      lastAttemptedPassword = "";
      status.textContent = "";
      return;
    }
    status.textContent = "";
    autoTimer = setTimeout(() => authenticate({ automatic: true }), 100);
  };

  const authenticate = async ({ automatic = false } = {}) => {
    const password = input.value;
    if (!password) return;
    if (authInFlight) {
      if (automatic) queuedAuto = true;
      return;
    }
    if (automatic && password === lastAttemptedPassword) return;

    const submittedPassword = password;
    lastAttemptedPassword = password;
    authInFlight = true;
    queuedAuto = false;
    form.dataset.state = "authenticating";
    button.disabled = true;
    button.textContent = automatic ? "認証しています" : "認証しています";
    status.classList.remove("login-status--success");
    status.textContent = automatic ? "認証情報を確認しています" : "";

    try {
      const result = await authRequest("/auth/login", { password: submittedPassword });
      if (input.value !== submittedPassword) return;
      if (!result.success || !result.token) throw new Error(result.error || "認証に失敗しました。");
      clearInterval(watchTimer);
      state.webSessionToken = result.token;
      sessionStorage.setItem("aposWebSession", result.token);
      input.value = "";
      input.readOnly = true;
      form.dataset.state = "success";
      panel.dataset.transition = "launch";
      launch.append(element("span", "", "認証完了　/　練習計画を取得中"));
      status.classList.add("login-status--success");
      status.textContent = "認証完了。パフォーマンス環境を起動しています";
      button.textContent = "認証完了";
      setConnection("idle", "環境を起動中");
      try {
        await loadDashboardData({ fromLogin: true });
      } catch (loadError) {
        showFatalError(loadError);
      }
    } catch (error) {
      if (input.value !== submittedPassword) return;
      if (error?.code === "WEB_AUTH_REQUIRED") {
        showLogin("セッションを確認できませんでした。もう一度認証してください。");
        return;
      }
      form.dataset.state = "error";
      status.classList.remove("login-status--success");
      if (!automatic) {
        status.textContent = error.message || "認証に失敗しました。";
        input.select();
      }
    } finally {
      authInFlight = false;
      if (document.body.contains(button) && form.dataset.state !== "success") {
        input.readOnly = false;
        button.disabled = false;
        button.textContent = "認証する";
        if (form.dataset.state !== "success") form.dataset.state = "idle";
      }
      if (queuedAuto && input.value && input.value !== lastAttemptedPassword) scheduleAutoLogin();
    }
  };

  const detectPasswordValue = () => {
    const current = input.value;
    if (current === observedValue) return;
    observedValue = current;
    scheduleAutoLogin();
  };

  input.addEventListener("input", detectPasswordValue);
  input.addEventListener("change", detectPasswordValue);
  form.append(kicker, title, copy, label, input, button, progress, status);
  form.addEventListener("submit", event => {
    event.preventDefault();
    clearTimeout(autoTimer);
    authenticate({ automatic: false }).catch(showFatalError);
  });
  panel.append(form, launch);
  dashboard.append(panel);
  observedValue = input.value;
  watchTimer = setInterval(() => {
    if (!document.body.contains(input)) {
      clearInterval(watchTimer);
      return;
    }
    detectPasswordValue();
  }, 50);
  input.focus();
}

function installTapFeedback() {
  let drag, suppress, pressed;
  const header = document.querySelector(".topbar");
  if (header && window.ResizeObserver) {
    const sync = () => document.documentElement.style.setProperty("--bar", header.offsetHeight + "px");
    new ResizeObserver(sync).observe(header);
  }
  const release = () => {
    pressed?.classList.remove("is-pressed");
    pressed = null;
  };
  const reset = () => {
    if (drag?.view) drag.view.style.removeProperty("--pull");
    drag = null;
    release();
  };
  document.addEventListener("pointerdown", e => {
    reset();
    suppress = null;
    if (!e.isPrimary || e.button !== 0) return;
    pressed = e.target.closest("button:enabled");
    pressed?.classList.add("is-pressed");
    const view = e.target.closest(".view-content");
    if (!view || e.pointerType !== "touch" || e.clientX < 28 || e.clientX > window.innerWidth - 28 ||
        e.target.closest(".period-nav,.step-bar,.day-menu-row__detail,input,textarea,select,a,[contenteditable]") ||
        !painted || selecting || window.getSelection()?.toString()) return;
    drag = { x:e.clientX, y:e.clientY, id:e.pointerId, time:e.timeStamp, view, revision:selectionId };
  }, { passive:true });
  document.addEventListener("pointermove", e => {
    if (!drag || drag.id !== e.pointerId) return;
    const x = e.clientX - drag.x, y = Math.abs(e.clientY - drag.y);
    if (y > 11 && y > Math.abs(x) * .65) return reset();
    if (Math.abs(x) < 12 || Math.abs(x) < y * 1.7) return;
    release();
    drag.horizontal = true;
    if (!prefersReducedMotion()) drag.view.style.setProperty("--pull", Math.max(-28, Math.min(28, x / 5)) + "px");
  }, { passive:true });
  document.addEventListener("pointerup", e => {
    const from = drag;
    reset();
    if (!from || from.id !== e.pointerId || !from.horizontal) return;
    suppress = e.timeStamp + 400;
    const x = e.clientX - from.x;
    if (Math.abs(x) < 58 || Math.abs(x) < Math.abs(e.clientY - from.y) * 1.8 ||
        e.timeStamp - from.time > 850 || !from.view.isConnected || from.revision !== selectionId ||
        window.getSelection()?.toString()) return;
    runUiAction(null, "期間データを読み込み中", () => navigatePeriod(painted.mode, x < 0 ? 1 : -1)).catch(showFatalError);
  }, { passive:true });
  document.addEventListener("pointercancel", reset);
  document.addEventListener("click", e => {
    if (suppress && e.detail && e.timeStamp <= suppress && e.target.closest(".view-content")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      suppress = null;
    }
  }, true);
  window.addEventListener("blur", reset);
}

let busySerial = 0;
async function runUiAction(trigger, label, task) {
  if (trigger?.disabled) return;
  const request = ++busySerial;
  const status = document.querySelector("#action-status");
  const timer = setTimeout(() => {
    if (request !== busySerial || !state.webSessionToken) return;
    document.body.dataset.actionBusy = "true";
    if (status) status.textContent = label;
  }, 110);
  if (trigger) {
    trigger.dataset.pending = String(request);
    trigger.setAttribute("aria-busy", "true");
  }
  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (trigger?.dataset.pending === String(request)) {
      delete trigger.dataset.pending;
      trigger.removeAttribute("aria-busy");
    }
    if (request === busySerial) {
      delete document.body.dataset.actionBusy;
      if (status) status.textContent = "";
    }
  }
}

async function authRequest(path, payload) {
  const base = String(config.gatewayUrl).replace(/\/$/, "");
  const headers = { "content-type": "application/json", "x-apos-actor": "site-read-view" };
  if (state.webSessionToken) headers.authorization = `WebSession ${state.webSessionToken}`;
  const controller = new AbortController();
  const authTimeoutMs = Math.min(Number(config.requestTimeoutMs) || 25000, 8000);
  const timeout = setTimeout(() => controller.abort(), authTimeoutMs);
  try {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || `認証通信に失敗しました (${response.status})。`);
    return result;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("認証サーバーへの接続がタイムアウトしました。");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function assertConfigured() {
  const url = String(config.gatewayUrl || "").trim();
  if (!/^https:\/\//.test(url) || url.includes("YOUR_WORKER_DOMAIN")) {
    throw new Error("site/config.js の gatewayUrl に公開済みCloudflare Worker URLを設定してください。");
  }
}

async function loadLayout() {
  const response = await fetch("./ui-layout.json", { cache: "no-store", credentials: "same-origin" });
  if (!response.ok) throw new Error("サイト表示構成を読み込めませんでした。");
  return response.json();
}

async function api(action, payload = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  try {
    const base = String(config.gatewayUrl).replace(/\/$/, "");
    const response = await fetch(`${base}/api/${encodeURIComponent(action)}`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-apos-actor": "site-read-view",
        "authorization": `WebSession ${state.webSessionToken}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const result = await response.json().catch(() => null);
    if (response.status === 401) {
      state.webSessionToken = "";
      sessionStorage.removeItem("aposWebSession");
      throw Object.assign(new Error("認証が必要です。"), { code: "WEB_AUTH_REQUIRED" });
    }
    if (!response.ok || !result || result.success === false) {
      throw new Error(result?.error || `API ${action} が失敗しました (${response.status})。`);
    }
    return result;
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`API ${action} がタイムアウトしました。`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function records(entity, filters, sortBy, sortDirection, limit) {
  return api("getRecords", { entity, filters, sortBy, sortDirection, offset: 0, limit });
}

async function refreshVisibleData() {
  if (!state.webSessionToken) {
    showLogin();
    return;
  }
  refreshButton.disabled = true;
  setConnection("idle", "更新中");
  const previousToday = state.today;
  state.today = todayInTimezone();
  const date = !state.selectedDate || state.selectedDate === previousToday ? state.today : state.selectedDate;
  try {
    if (!await showPeriod(state.viewMode, date, { force: true, motion: false })) return;

    state.competitionLoaded = false;
    state.secondaryLoaded = false;
    state.measurementTrendsLoaded = false;
    await loadBackgroundData({ force: true });
    if (state.secondaryView === "measurements") await switchSecondaryView("measurements");
    state.fetchedAt = new Date();
    setConnection("ready", "最新データ");
  } catch (error) {
    if (error?.code === "WEB_AUTH_REQUIRED") {
      showLogin("セッションの有効期限が切れました。もう一度認証してください。");
      return;
    }
    setConnection("error", "更新エラー");
    throw error;
  } finally {
    refreshButton.disabled = false;
  }
}

function showLoading() {
  document.body.dataset.authState = state.webSessionToken ? "loading" : "login";
  dashboard.replaceChildren();
  const template = document.querySelector("#loading-template");
  for (let i = 0; i < 3; i++) dashboard.append(template.content.cloneNode(true));
}

function showFatalError(error) {
  if (error?.code === "WEB_AUTH_REQUIRED") {
    showLogin("セッションの有効期限が切れました。もう一度認証してください。");
    return;
  }
  displayFailed = true;
  document.querySelector(".exercise-dialog[open]")?.close();
  document.body.dataset.authState = "error";
  console.error(error);
  dashboard.replaceChildren();
  const panel = element("section", "panel panel--wide");
  panel.append(element("h2", "", "表示できませんでした"), element("p", "error", error?.message || "不明なエラーが発生しました。"));
  const retry = element("button", "period-nav__today", "再読み込み");
  retry.type = "button";
  retry.addEventListener("click", () => window.location.reload());
  panel.append(retry);
  dashboard.append(panel);
  dashboard.setAttribute("aria-busy", "false");
  setConnection("error", "接続エラー");
}

function setConnection(stateName, label) {
  if (stateName === "ready" && !state.webSessionToken) return;
  connectionDot.dataset.state = stateName;
  connectionLabel.textContent = label;
}

function applyTheme(theme) {
  const variables = { accent: "--accent", accentSecondary: "--accent-2", surface: "--surface", background: "--background", text: "--text", muted: "--muted" };
  Object.entries(variables).forEach(([key, variable]) => {
    const value = String(theme[key] || "");
    if (/^#[0-9a-f]{6}$/i.test(value)) document.documentElement.style.setProperty(variable, value);
  });
}

function todayInTimezone() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function dateOnly(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})(?=$|[T\s])/);
  if (!match) return "";
  if (!/[Zz]|[+-]\d{2}:?\d{2}$/.test(raw.slice(10))) return match[1];
  const instant = new Date(raw);
  if (!Number.isFinite(instant.getTime())) return match[1];
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const fields = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function startOfWeek(date) {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

function addDays(date, amount) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

function addMonths(date, amount) {
  const [year, month, day] = date.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + amount, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

function monthRange(date) {
  const [year, month] = date.split("-").map(Number);
  return {
    start: `${year}-${pad(month)}-01`,
    end: `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`
  };
}

function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

function weekdayName(date) {
  return new Intl.DateTimeFormat(config.locale, { weekday: "short", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
}

function formatJapaneseDate(date) {
  if (!date) return "—";
  return new Intl.DateTimeFormat(config.locale, { month: "numeric", day: "numeric", weekday: "short", timeZone: "UTC" }).format(new Date(`${dateOnly(date)}T00:00:00Z`));
}

function formatShortDate(date) {
  const value = dateOnly(date);
  if (!value) return "—";
  const [, month, day] = value.split("-");
  return `${Number(month)}/${Number(day)}`;
}

function shortLabel(value) {
  const text = String(value || "");
  return text.length > 7 ? `${text.slice(0, 7)}…` : text;
}

function pad(value) {
  return String(value).padStart(2, "0");
}
