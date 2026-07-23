"use strict";

const MAX_RENDERED_LINES = 5000;
const MAX_ANALYSIS_LINES = 200;
const MAX_ANALYSIS_HISTORY = 100;
const ANALYSIS_HISTORY_KEY = "docker-log-viewer.analysis-history.v1";
const ANALYSIS_WORKSPACE_KEY = "docker-log-viewer.analysis-workspace.v2";
const LEGACY_ANALYSIS_WORKSPACE_KEY =
  "docker-log-viewer.analysis-workspace.v1";
const SETTINGS_DRAFT_KEY = "docker-log-viewer.settings-draft.v1";
const SETTINGS_OPEN_KEY = "docker-log-viewer.settings-open.v1";
const URGENT_ANALYSIS_DELAY_MS = 2_500;
const AUTO_ANALYSIS_COOLDOWN_MS = 60_000;
const ANALYSIS_LOG_SUPPRESSION_MS = 2_000;
const SYSTEM_REFRESH_INTERVAL_MS = 5_000;
const CONTAINER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[\]()#;?]*(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

const LEVEL_LABELS = {
  system: "SYSTEM",
  error: "ERROR",
  warn: "WARN",
  info: "INFO",
  debug: "DEBUG",
};

const elements = {
  actionFeedback: document.querySelector("#actionFeedback"),
  activeContainer: document.querySelector("#activeContainer"),
  aiMessage: document.querySelector("#aiMessage"),
  aiStatus: document.querySelector("#aiStatus"),
  analysisDrawer: document.querySelector("#analysisDrawer"),
  analysisDrawerClose: document.querySelector("#analysisDrawerClose"),
  analysisDrawerContent: document.querySelector("#analysisDrawerContent"),
  analysisDrawerHistory: document.querySelector("#analysisDrawerHistory"),
  analysisDrawerMeta: document.querySelector("#analysisDrawerMeta"),
  analysisDrawerTitle: document.querySelector("#analysisDrawerTitle"),
  analysisLayoutActions: document.querySelector("#analysisLayoutActions"),
  analysisProgressMessage: document.querySelector("#analysisProgressMessage"),
  analysisProgressPopup: document.querySelector("#analysisProgressPopup"),
  analysisProgressTitle: document.querySelector("#analysisProgressTitle"),
  analysisPrompt: document.querySelector("#analysisPrompt"),
  analysisScopeContainer: document.querySelector("#analysisScopeContainer"),
  analyzeButton: document.querySelector("#analyzeButton"),
  addAreaMenu: document.querySelector("#addAreaMenu"),
  addAnalysisWidget: document.querySelector("#addAnalysisWidget"),
  addConnectionButton: document.querySelector("#addConnectionButton"),
  addProfileButton: document.querySelector("#addProfileButton"),
  autoScroll: document.querySelector("#autoScroll"),
  autoAnalyze: document.querySelector("#autoAnalyze"),
  autoViewLatestAnalysis: document.querySelector("#autoViewLatestAnalysis"),
  clearButton: document.querySelector("#clearButton"),
  clearAreaHistoryButton: document.querySelector("#clearAreaHistoryButton"),
  connectButton: document.querySelector("#connectButton"),
  connectionBadge: document.querySelector("#connectionBadge"),
  containerInput: document.querySelector("#containerInput"),
  containerSelect: document.querySelector("#containerSelect"),
  copyButton: document.querySelector("#copyButton"),
  connectionSettings: document.querySelector("#connectionSettings"),
  defaultProfileSelect: document.querySelector("#defaultProfileSelect"),
  downloadButton: document.querySelector("#downloadButton"),
  emptyState: document.querySelector("#emptyState"),
  filterInput: document.querySelector("#filterInput"),
  formMessage: document.querySelector("#formMessage"),
  layoutEditButton: document.querySelector("#layoutEditButton"),
  levelFilters: document.querySelector("#levelFilters"),
  lineCount: document.querySelector("#lineCount"),
  logOutput: document.querySelector("#logOutput"),
  pauseButton: document.querySelector("#pauseButton"),
  refreshButton: document.querySelector("#refreshButton"),
  resetLayoutButton: document.querySelector("#resetLayoutButton"),
  profileWorkspace: document.querySelector("#profileWorkspace"),
  searchCount: document.querySelector("#searchCount"),
  serverState: document.querySelector("#serverState"),
  systemCpu: document.querySelector("#systemCpu"),
  systemGpu: document.querySelector("#systemGpu"),
  systemMemory: document.querySelector("#systemMemory"),
  systemMonitor: document.querySelector("#systemMonitor"),
  systemStorage: document.querySelector("#systemStorage"),
  systemSwap: document.querySelector("#systemSwap"),
  systemTemperature: document.querySelector("#systemTemperature"),
  profileSettings: document.querySelector("#profileSettings"),
  saveSettingsButton: document.querySelector("#saveSettingsButton"),
  settingsButton: document.querySelector("#settingsButton"),
  settingsCloseButton: document.querySelector("#settingsCloseButton"),
  settingsContent: document.querySelector("#settingsContent"),
  settingsDialog: document.querySelector("#settingsDialog"),
  settingsLock: document.querySelector("#settingsLock"),
  settingsLoginForm: document.querySelector("#settingsLoginForm"),
  settingsLoginMessage: document.querySelector("#settingsLoginMessage"),
  settingsLogoutButton: document.querySelector("#settingsLogoutButton"),
  settingsMessage: document.querySelector("#settingsMessage"),
  settingsPassword: document.querySelector("#settingsPassword"),
  tailSelect: document.querySelector("#tailSelect"),
  unplacedProfileCount: document.querySelector("#unplacedProfileCount"),
  workspaceSummary: document.querySelector("#workspaceSummary"),
  wrapLines: document.querySelector("#wrapLines"),
};

let eventSource = null;
let nextLineNumber = 0;
let visibleCount = 0;
let activeLevel = "all";
let intentionalClose = false;
let isPaused = false;
let pauseAfterId = null;
let pausedCount = 0;
let streamState = "idle";
let streamStateMessage = "";
let activeLogContainer = "";
let filterTimer = null;
let feedbackTimer = null;
let analysisProgressTimer = null;
let urgentAnalysisTimer = null;
let aiAvailable = false;
let lastAutoAnalysisAt = 0;
let pendingAutoSignal = null;
let analysisLogSuppressedUntil = 0;
let settingsDraft = null;
let settingsDialogRevision = 0;
let userLogScrollIntentUntil = 0;
const logEntries = [];
const analysisHistory = [];
const aiProfiles = [];
const analysisAreas = [];
const analysisInFlightAreas = new Set();
const analysisAreaErrors = new Map();
const discoveredModels = new Map();
const savedProfileTargets = new Map();
const testedProfileTargets = new Map();
const automaticSignalDetector =
  globalThis.AutoAnalysisSignals.createAutomaticSignalDetector();
let selectedAnalysisId = null;
let selectedAnalysisAreaId = null;
let workspaceCandidate = null;
let layoutEditMode = false;
let draggingAnalysisAreaId = null;
let armedAnalysisAreaId = null;

function setServerState(state, message) {
  elements.serverState.className = `server-state ${state}`;
  elements.serverState.querySelector("span:last-child").textContent = message;
}

function formatBytes(bytes) {
  const gibibytes = Number(bytes) / 1024 ** 3;
  return `${gibibytes >= 10 ? gibibytes.toFixed(0) : gibibytes.toFixed(1)}G`;
}

function setSystemMetric(element, value, warningAt, criticalAt, suffix = "%") {
  const numericValue = Number(value);
  element.textContent = Number.isFinite(numericValue)
    ? `${Math.round(numericValue)}${suffix}`
    : "--";
  const wrapper = element.closest(".system-metric");
  wrapper.classList.toggle(
    "warning",
    numericValue >= warningAt && numericValue < criticalAt,
  );
  wrapper.classList.toggle("critical", numericValue >= criticalAt);
  return numericValue >= criticalAt
    ? 2
    : numericValue >= warningAt
      ? 1
      : 0;
}

async function loadSystemMetrics() {
  try {
    const response = await fetch("/api/system", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const metrics = await response.json();
    if (!response.ok) {
      throw new Error(metrics.error || "시스템 상태 조회 실패");
    }

    const levels = [
      setSystemMetric(elements.systemMemory, metrics.memory.percent, 85, 95),
      setSystemMetric(elements.systemGpu, metrics.gpu?.utilization, 80, 95),
      setSystemMetric(
        elements.systemTemperature,
        metrics.gpu?.temperature,
        75,
        85,
        "°",
      ),
      setSystemMetric(elements.systemCpu, metrics.cpu.percent, 80, 95),
      setSystemMetric(elements.systemSwap, metrics.swap.percent, 50, 80),
      setSystemMetric(
        elements.systemStorage,
        metrics.storage?.percent,
        80,
        90,
      ),
    ];

    const highestLevel = Math.max(...levels);
    elements.systemMonitor.className =
      `system-monitor${highestLevel === 2 ? " critical" : highestLevel === 1 ? " warning" : ""}`;
    const activity = Math.max(
      metrics.cpu.percent,
      Number(metrics.gpu?.utilization) || 0,
    );
    const speed = Math.max(
      0.22,
      1.35 - Math.min(100, activity) * 0.011,
    );
    elements.systemMonitor.style.setProperty("--run-speed", `${speed}s`);
    elements.systemMonitor.title = [
      `CPU ${metrics.cpu.percent.toFixed(1)}% · ${metrics.cpu.cores} cores · load ${metrics.cpu.load1.toFixed(2)}`,
      `Memory ${formatBytes(metrics.memory.used)} / ${formatBytes(metrics.memory.total)}`,
      `Swap ${formatBytes(metrics.swap.used)} / ${formatBytes(metrics.swap.total)}`,
      metrics.storage
        ? `Disk ${formatBytes(metrics.storage.used)} / ${formatBytes(metrics.storage.total)}`
        : "Disk unavailable",
      metrics.gpu
        ? `${metrics.gpu.name} · ${metrics.gpu.temperature ?? "--"}°C · GPU ${metrics.gpu.utilization ?? "--"}% · ${metrics.gpu.powerWatts ?? "--"}W`
        : "Temperature unavailable",
    ].join("\n");
  } catch (error) {
    elements.systemMonitor.className = "system-monitor error";
    elements.systemMonitor.title = error.message;
  }
}

function setAiStatus(state, message) {
  elements.aiStatus.className = `ai-status ${state}`;
  elements.aiStatus.replaceChildren(document.createElement("span"), message);
}

function renderConnectionBadge() {
  if (isPaused) {
    elements.connectionBadge.className = "connection-badge paused";
    elements.connectionBadge.textContent = pausedCount
      ? `일시정지 · +${pausedCount}`
      : "일시정지";
    elements.connectionBadge.title =
      "Docker 연결은 유지되며 새 로그는 화면에 추가하지 않고 있습니다.";
    return;
  }

  const labels = {
    idle: "대기 중",
    connecting: "연결 중",
    connected: "실시간",
    ended: "종료됨",
    error: "오류",
  };
  elements.connectionBadge.className = `connection-badge ${streamState}`;
  elements.connectionBadge.textContent = labels[streamState] || streamState;
  elements.connectionBadge.title = streamStateMessage;
}

function setConnectionState(state, message) {
  streamState = state;
  streamStateMessage = message || "";
  renderConnectionBadge();
}

function setConnectButton(connected) {
  elements.connectButton.classList.toggle("stop", connected);
  elements.connectButton.innerHTML = connected
    ? '<span class="play-icon" aria-hidden="true"></span> 연결 중지'
    : '<span class="play-icon" aria-hidden="true"></span> 로그 보기';
}

function setPaused(paused, { rerender = true } = {}) {
  if (paused === isPaused) return;

  isPaused = paused;
  if (paused) {
    pauseAfterId = logEntries.at(-1)?.id ?? 0;
    pausedCount = 0;
    elements.pauseButton.classList.add("paused");
    elements.pauseButton.innerHTML = `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m8 5 11 7-11 7Z"></path>
      </svg>
      <span>표시 재개</span>
    `;
  } else {
    pauseAfterId = null;
    pausedCount = 0;
    elements.pauseButton.classList.remove("paused");
    elements.pauseButton.innerHTML = `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M9 5v14M15 5v14"></path>
      </svg>
      <span>표시 일시정지</span>
    `;
    if (rerender) renderLogs();
  }

  renderConnectionBadge();
}

function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, "");
}

function detectLevel(text, stream) {
  if (stream === "system") return "system";
  if (stream === "error") return "error";

  const normalized = text.toLowerCase();

  try {
    const parsed = JSON.parse(text);
    const declared = String(
      parsed.level ?? parsed.severity ?? parsed.log_level ?? "",
    ).toLowerCase();
    if (/fatal|error|err|critical/.test(declared)) return "error";
    if (/warn/.test(declared)) return "warn";
    if (/debug|trace/.test(declared)) return "debug";
    if (/info|notice/.test(declared)) return "info";
  } catch {
    // 일반 텍스트 로그는 아래 키워드로 분류합니다.
  }

  if (/\b(fatal|error|exception|panic|critical|failed)\b/i.test(normalized)) {
    return "error";
  }
  if (/\b(warn|warning|deprecated)\b/i.test(normalized)) return "warn";
  if (/\b(debug|trace|verbose)\b/i.test(normalized)) return "debug";
  if (stream === "stderr") return "error";
  return "info";
}

function queueAutomaticAnalysis(signal) {
  if (!signal || !elements.autoAnalyze.checked || !aiAvailable) return;
  pendingAutoSignal = signal;
  clearTimeout(urgentAnalysisTimer);
  const cooldownRemaining = Math.max(
    0,
    lastAutoAnalysisAt + AUTO_ANALYSIS_COOLDOWN_MS - Date.now(),
  );
  urgentAnalysisTimer = setTimeout(() => {
    const nextSignal = pendingAutoSignal;
    pendingAutoSignal = null;
    if (nextSignal && elements.autoAnalyze.checked && !document.hidden) {
      runAnalysis({
        automatic: true,
        triggerId: nextSignal.id,
        triggerLabel: nextSignal.label,
      });
    }
  }, Math.max(URGENT_ANALYSIS_DELAY_MS, cooldownRemaining));
}

function formatDisplayTime(date) {
  const time = date.toLocaleTimeString("ko-KR", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return `${time}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function currentSearchTerm() {
  return elements.filterInput.value.trim();
}

function entryMatches(entry) {
  const levelMatches =
    activeLevel === "all" ||
    entry.level === activeLevel ||
    (activeLevel === "info" && entry.level === "system");
  if (!levelMatches) return false;

  const search = currentSearchTerm().toLocaleLowerCase();
  return !search || entry.text.toLocaleLowerCase().includes(search);
}

function entryIsDisplayable(entry) {
  return (!isPaused || entry.id <= pauseAfterId) && entryMatches(entry);
}

function appendHighlightedText(target, text, search) {
  if (!search) {
    target.textContent = text;
    return;
  }

  const lowerText = text.toLocaleLowerCase();
  const lowerSearch = search.toLocaleLowerCase();
  let cursor = 0;
  let matchIndex = lowerText.indexOf(lowerSearch);

  while (matchIndex !== -1) {
    target.append(document.createTextNode(text.slice(cursor, matchIndex)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(matchIndex, matchIndex + search.length);
    target.append(mark);
    cursor = matchIndex + search.length;
    matchIndex = lowerText.indexOf(lowerSearch, cursor);
  }

  target.append(document.createTextNode(text.slice(cursor)));
}

function createLogRow(entry) {
  const row = document.createElement("div");
  row.className = `log-line ${entry.stream} level-${entry.level}`;
  row.dataset.entryId = String(entry.id);

  const number = document.createElement("span");
  number.className = "line-number";
  number.textContent = String(entry.id);

  const time = document.createElement("time");
  time.className = "log-time";
  time.dateTime = entry.isoTime;
  time.title = entry.isoTime;
  time.textContent = entry.displayTime;

  const level = document.createElement("span");
  level.className = "log-level";
  level.textContent = LEVEL_LABELS[entry.level];

  const content = document.createElement("span");
  content.className = "log-text";
  appendHighlightedText(content, entry.text, currentSearchTerm());

  row.append(number, time, level, content);
  return row;
}

function createEmptyState(filtered = false) {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.id = "emptyState";

  const prompt = document.createElement("div");
  prompt.className = "prompt-mark";
  prompt.textContent = filtered ? "0" : ">_";

  const title = document.createElement("h3");
  title.textContent = filtered
    ? "조건에 맞는 로그가 없습니다"
    : "로그 스트림을 기다리고 있습니다";

  const description = document.createElement("p");
  description.textContent = filtered
    ? "검색어나 로그 레벨 필터를 변경해보세요."
    : "컨테이너를 선택한 뒤 ‘로그 보기’를 누르세요.";

  empty.append(prompt, title, description);
  elements.emptyState = empty;
  return empty;
}

function updateCounts() {
  elements.lineCount.textContent =
    `표시 ${visibleCount.toLocaleString()} · 전체 ${logEntries.length.toLocaleString()}`;
  elements.searchCount.textContent =
    currentSearchTerm() || activeLevel !== "all"
      ? `${visibleCount.toLocaleString()}건`
      : "";
}

function scrollLogsToBottom() {
  elements.logOutput.scrollTop = elements.logOutput.scrollHeight;
}

function renderLogs() {
  const fragment = document.createDocumentFragment();
  visibleCount = 0;

  for (const entry of logEntries) {
    if (!entryIsDisplayable(entry)) continue;
    fragment.append(createLogRow(entry));
    visibleCount += 1;
  }

  elements.logOutput.replaceChildren(
    visibleCount
      ? fragment
      : createEmptyState(
          Boolean(logEntries.length && (currentSearchTerm() || activeLevel !== "all")),
        ),
  );
  updateCounts();

  if (elements.autoScroll.checked) {
    scrollLogsToBottom();
  }
}

function appendLine(text, stream = "stdout") {
  const cleanText = stripAnsi(text);
  const receivedAt = new Date();
  nextLineNumber += 1;

  const entry = {
    id: nextLineNumber,
    isoTime: receivedAt.toISOString(),
    displayTime: formatDisplayTime(receivedAt),
    text: cleanText,
    stream,
    level: detectLevel(cleanText, stream),
    container: activeLogContainer,
  };
  logEntries.push(entry);

  queueAutomaticAnalysis(
    automaticSignalDetector.detect(entry, {
      suppressed:
        analysisInFlightAreas.size > 0 ||
          Date.now() < analysisLogSuppressedUntil,
    }),
  );

  const removed =
    logEntries.length > MAX_RENDERED_LINES ? logEntries.shift() : null;

  if (isPaused) {
    pausedCount += 1;
    updateCounts();
    renderConnectionBadge();
    return;
  }

  if (removed && entryMatches(removed)) {
    const oldRow = elements.logOutput.querySelector(
      `[data-entry-id="${removed.id}"]`,
    );
    if (oldRow) {
      oldRow.remove();
      visibleCount -= 1;
    }
  }

  if (entryMatches(entry)) {
    if (elements.emptyState?.isConnected) {
      elements.emptyState.remove();
    }
    elements.logOutput.append(createLogRow(entry));
    visibleCount += 1;
  }

  if (!visibleCount && !elements.emptyState?.isConnected) {
    elements.logOutput.append(
      createEmptyState(Boolean(currentSearchTerm() || activeLevel !== "all")),
    );
  }

  updateCounts();
  if (elements.autoScroll.checked) {
    scrollLogsToBottom();
  }
}

function clearLogs() {
  logEntries.length = 0;
  nextLineNumber = 0;
  visibleCount = 0;
  pauseAfterId = isPaused ? 0 : null;
  pausedCount = 0;
  lastAutoAnalysisAt = 0;
  pendingAutoSignal = null;
  automaticSignalDetector.clear();
  clearTimeout(urgentAnalysisTimer);
  renderLogs();
  renderConnectionBadge();
  showFeedback("로그를 비웠습니다.");
}

function disconnect({ showMessage = true } = {}) {
  if (eventSource) {
    intentionalClose = true;
    eventSource.close();
    eventSource = null;
  }

  if (isPaused) setPaused(false);
  elements.pauseButton.disabled = true;
  setConnectButton(false);
  if (showMessage) {
    setConnectionState("ended", "사용자가 연결을 종료했습니다.");
    appendLine("로그 연결을 종료했습니다.", "system");
  }
}

function selectedContainerLabel(container) {
  const option = [...elements.containerSelect.options].find(
    (item) => item.value === container,
  );
  return option?.dataset.name
    ? `${option.dataset.name} · ${container}`
    : container;
}

function connect() {
  if (eventSource) {
    disconnect();
    return;
  }

  const container = elements.containerInput.value.trim();
  if (!CONTAINER_PATTERN.test(container)) {
    elements.formMessage.textContent =
      "올바른 컨테이너 ID 또는 이름을 입력하세요.";
    elements.containerInput.focus();
    return;
  }

  elements.formMessage.textContent = "";
  intentionalClose = false;
  const tail = elements.tailSelect.value;
  const query = new URLSearchParams({ container, tail });

  setConnectionState("connecting", `${container}에 연결하는 중입니다.`);
  setConnectButton(true);
  elements.pauseButton.disabled = false;
  activeLogContainer = container;
  elements.activeContainer.textContent = selectedContainerLabel(container);
  elements.analysisScopeContainer.textContent =
    selectedContainerLabel(container);
  appendLine(`${container} 로그에 연결합니다. (최근 ${tail}줄)`, "system");

  eventSource = new EventSource(`/api/logs?${query}`);

  eventSource.addEventListener("status", (event) => {
    const payload = JSON.parse(event.data);
    setConnectionState(payload.state, payload.message);
    if (payload.state === "connected") {
      setServerState("online", "Docker 연결됨");
    }
    if (payload.state === "ended") {
      appendLine(payload.message, "system");
      disconnect({ showMessage: false });
    }
  });

  eventSource.addEventListener("log", (event) => {
    const payload = JSON.parse(event.data);
    appendLine(payload.text, payload.stream);
  });

  eventSource.addEventListener("error", (event) => {
    if (event.data) {
      const payload = JSON.parse(event.data);
      appendLine(payload.message, "error");
      elements.formMessage.textContent = payload.message;
      setConnectionState("error", payload.message);
    } else if (!intentionalClose) {
      const message = "로그 서버와의 연결이 끊겼습니다.";
      appendLine(message, "error");
      setConnectionState("error", message);
    }

    disconnect({ showMessage: false });
  });
}

function visibleEntries() {
  return logEntries.filter(entryIsDisplayable);
}

function formatEntries(entries) {
  return entries
    .map(
      (entry) =>
        `[${entry.isoTime}] [${LEVEL_LABELS[entry.level]}] ${entry.text}`,
    )
    .join("\n");
}

function showFeedback(message) {
  clearTimeout(feedbackTimer);
  elements.actionFeedback.textContent = message;
  feedbackTimer = setTimeout(() => {
    elements.actionFeedback.textContent = "";
  }, 2200);
}

function showAnalysisProgress(state, title, message, autoHideMs = 0) {
  clearTimeout(analysisProgressTimer);
  elements.analysisProgressPopup.className =
    `analysis-progress-popup ${state}`.trim();
  elements.analysisProgressTitle.textContent = title;
  elements.analysisProgressMessage.textContent = message;
  elements.analysisProgressPopup.hidden = false;
  if (autoHideMs) {
    analysisProgressTimer = setTimeout(() => {
      elements.analysisProgressPopup.hidden = true;
    }, autoHideMs);
  }
}

function hideAnalysisProgress() {
  clearTimeout(analysisProgressTimer);
  elements.analysisProgressPopup.hidden = true;
}

async function copyVisibleLogs() {
  const text = formatEntries(visibleEntries());
  if (!text) {
    showFeedback("복사할 로그가 없습니다.");
    return;
  }

  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }
  showFeedback(`${visibleCount.toLocaleString()}줄을 복사했습니다.`);
}

function downloadLogs() {
  if (!logEntries.length) {
    showFeedback("저장할 로그가 없습니다.");
    return;
  }

  const container =
    elements.containerInput.value.trim().replace(/[^a-zA-Z0-9_.-]/g, "_") ||
    "container";
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const blob = new Blob([`${formatEntries(logEntries)}\n`], {
    type: "text/plain;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${container}-${timestamp}.log`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showFeedback(`${logEntries.length.toLocaleString()}줄을 저장했습니다.`);
}

function createAnalysisSection(title, items) {
  const section = document.createElement("section");
  section.className = "analysis-section";
  const heading = document.createElement("h4");
  heading.textContent = title;
  section.append(heading);

  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "empty-list";
    empty.textContent = "확인된 내용 없음";
    section.append(empty);
    return section;
  }

  const list = document.createElement("ul");
  for (const item of items) {
    const row = document.createElement("li");
    row.textContent = item;
    list.append(row);
  }
  section.append(list);
  return section;
}

function persistAnalysisHistory() {
  try {
    sessionStorage.setItem(
      ANALYSIS_HISTORY_KEY,
      JSON.stringify(analysisHistory),
    );
  } catch {
    elements.aiMessage.textContent =
      "브라우저 세션에 분석 기록을 저장하지 못했습니다.";
  }
}

function persistAnalysisWorkspace() {
  try {
    localStorage.setItem(
      ANALYSIS_WORKSPACE_KEY,
      JSON.stringify(
        globalThis.AnalysisWorkspace.serializeWorkspace(analysisAreas),
      ),
    );
    localStorage.removeItem(LEGACY_ANALYSIS_WORKSPACE_KEY);
  } catch {
    elements.aiMessage.textContent =
      "분석 영역 배치를 브라우저에 저장하지 못했습니다.";
  }
}

function loadAnalysisWorkspace() {
  try {
    const stored = localStorage.getItem(ANALYSIS_WORKSPACE_KEY);
    const legacy = localStorage.getItem(LEGACY_ANALYSIS_WORKSPACE_KEY);
    workspaceCandidate = stored
      ? JSON.parse(stored)
      : legacy
        ? JSON.parse(legacy)
        : null;
  } catch {
    workspaceCandidate = null;
  }
}

function reconcileAnalysisWorkspace() {
  const source = workspaceCandidate || { version: 2, areas: analysisAreas };
  const next = globalThis.AnalysisWorkspace.reconcileAreas(
    source,
    aiProfiles,
    createClientId,
  );
  analysisAreas.splice(0, analysisAreas.length, ...next);
  workspaceCandidate = null;
  persistAnalysisWorkspace();
}

function profileForArea(area) {
  return aiProfiles.find((profile) => profile.id === area?.profileId) || null;
}

function unplacedProfiles() {
  const placed = new Set(analysisAreas.map((area) => area.profileId));
  return aiProfiles.filter((profile) => !placed.has(profile.id));
}

function recordMatchesArea(record, area) {
  const profile = profileForArea(area);
  if (!profile) return false;
  const sameProfile =
    record.payload?.meta?.profileId === profile.id ||
    (!record.payload?.meta?.profileId &&
      record.payload?.meta?.profile === profile.name);
  return sameProfile && (!record.areaId || record.areaId === area.id);
}

function recordsForArea(area) {
  return analysisHistory.filter((record) => recordMatchesArea(record, area));
}

function latestRecordForArea(area) {
  return recordsForArea(area)[0] || null;
}

function addAnalysisArea(profileId) {
  if (!unplacedProfiles().some((profile) => profile.id === profileId)) return;
  analysisAreas.push({
    id: createClientId("analysis-area"),
    profileId,
    size: "medium",
    autoAnalyze: true,
  });
  persistAnalysisWorkspace();
  elements.addAreaMenu.hidden = true;
  renderProfileWorkspace();
}

function renderAddAreaMenu() {
  const available = unplacedProfiles();
  const fragment = document.createDocumentFragment();
  for (const profile of available) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.profileId = profile.id;
    button.setAttribute("role", "menuitem");
    const name = document.createElement("strong");
    name.textContent = profile.name;
    const detail = document.createElement("span");
    detail.textContent = `${profile.connectionName} · ${profile.model}`;
    button.append(name, detail);
    fragment.append(button);
  }
  if (!available.length) {
    const empty = document.createElement("p");
    empty.textContent = "모든 프로필이 배치되어 있습니다.";
    fragment.append(empty);
  }
  elements.addAreaMenu.replaceChildren(fragment);
}

function refreshAnalysisControls() {
  const running = analysisInFlightAreas.size;
  const available = unplacedProfiles();
  elements.analyzeButton.disabled =
    !aiAvailable || !analysisAreas.length || running > 0;
  elements.analyzeButton.classList.toggle("loading", running > 0);
  elements.analyzeButton.innerHTML = running
    ? `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3a9 9 0 1 1-8.5 6"></path>
      </svg>
      ${running}개 프로필 분석 중
    `
    : `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="m12 3 1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3Z"></path>
      </svg>
      전체 프로필 분석
    `;
  elements.layoutEditButton.disabled = !aiAvailable;
  elements.layoutEditButton.classList.toggle("active", layoutEditMode);
  elements.layoutEditButton.textContent = layoutEditMode
    ? "편집 완료"
    : "배치 편집";
  elements.analysisLayoutActions.hidden = !layoutEditMode;
  elements.addAnalysisWidget.disabled = !aiAvailable || !available.length;
  elements.unplacedProfileCount.textContent = available.length
    ? `미배치 ${available.length}`
    : "모든 프로필 배치됨";
  elements.workspaceSummary.textContent = aiProfiles.length
    ? `${analysisAreas.length}개 영역 · ${aiProfiles.length}개 등록 프로필${
        running ? ` · ${running}개 분석 중` : ""
      }`
    : "분석 프로필이 없습니다.";
  elements.analysisScopeContainer.textContent =
    activeLogContainer ||
    elements.containerInput.value.trim() ||
    "연결된 컨테이너 없음";
  renderAddAreaMenu();
}

function setLayoutEditMode(enabled) {
  layoutEditMode = Boolean(enabled);
  elements.addAreaMenu.hidden = true;
  renderProfileWorkspace();
}

function renderProfileWorkspace() {
  if (!aiProfiles.length) {
    const empty = document.createElement("p");
    empty.className = "profile-workspace-empty";
    empty.textContent = "분석 프로필이 없습니다.";
    elements.profileWorkspace.replaceChildren(empty);
    refreshAnalysisControls();
    return;
  }
  if (!analysisAreas.length) {
    const empty = document.createElement("div");
    empty.className = "profile-workspace-empty";
    const title = document.createElement("strong");
    title.textContent = "배치된 분석 영역이 없습니다.";
    const description = document.createElement("span");
    description.textContent =
      "‘영역 추가’를 눌러 원하는 분석 프로필 영역을 만드세요.";
    empty.append(title, description);
    elements.profileWorkspace.replaceChildren(empty);
    refreshAnalysisControls();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const area of analysisAreas) {
    const profile = profileForArea(area);
    if (!profile) continue;
    const record = latestRecordForArea(area);
    const loading = analysisInFlightAreas.has(area.id);
    const error = analysisAreaErrors.get(area.id);
    const card = document.createElement("article");
    card.className =
      `profile-analysis-card size-${area.size}` +
      (area.id === selectedAnalysisAreaId ? " active" : "") +
      (loading ? " loading" : "") +
      (layoutEditMode ? " editing" : "");
    card.draggable = layoutEditMode;
    card.dataset.areaId = area.id;
    card.dataset.profileId = profile.id;
    if (record) card.dataset.analysisId = record.id;

    const header = document.createElement("header");
    header.className = "profile-analysis-card-header";
    const title = document.createElement("div");
    title.className = "profile-card-title";
    const name = document.createElement("strong");
    name.textContent = profile.name;
    const model = document.createElement("span");
    model.textContent = `${profile.connectionName} · ${profile.model}`;
    title.append(name, model);
    const badge = document.createElement("span");
    const severityValue = loading
      ? "running"
      : error
        ? "critical"
        : record?.payload.analysis.severity || "empty";
    badge.className = `profile-card-severity ${severityValue}`;
    badge.textContent = loading
      ? "분석 중"
      : error
        ? "실패"
        : record?.payload.analysis.severity || "대기";
    const auto = document.createElement("label");
    auto.className = "profile-auto-toggle";
    auto.title = "이 프로필을 자동 분석에 포함";
    const autoInput = document.createElement("input");
    autoInput.type = "checkbox";
    autoInput.checked = area.autoAnalyze;
    autoInput.dataset.action = "toggle-auto";
    autoInput.disabled = loading;
    const autoLabel = document.createElement("span");
    autoLabel.textContent = "AUTO";
    auto.append(autoInput, autoLabel);
    const run = document.createElement("button");
    run.type = "button";
    run.className = "profile-card-run";
    run.dataset.action = "run";
    run.disabled = loading;
    run.textContent = loading ? "해석 중…" : "분석";
    header.append(title, badge, auto, run);

    const body = document.createElement("div");
    body.className = "profile-analysis-card-body";
    body.tabIndex = 0;
    body.setAttribute("role", "button");
    body.dataset.action = "open-detail";
    body.setAttribute("aria-label", `${profile.name} 분석 상세 보기`);
    if (record) {
      const summary = document.createElement("p");
      summary.className = "profile-analysis-summary";
      summary.textContent = record.payload.analysis.summary;
      const action = document.createElement("div");
      action.className = "profile-key-action";
      const actionLabel = document.createElement("strong");
      actionLabel.textContent = "핵심 조치";
      const actionText = document.createElement("p");
      actionText.textContent =
        record.payload.analysis.actions?.[0] || "권장 조치가 없습니다.";
      action.append(actionLabel, actionText);
      body.append(summary, action);
    } else {
      const empty = document.createElement("div");
      empty.className = "profile-card-empty";
      const title = document.createElement("strong");
      title.textContent = "분석 대기";
      const description = document.createElement("p");
      description.textContent =
        "이 영역의 분석 버튼을 누르면 최신 로그를 해석합니다.";
      empty.append(title, description);
      body.append(empty);
    }

    if (loading) {
      const progress = document.createElement("div");
      progress.className = "profile-analysis-progress";
      progress.innerHTML =
        "<span></span><p>기존 결과를 유지하며 새 로그를 분석 중입니다.</p>";
      body.prepend(progress);
    }
    if (error) {
      const errorState = document.createElement("div");
      errorState.className = "profile-card-error-banner";
      const message = document.createElement("span");
      message.textContent = error;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.dataset.action = "run";
      retry.textContent = "재시도";
      errorState.append(message, retry);
      body.prepend(errorState);
    }

    const meta = document.createElement("small");
    meta.className = "profile-analysis-card-meta";
    meta.textContent = record
      ? `최근 분석 ${new Date(record.createdAt).toLocaleTimeString(
          "ko-KR",
          { hour: "2-digit", minute: "2-digit" },
        )}`
      : "아직 생성된 분석 기록이 없습니다.";

    if (layoutEditMode) {
      const edit = document.createElement("div");
      edit.className = "profile-card-edit-controls";
      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = "profile-drag-handle";
      handle.title = "드래그하여 영역 순서 변경";
      handle.setAttribute("aria-label", "분석 영역 이동");
      handle.textContent = "⠿";
      const select = document.createElement("select");
      select.className = "profile-widget-select";
      select.dataset.action = "change-profile";
      select.setAttribute("aria-label", "이 영역의 분석 프로필");
      select.disabled = loading;
      const choices = [profile, ...unplacedProfiles()];
      for (const item of choices) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.name;
        select.append(option);
      }
      select.value = profile.id;
      const size = document.createElement("div");
      size.className = "profile-size-control";
      for (const value of ["small", "medium", "wide"]) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.action = "set-size";
        button.dataset.size = value;
        button.classList.toggle("active", area.size === value);
        button.textContent =
          value === "small" ? "작게" : value === "medium" ? "보통" : "넓게";
        size.append(button);
      }
      const previous = document.createElement("button");
      previous.type = "button";
      previous.dataset.action = "move-previous";
      previous.disabled = analysisAreas[0]?.id === area.id;
      previous.textContent = "←";
      previous.title = "앞으로 이동";
      const next = document.createElement("button");
      next.type = "button";
      next.dataset.action = "move-next";
      next.disabled = analysisAreas.at(-1)?.id === area.id;
      next.textContent = "→";
      next.title = "뒤로 이동";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "profile-card-remove";
      remove.dataset.action = "remove";
      remove.disabled = loading || analysisAreas.length <= 1;
      remove.textContent = "영역 삭제";
      edit.append(handle, select, size, previous, next, remove);
      card.append(edit);
    }
    card.append(header, body, meta);
    fragment.append(card);
  }
  elements.profileWorkspace.replaceChildren(fragment);
  refreshAnalysisControls();
}

function loadAnalysisHistory() {
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(ANALYSIS_HISTORY_KEY) || "[]",
    );
    if (Array.isArray(stored)) {
      analysisHistory.push(
        ...stored
          .filter(
            (record) =>
              record &&
              typeof record.id === "string" &&
              record.payload?.analysis &&
              record.payload?.meta,
          )
          .slice(0, MAX_ANALYSIS_HISTORY),
      );
    }
  } catch {
    sessionStorage.removeItem(ANALYSIS_HISTORY_KEY);
  }

  renderProfileWorkspace();
}

function addAnalysisHistory(
  areaId,
  payload,
  instruction,
  container,
  { automatic = false } = {},
) {
  const record = {
    id:
      globalThis.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    instruction,
    container,
    areaId,
    createdAt: payload.meta.generatedAt || new Date().toISOString(),
    payload,
  };

  analysisHistory.unshift(record);
  analysisHistory.splice(MAX_ANALYSIS_HISTORY);
  const drawerTracksArea =
    elements.analysisDrawer.open && selectedAnalysisAreaId === areaId;
  if (
    drawerTracksArea &&
    (!automatic || elements.autoViewLatestAnalysis.checked)
  ) {
    selectedAnalysisId = record.id;
  }
  persistAnalysisHistory();
  renderProfileWorkspace();
  if (drawerTracksArea) renderAnalysisDrawer();
}

function clearSelectedAreaHistory() {
  const area = analysisAreas.find((item) => item.id === selectedAnalysisAreaId);
  if (!area) return;
  for (let index = analysisHistory.length - 1; index >= 0; index -= 1) {
    if (recordMatchesArea(analysisHistory[index], area)) {
      analysisHistory.splice(index, 1);
    }
  }
  selectedAnalysisId = null;
  persistAnalysisHistory();
  renderProfileWorkspace();
  renderAnalysisDrawer();
  showFeedback("현재 프로필의 분석 기록을 삭제했습니다.");
}

function renderAnalysisDrawerResult(record) {
  const { analysis, meta } = record.payload;
  const wrapper = document.createElement("article");
  wrapper.className = "analysis-result";

  const header = document.createElement("header");
  header.className = "analysis-result-header";
  const titleGroup = document.createElement("div");
  const heading = document.createElement("h3");
  heading.textContent = record.instruction || "로그 분석";
  const generatedAt = new Date(meta.generatedAt);
  const metaLine = document.createElement("div");
  metaLine.className = "analysis-meta";
  metaLine.textContent = [
    record.container,
    meta.profile,
    meta.connection,
    meta.model,
    `${meta.analyzedLines}줄`,
    generatedAt.toLocaleString("ko-KR"),
  ]
    .filter(Boolean)
    .join(" · ");
  titleGroup.append(heading, metaLine);

  const severity = document.createElement("span");
  severity.className = `severity-badge ${analysis.severity}`;
  severity.textContent = analysis.severity;
  header.append(titleGroup, severity);

  const summary = document.createElement("p");
  summary.className = "analysis-summary";
  summary.textContent = analysis.summary;

  const sections = document.createElement("div");
  sections.className = "analysis-sections";
  sections.append(
    createAnalysisSection("근거 로그", analysis.evidence || []),
    createAnalysisSection("가능한 원인", analysis.hypotheses || []),
    createAnalysisSection("권장 조치", analysis.actions || []),
  );

  wrapper.append(header, summary, sections);
  elements.analysisDrawerContent.replaceChildren(wrapper);
}

function renderAnalysisDrawer() {
  const area = analysisAreas.find((item) => item.id === selectedAnalysisAreaId);
  const profile = profileForArea(area);
  if (!area || !profile) return;
  const records = recordsForArea(area);
  if (
    !selectedAnalysisId ||
    !records.some((record) => record.id === selectedAnalysisId)
  ) {
    selectedAnalysisId = records[0]?.id || null;
  }
  elements.analysisDrawerTitle.textContent = profile.name;
  elements.analysisDrawerMeta.textContent =
    `${profile.connectionName} · ${profile.model}`;
  const options = document.createDocumentFragment();
  for (const record of records) {
    const option = document.createElement("option");
    option.value = record.id;
    option.textContent = `${new Date(record.createdAt).toLocaleString(
      "ko-KR",
    )} · ${record.payload.analysis.severity} · ${record.payload.analysis.summary}`;
    options.append(option);
  }
  if (!records.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "분석 기록 없음";
    options.append(option);
  }
  elements.analysisDrawerHistory.replaceChildren(options);
  elements.analysisDrawerHistory.value = selectedAnalysisId || "";
  elements.analysisDrawerHistory.disabled = !records.length;
  elements.clearAreaHistoryButton.disabled = !records.length;
  const record = records.find((item) => item.id === selectedAnalysisId);
  if (record) {
    renderAnalysisDrawerResult(record);
    return;
  }
  const empty = document.createElement("div");
  empty.className = "analysis-empty";
  empty.innerHTML =
    '<div class="analysis-orbit" aria-hidden="true"><span></span></div><div><h3>분석 기록이 없습니다</h3><p>프로필 카드에서 분석을 실행하세요.</p></div>';
  elements.analysisDrawerContent.replaceChildren(empty);
}

function openAnalysisDrawer(areaId) {
  const area = analysisAreas.find((item) => item.id === areaId);
  if (!area) return;
  selectedAnalysisAreaId = area.id;
  selectedAnalysisId = latestRecordForArea(area)?.id || null;
  renderAnalysisDrawer();
  if (!elements.analysisDrawer.open) elements.analysisDrawer.showModal();
  renderProfileWorkspace();
}

function closeAnalysisDrawer() {
  selectedAnalysisAreaId = null;
  selectedAnalysisId = null;
  elements.analysisDrawer.close();
  renderProfileWorkspace();
}

async function loadAiStatus() {
  try {
    const response = await fetch("/api/ai/status", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "AI 상태 확인 실패");

    aiProfiles.splice(0, aiProfiles.length, ...(payload.profiles || []));
    aiAvailable = Boolean(payload.enabled && aiProfiles.length);
    if (aiAvailable) {
      reconcileAnalysisWorkspace();
      setAiStatus("ready", `${aiProfiles.length}개 프로필 준비됨`);
      elements.aiMessage.textContent = "";
    } else {
      setAiStatus("error", "LLM 설정 필요");
      elements.aiMessage.textContent =
        "LLM 설정에서 연결과 분석 프로필을 추가하세요.";
      elements.autoAnalyze.checked = false;
    }
    renderProfileWorkspace();
  } catch {
    aiAvailable = false;
    setAiStatus("error", "로컬 모델 연결 오류");
    elements.aiMessage.textContent =
      "AI 분석 API를 확인하지 못했습니다. 서버를 다시 시작해보세요.";
    renderProfileWorkspace();
  }
  elements.autoAnalyze.disabled = !aiAvailable;
  elements.autoViewLatestAnalysis.disabled = !aiAvailable;
  refreshAnalysisControls();
}

function analysisLogSnapshot() {
  return logEntries
    .filter(
      (entry) =>
        entry.level !== "system" &&
        (!activeLogContainer || entry.container === activeLogContainer),
    )
    .slice(-MAX_ANALYSIS_LINES);
}

async function runAreaAnalysis(
  areaId,
  {
    analyzableLogs,
    instruction,
    automatic = false,
    triggerId = "",
    triggerLabel = "",
  },
) {
  if (analysisInFlightAreas.has(areaId)) {
    return { skipped: true };
  }
  const area = analysisAreas.find((item) => item.id === areaId);
  const profile = profileForArea(area);
  if (!profile) throw new Error("분석 프로필을 찾을 수 없습니다.");

  analysisInFlightAreas.add(areaId);
  analysisAreaErrors.delete(areaId);
  analysisLogSuppressedUntil = Number.POSITIVE_INFINITY;
  renderProfileWorkspace();

  try {
    const response = await fetch("/api/analyze", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        profileId: profile.id,
        instruction: automatic ? "" : instruction,
        container: elements.containerInput.value.trim(),
        automatic,
        triggerId,
        logs: analyzableLogs.map((entry) => ({
          id: entry.id,
          time: entry.isoTime,
          level: entry.level,
          text: entry.text,
        })),
      }),
    });
    const payload = await response.json();
    if (!response.ok) {
      if (automatic && response.status === 409) {
        return { skipped: true };
      }
      throw new Error(payload.error || "로그 분석에 실패했습니다.");
    }

    addAnalysisHistory(
      areaId,
      payload,
      automatic
        ? triggerLabel || profile.name
        : instruction || profile.name || "프로필 분석",
      elements.containerInput.value.trim(),
      { automatic },
    );
    return { payload };
  } catch (error) {
    analysisAreaErrors.set(areaId, error.message);
    throw error;
  } finally {
    analysisInFlightAreas.delete(areaId);
    if (!analysisInFlightAreas.size) {
      analysisLogSuppressedUntil =
        Date.now() + ANALYSIS_LOG_SUPPRESSION_MS;
    }
    renderProfileWorkspace();
  }
}

async function runAnalysis({
  areaIds = analysisAreas.map((area) => area.id),
  automatic = false,
  triggerId = "",
  triggerLabel = "",
} = {}) {
  if (!aiAvailable) return;

  const instruction = elements.analysisPrompt.value.trim();
  const settingsRevisionAtStart = elements.settingsDialog.open
    ? settingsDialogRevision
    : null;
  const targets = [
    ...new Set(
      areaIds.filter((id) => {
        const area = analysisAreas.find((item) => item.id === id);
        return (
          area &&
          !analysisInFlightAreas.has(id) &&
          (!automatic || area.autoAnalyze)
        );
      }),
    ),
  ];
  if (!targets.length) {
    if (!automatic) {
      elements.aiMessage.textContent =
        "실행할 분석 영역을 추가하거나 진행 중인 분석을 기다리세요.";
    }
    return;
  }

  const analyzableLogs = analysisLogSnapshot();
  if (!analyzableLogs.length) {
    if (!automatic) {
      elements.aiMessage.textContent =
        "먼저 컨테이너 로그를 연결해 로그를 수집하세요.";
    }
    return;
  }

  elements.aiMessage.textContent = "";
  if (automatic) {
    lastAutoAnalysisAt = Date.now();
    showAnalysisProgress(
      "loading",
      `${targets.length}개 프로필 자동 분석 중`,
      `${triggerLabel || "이상 신호"} · 각 영역의 결과를 독립적으로 갱신합니다.`,
    );
  } else {
    hideAnalysisProgress();
  }

  try {
    const results = await Promise.allSettled(
      targets.map((areaId) =>
        runAreaAnalysis(areaId, {
          analyzableLogs,
          instruction,
          automatic,
          triggerId,
          triggerLabel,
        }),
      ),
    );
    const succeeded = results.filter(
      (result) =>
        result.status === "fulfilled" && !result.value?.skipped,
    ).length;
    const skipped = results.filter(
      (result) =>
        result.status === "fulfilled" && result.value?.skipped,
    ).length;
    const failed = results.filter((result) => result.status === "rejected");

    if (failed.length) {
      const firstMessage = failed[0].reason?.message || "분석에 실패했습니다.";
      elements.aiMessage.textContent =
        `${failed.length}개 영역 분석 실패: ${firstMessage}`;
    }
    if (automatic) {
      const summary = [
        succeeded ? `${succeeded}개 완료` : "",
        failed.length ? `${failed.length}개 실패` : "",
        skipped ? `${skipped}개 중복 건너뜀` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      showAnalysisProgress(
        failed.length && !succeeded ? "error" : "success",
        failed.length && !succeeded
          ? "자동 분석 실패"
          : "자동 분석 완료",
        `${summary}${
          elements.analysisDrawer.open &&
          elements.autoViewLatestAnalysis.checked &&
          succeeded
            ? " · 최신 결과를 표시했습니다."
            : " · 보고 있던 기록은 유지됩니다."
        }`,
        failed.length && !succeeded ? 5000 : 3200,
      );
    }
    if (succeeded) {
      showFeedback(`${succeeded}개 프로필 분석을 갱신했습니다.`);
    }
  } finally {
    if (
      settingsRevisionAtStart !== null &&
      settingsRevisionAtStart === settingsDialogRevision &&
      !elements.settingsDialog.open
    ) {
      elements.settingsDialog.showModal();
    }
  }
}

function createClientId(prefix) {
  return `${prefix}-${
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(16).slice(2)}`
  }`;
}

function settingsDraftForSession() {
  if (!settingsDraft) return null;
  return {
    version: settingsDraft.version,
    connections: settingsDraft.connections.map(
      ({ apiKey, ...connection }) => ({ ...connection }),
    ),
    profiles: settingsDraft.profiles.map((profile) => ({ ...profile })),
    defaultProfileId: settingsDraft.defaultProfileId,
  };
}

function persistSettingsDraft() {
  try {
    const draft = settingsDraftForSession();
    if (draft) {
      sessionStorage.setItem(SETTINGS_DRAFT_KEY, JSON.stringify(draft));
    }
  } catch {
    // 설정 초안 보존 실패는 현재 입력과 저장 동작을 막지 않습니다.
  }
}

function restoreSettingsDraft() {
  try {
    const restored = JSON.parse(
      sessionStorage.getItem(SETTINGS_DRAFT_KEY) || "null",
    );
    return restored &&
      Array.isArray(restored.connections) &&
      Array.isArray(restored.profiles)
      ? restored
      : null;
  } catch {
    sessionStorage.removeItem(SETTINGS_DRAFT_KEY);
    return null;
  }
}

function closeSettingsDialog() {
  settingsDialogRevision += 1;
  sessionStorage.removeItem(SETTINGS_OPEN_KEY);
  elements.settingsDialog.close();
}

function setSettingsMessage(message, error = false) {
  elements.settingsMessage.textContent = message;
  elements.settingsMessage.classList.toggle("error", error);
}

function showSettingsLock(message = "") {
  elements.settingsLock.hidden = false;
  elements.settingsContent.hidden = true;
  elements.settingsLoginMessage.textContent = message;
  elements.settingsPassword.value = "";
}

function createSettingsField(labelText, control) {
  const label = document.createElement("label");
  const title = document.createElement("span");
  title.textContent = labelText;
  label.append(title, control);
  return label;
}

function profileTargetSignature(profile, config = settingsDraft) {
  const connection = config?.connections?.find(
    (item) => item.id === profile.connectionId,
  );
  if (!connection) return "";
  const keyState =
    typeof connection.apiKey === "string" && connection.apiKey
      ? "key-changed"
      : connection.apiKey === null
        ? "no-key"
        : connection.hasApiKey
          ? "stored-key"
          : "no-key";
  return [
    connection.id,
    connection.baseUrl.trim(),
    keyState,
    profile.model.trim(),
  ].join("|");
}

function updateDefaultProfileOptions() {
  const previous = settingsDraft?.defaultProfileId || "";
  elements.defaultProfileSelect.replaceChildren();
  for (const profile of settingsDraft?.profiles || []) {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.name || "이름 없는 프로필";
    elements.defaultProfileSelect.append(option);
  }
  if (settingsDraft?.profiles.length) {
    settingsDraft.defaultProfileId = settingsDraft.profiles.some(
      (profile) => profile.id === previous,
    )
      ? previous
      : settingsDraft.profiles[0].id;
    elements.defaultProfileSelect.value = settingsDraft.defaultProfileId;
  }
}

function renderConnectionSettings() {
  const fragment = document.createDocumentFragment();
  for (const connection of settingsDraft.connections) {
    const card = document.createElement("article");
    card.className = "settings-card";
    card.dataset.connectionId = connection.id;

    const grid = document.createElement("div");
    grid.className = "settings-card-grid";

    const name = document.createElement("input");
    name.value = connection.name;
    name.maxLength = 80;
    name.dataset.field = "name";

    const baseUrl = document.createElement("input");
    baseUrl.value = connection.baseUrl;
    baseUrl.placeholder = "http://127.0.0.1:8000/v1";
    baseUrl.spellcheck = false;
    baseUrl.dataset.field = "baseUrl";

    const apiKey = document.createElement("input");
    apiKey.type = "password";
    apiKey.autocomplete = "new-password";
    apiKey.placeholder = connection.hasApiKey
      ? "저장된 API 키 유지"
      : "API 키 없음 (선택)";
    apiKey.dataset.field = "apiKey";

    grid.append(
      createSettingsField("연결 이름", name),
      createSettingsField("Base URL", baseUrl),
      createSettingsField("API 키", apiKey),
    );

    const actions = document.createElement("div");
    actions.className = "settings-card-actions";
    const status = document.createElement("span");
    status.className = "settings-card-status";
    const knownModels = discoveredModels.get(connection.id);
    status.textContent = knownModels?.length
      ? `${knownModels.length}개 모델 확인됨`
      : connection.hasApiKey
        ? "API 키 저장됨"
        : "API 키 없이 연결";

    const clearKey = document.createElement("button");
    clearKey.type = "button";
    clearKey.className = "tool-button";
    clearKey.textContent = "키 삭제";
    clearKey.disabled = !connection.hasApiKey && connection.apiKey !== null;
    clearKey.addEventListener("click", () => {
      connection.apiKey = null;
      connection.hasApiKey = false;
      for (const profile of settingsDraft.profiles) {
        if (profile.connectionId === connection.id) {
          testedProfileTargets.delete(profile.id);
        }
      }
      persistSettingsDraft();
      renderConnectionSettings();
      refreshProfileValidationStatuses();
    });

    const test = document.createElement("button");
    test.type = "button";
    test.className = "tool-button";
    test.textContent = "연결 테스트";
    test.addEventListener("click", async () => {
      test.disabled = true;
      status.className = "settings-card-status";
      status.textContent = "모델 목록 확인 중…";
      try {
        const body = {
          connectionId: connection.id,
          baseUrl: connection.baseUrl,
        };
        if (typeof connection.apiKey === "string" && connection.apiKey) {
          body.apiKey = connection.apiKey;
        } else if (connection.apiKey === null) {
          body.apiKey = "";
        }
        const response = await fetch("/api/settings/llm/test", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.error || "연결 테스트 실패");
        }
        discoveredModels.set(connection.id, payload.models);
        status.className = "settings-card-status success";
        status.textContent = `${payload.models.length}개 모델: ${payload.models.slice(0, 3).join(", ")}`;
        refreshProfileModelOptions(connection.id);
      } catch (error) {
        status.className = "settings-card-status error";
        status.textContent = error.message;
      } finally {
        test.disabled = false;
      }
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "tool-button danger";
    remove.textContent = "삭제";
    remove.addEventListener("click", () => {
      settingsDraft.connections = settingsDraft.connections.filter(
        (item) => item.id !== connection.id,
      );
      settingsDraft.profiles = settingsDraft.profiles.filter(
        (item) => item.connectionId !== connection.id,
      );
      persistSettingsDraft();
      renderSettingsDraft();
    });

    actions.append(status, clearKey, test, remove);
    card.append(grid, actions);
    fragment.append(card);
  }
  elements.connectionSettings.replaceChildren(fragment);
}

function setProfileValidationStatus(status, profile) {
  const targetSignature = profileTargetSignature(profile);
  const testPassed =
    testedProfileTargets.get(profile.id) === targetSignature;
  const testRequired =
    savedProfileTargets.get(profile.id) !== targetSignature;
  status.className = "settings-card-status";
  status.dataset.role = "profile-status";
  status.textContent = testPassed
    ? "실제 모델 호출 테스트 완료"
    : testRequired
      ? "저장하기 전에 모델 호출 테스트가 필요합니다."
      : discoveredModels.get(profile.connectionId)?.includes(profile.model)
        ? "저장된 모델 · 필요하면 다시 테스트할 수 있습니다."
        : "저장된 모델";
  if (testPassed) status.classList.add("success");
  else if (testRequired) status.classList.add("error");
}

function renderProfileSettings() {
  const fragment = document.createDocumentFragment();
  for (const profile of settingsDraft.profiles) {
    const card = document.createElement("article");
    card.className = "settings-card";
    card.dataset.profileId = profile.id;

    const grid = document.createElement("div");
    grid.className = "settings-card-grid profile-grid";

    const name = document.createElement("input");
    name.value = profile.name;
    name.maxLength = 80;
    name.dataset.field = "name";

    const connectionSelect = document.createElement("select");
    connectionSelect.dataset.field = "connectionId";
    for (const connection of settingsDraft.connections) {
      const option = document.createElement("option");
      option.value = connection.id;
      option.textContent = connection.name || "이름 없는 연결";
      connectionSelect.append(option);
    }
    connectionSelect.value = profile.connectionId;

    const model = document.createElement("input");
    model.value = profile.model;
    model.maxLength = 200;
    model.placeholder = "조회된 모델 선택 또는 모델 ID 직접 입력";
    model.required = true;
    model.dataset.field = "model";
    const modelList = document.createElement("datalist");
    modelList.id = `models-${profile.id}`;
    model.setAttribute("list", modelList.id);
    for (const modelId of discoveredModels.get(profile.connectionId) || []) {
      const option = document.createElement("option");
      option.value = modelId;
      modelList.append(option);
    }

    grid.append(
      createSettingsField("프로필 이름", name),
      createSettingsField("LLM 연결", connectionSelect),
      createSettingsField("모델 선택 또는 직접 입력", model),
    );

    const instruction = document.createElement("textarea");
    instruction.value = profile.instruction;
    instruction.maxLength = 2000;
    instruction.dataset.field = "instruction";
    const instructionField = createSettingsField(
      "기본 분석 지시문",
      instruction,
    );

    const actions = document.createElement("div");
    actions.className = "settings-card-actions";
    const status = document.createElement("span");
    setProfileValidationStatus(status, profile);
    const modelTest = document.createElement("button");
    modelTest.type = "button";
    modelTest.className = "tool-button";
    modelTest.textContent = "모델 호출 테스트";
    modelTest.addEventListener("click", async () => {
      const connection = settingsDraft.connections.find(
        (item) => item.id === profile.connectionId,
      );
      if (!connection || !profile.model.trim()) {
        status.className = "settings-card-status error";
        status.textContent = "연결과 모델 ID를 먼저 입력하세요.";
        return;
      }
      modelTest.disabled = true;
      status.className = "settings-card-status";
      status.textContent = `${profile.model} 호출 확인 중…`;
      try {
        const body = {
          connectionId: connection.id,
          baseUrl: connection.baseUrl,
          model: profile.model,
        };
        if (typeof connection.apiKey === "string" && connection.apiKey) {
          body.apiKey = connection.apiKey;
        } else if (connection.apiKey === null) {
          body.apiKey = "";
        }
        const response = await fetch("/api/settings/llm/test", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.error || "모델 호출 테스트 실패");
        }
        discoveredModels.set(connection.id, payload.models);
        testedProfileTargets.set(
          profile.id,
          profileTargetSignature(profile),
        );
        refreshProfileModelOptions(connection.id);
        status.className = "settings-card-status success";
        status.textContent = `${profile.model} 실제 호출 성공`;
      } catch (error) {
        status.className = "settings-card-status error";
        status.textContent = error.message;
      } finally {
        modelTest.disabled = false;
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "tool-button danger";
    remove.textContent = "삭제";
    remove.addEventListener("click", () => {
      settingsDraft.profiles = settingsDraft.profiles.filter(
        (item) => item.id !== profile.id,
      );
      persistSettingsDraft();
      renderSettingsDraft();
    });
    actions.append(status, modelTest, remove);
    card.append(grid, modelList, instructionField, actions);
    fragment.append(card);
  }
  elements.profileSettings.replaceChildren(fragment);
  updateDefaultProfileOptions();
}

function refreshProfileModelOptions(connectionId) {
  const models = discoveredModels.get(connectionId) || [];
  for (const card of elements.profileSettings.querySelectorAll(
    "[data-profile-id]",
  )) {
    const profile = settingsDraft.profiles.find(
      (item) => item.id === card.dataset.profileId,
    );
    if (!profile || profile.connectionId !== connectionId) continue;
    const modelList = card.querySelector("datalist");
    if (modelList) {
      const options = models.map((modelId) => {
        const option = document.createElement("option");
        option.value = modelId;
        return option;
      });
      modelList.replaceChildren(...options);
    }
    const status = card.querySelector('[data-role="profile-status"]');
    if (status) setProfileValidationStatus(status, profile);
  }
}

function refreshProfileValidationStatuses() {
  for (const card of elements.profileSettings.querySelectorAll(
    "[data-profile-id]",
  )) {
    const profile = settingsDraft.profiles.find(
      (item) => item.id === card.dataset.profileId,
    );
    const status = card.querySelector('[data-role="profile-status"]');
    if (profile && status) setProfileValidationStatus(status, profile);
  }
}

function renderSettingsDraft() {
  renderConnectionSettings();
  renderProfileSettings();
  setSettingsMessage("");
}

function updateDraftField(container, itemKey, id, field, value) {
  const item = settingsDraft?.[container]?.find(
    (candidate) => candidate[itemKey] === id,
  );
  if (!item) return;
  if (field === "apiKey") {
    if (value) item.apiKey = value;
    else delete item.apiKey;
  } else {
    item[field] = value;
  }
  if (
    container === "profiles" &&
    (field === "connectionId" || field === "model")
  ) {
    testedProfileTargets.delete(id);
  }
  if (
    container === "connections" &&
    (field === "baseUrl" || field === "apiKey")
  ) {
    for (const profile of settingsDraft.profiles) {
      if (profile.connectionId === id) {
        testedProfileTargets.delete(profile.id);
      }
    }
  }
  persistSettingsDraft();
  refreshProfileValidationStatuses();
}

async function loadSettings() {
  try {
    const response = await fetch("/api/settings/llm", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (response.status === 401) {
      showSettingsLock();
      return;
    }
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "설정 조회 실패");
    savedProfileTargets.clear();
    testedProfileTargets.clear();
    for (const profile of payload.profiles || []) {
      savedProfileTargets.set(
        profile.id,
        profileTargetSignature(profile, payload),
      );
    }
    const restoredDraft = restoreSettingsDraft();
    settingsDraft = restoredDraft || payload;
    elements.settingsLock.hidden = true;
    elements.settingsContent.hidden = false;
    renderSettingsDraft();
  } catch (error) {
    showSettingsLock(error.message);
  }
}

async function openSettings() {
  sessionStorage.setItem(SETTINGS_OPEN_KEY, "1");
  if (!elements.settingsDialog.open) elements.settingsDialog.showModal();
  await loadSettings();
}

async function saveSettings() {
  if (!settingsDraft) return;
  const untestedProfiles = settingsDraft.profiles.filter((profile) => {
    const target = profileTargetSignature(profile);
    const changed = savedProfileTargets.get(profile.id) !== target;
    return changed && testedProfileTargets.get(profile.id) !== target;
  });
  if (untestedProfiles.length) {
    setSettingsMessage(
      `${untestedProfiles.map((profile) => profile.name).join(", ")} 프로필의 모델 호출 테스트를 먼저 완료하세요.`,
      true,
    );
    const firstCard = elements.profileSettings.querySelector(
      `[data-profile-id="${untestedProfiles[0].id}"]`,
    );
    firstCard?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  elements.saveSettingsButton.disabled = true;
  setSettingsMessage("설정을 저장하는 중입니다…");
  try {
    const payload = {
      version: settingsDraft.version,
      connections: settingsDraft.connections.map((connection) => {
        const result = {
          id: connection.id,
          name: connection.name,
          baseUrl: connection.baseUrl,
        };
        if (Object.prototype.hasOwnProperty.call(connection, "apiKey")) {
          result.apiKey = connection.apiKey;
        }
        return result;
      }),
      profiles: settingsDraft.profiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        connectionId: profile.connectionId,
        model: profile.model,
        instruction: profile.instruction,
      })),
      defaultProfileId: settingsDraft.defaultProfileId,
    };
    const response = await fetch("/api/settings/llm", {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "설정 저장 실패");
    settingsDraft = result;
    savedProfileTargets.clear();
    testedProfileTargets.clear();
    for (const profile of result.profiles || []) {
      savedProfileTargets.set(
        profile.id,
        profileTargetSignature(profile, result),
      );
    }
    sessionStorage.removeItem(SETTINGS_DRAFT_KEY);
    renderSettingsDraft();
    setSettingsMessage("설정을 저장했습니다.");
    await loadAiStatus();
  } catch (error) {
    setSettingsMessage(error.message, true);
  } finally {
    elements.saveSettingsButton.disabled = false;
  }
}

async function loadContainers() {
  const previous = elements.containerInput.value.trim();
  elements.refreshButton.classList.add("loading");
  elements.refreshButton.disabled = true;
  elements.containerSelect.disabled = true;

  try {
    const response = await fetch("/api/containers", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || "컨테이너 목록을 불러오지 못했습니다.");
    }

    elements.containerSelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = payload.containers.length
      ? `${payload.containers.length}개 컨테이너 중 선택`
      : "실행 중인 컨테이너가 없습니다";
    elements.containerSelect.append(placeholder);

    for (const container of payload.containers) {
      const option = document.createElement("option");
      option.value = container.id;
      option.textContent = `${container.name} · ${container.id} · ${container.status}`;
      option.dataset.name = container.name;
      option.dataset.image = container.image;
      elements.containerSelect.append(option);
    }

    if (previous) {
      const matchingOption = [...elements.containerSelect.options].find(
        (option) => option.value === previous || option.dataset.name === previous,
      );
      if (matchingOption) {
        elements.containerSelect.value = matchingOption.value;
      }
    }

    setServerState("online", `${payload.containers.length}개 실행 중`);
    elements.formMessage.textContent = "";
  } catch (error) {
    elements.containerSelect.replaceChildren();
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "목록을 불러오지 못했습니다";
    elements.containerSelect.append(option);
    elements.formMessage.textContent = error.message;
    setServerState("error", "Docker 연결 오류");
  } finally {
    elements.refreshButton.classList.remove("loading");
    elements.refreshButton.disabled = false;
    elements.containerSelect.disabled = false;
  }
}

elements.containerSelect.addEventListener("change", () => {
  if (elements.containerSelect.value) {
    elements.containerInput.value = elements.containerSelect.value;
    elements.formMessage.textContent = "";
  }
});

elements.containerInput.addEventListener("input", () => {
  elements.formMessage.textContent = "";
  const input = elements.containerInput.value.trim();
  const match = [...elements.containerSelect.options].find(
    (option) => option.value === input || option.dataset.name === input,
  );
  elements.containerSelect.value = match?.value || "";
});

elements.containerInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") connect();
});

elements.levelFilters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-level]");
  if (!button) return;
  activeLevel = button.dataset.level;
  for (const chip of elements.levelFilters.querySelectorAll(".level-chip")) {
    chip.classList.toggle("active", chip === button);
  }
  renderLogs();
});

elements.filterInput.addEventListener("input", () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(renderLogs, 80);
});

elements.filterInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    elements.filterInput.value = "";
    renderLogs();
    elements.filterInput.blur();
  }
});

document.addEventListener("keydown", (event) => {
  const isTyping = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
  if (event.key === "/" && !isTyping) {
    event.preventDefault();
    elements.filterInput.focus();
  }
});

elements.logOutput.addEventListener("scroll", () => {
  const distanceFromBottom =
    elements.logOutput.scrollHeight -
    elements.logOutput.scrollTop -
    elements.logOutput.clientHeight;
  if (
    distanceFromBottom > 80 &&
    elements.autoScroll.checked &&
    Date.now() <= userLogScrollIntentUntil
  ) {
    elements.autoScroll.checked = false;
  }
});

const markUserLogScrollIntent = () => {
  userLogScrollIntentUntil = Date.now() + 800;
};
elements.logOutput.addEventListener("wheel", markUserLogScrollIntent, {
  passive: true,
});
elements.logOutput.addEventListener("touchstart", markUserLogScrollIntent, {
  passive: true,
});
elements.logOutput.addEventListener("pointermove", (event) => {
  if (event.buttons) markUserLogScrollIntent();
});
elements.logOutput.addEventListener("keydown", (event) => {
  if (
    [
      "ArrowUp",
      "ArrowDown",
      "PageUp",
      "PageDown",
      "Home",
      "End",
      " ",
    ].includes(event.key)
  ) {
    markUserLogScrollIntent();
  }
});

elements.autoScroll.addEventListener("change", () => {
  if (elements.autoScroll.checked) {
    scrollLogsToBottom();
  }
});

elements.wrapLines.addEventListener("change", () => {
  elements.logOutput.classList.toggle("nowrap", !elements.wrapLines.checked);
});

document.querySelector(".prompt-presets").addEventListener("click", (event) => {
  const button = event.target.closest("[data-prompt]");
  if (!button) return;
  elements.analysisPrompt.value = button.dataset.prompt;
  elements.aiMessage.textContent = "";
  elements.analysisPrompt.focus();
});

elements.analysisPrompt.addEventListener("input", () => {
  elements.aiMessage.textContent = "";
});

elements.autoAnalyze.addEventListener("change", () => {
  if (elements.autoAnalyze.checked) {
    elements.aiMessage.textContent =
      "새 오류, 반복 경고 또는 인증 실패 묶음을 기다립니다.";
  } else {
    clearTimeout(urgentAnalysisTimer);
    pendingAutoSignal = null;
    elements.aiMessage.textContent = "";
  }
});

elements.settingsButton.addEventListener("click", openSettings);
elements.settingsCloseButton.addEventListener("click", closeSettingsDialog);
elements.settingsDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  setSettingsMessage("작성 중인 설정을 보호하기 위해 닫기 버튼으로만 닫습니다.");
});

elements.settingsLoginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  elements.settingsLoginMessage.textContent = "";
  try {
    const response = await fetch("/api/settings/session", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: elements.settingsPassword.value }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "잠금 해제 실패");
    await loadSettings();
  } catch (error) {
    elements.settingsLoginMessage.textContent = error.message;
  }
});

elements.connectionSettings.addEventListener("input", (event) => {
  const card = event.target.closest("[data-connection-id]");
  if (!card || !event.target.dataset.field) return;
  updateDraftField(
    "connections",
    "id",
    card.dataset.connectionId,
    event.target.dataset.field,
    event.target.value,
  );
});

elements.profileSettings.addEventListener("input", (event) => {
  const card = event.target.closest("[data-profile-id]");
  if (!card || !event.target.dataset.field) return;
  updateDraftField(
    "profiles",
    "id",
    card.dataset.profileId,
    event.target.dataset.field,
    event.target.value,
  );
});

elements.profileSettings.addEventListener("change", (event) => {
  if (event.target.dataset.field === "connectionId") {
    renderProfileSettings();
  }
});

elements.defaultProfileSelect.addEventListener("change", () => {
  if (settingsDraft) {
    settingsDraft.defaultProfileId = elements.defaultProfileSelect.value;
    persistSettingsDraft();
  }
});

elements.addConnectionButton.addEventListener("click", () => {
  if (!settingsDraft) return;
  settingsDraft.connections.push({
    id: createClientId("connection"),
    name: "새 로컬 LLM",
    baseUrl: "http://127.0.0.1:8000/v1",
    hasApiKey: false,
  });
  persistSettingsDraft();
  renderSettingsDraft();
});

elements.addProfileButton.addEventListener("click", () => {
  if (!settingsDraft?.connections.length) {
    setSettingsMessage("먼저 LLM 연결을 추가하세요.", true);
    return;
  }
  settingsDraft.profiles.push({
    id: createClientId("profile"),
    name: "새 분석 프로필",
    connectionId: settingsDraft.connections[0].id,
    model: discoveredModels.get(settingsDraft.connections[0].id)?.[0] || "",
    instruction: "로그의 원인, 서비스 영향과 다음 조치를 분석하세요.",
  });
  persistSettingsDraft();
  renderProfileSettings();
});

elements.saveSettingsButton.addEventListener("click", saveSettings);
elements.settingsLogoutButton.addEventListener("click", async () => {
  await fetch("/api/settings/session", { method: "DELETE" });
  settingsDraft = null;
  sessionStorage.removeItem(SETTINGS_DRAFT_KEY);
  sessionStorage.removeItem(SETTINGS_OPEN_KEY);
  showSettingsLock("설정을 다시 변경하려면 비밀번호를 입력하세요.");
});

elements.layoutEditButton.addEventListener("click", () => {
  setLayoutEditMode(!layoutEditMode);
});

elements.addAnalysisWidget.addEventListener("click", (event) => {
  event.stopPropagation();
  renderAddAreaMenu();
  elements.addAreaMenu.hidden = !elements.addAreaMenu.hidden;
});

elements.addAreaMenu.addEventListener("click", (event) => {
  const button = event.target.closest("[data-profile-id]");
  if (!button) return;
  addAnalysisArea(button.dataset.profileId);
});

elements.resetLayoutButton.addEventListener("click", () => {
  if (
    !window.confirm(
      "프로필 영역의 순서, 크기와 자동 분석 설정을 기본값으로 되돌릴까요?",
    )
  ) {
    return;
  }
  analysisAreas.splice(
    0,
    analysisAreas.length,
    ...globalThis.AnalysisWorkspace.reconcileAreas(
      null,
      aiProfiles,
      createClientId,
    ),
  );
  persistAnalysisWorkspace();
  renderProfileWorkspace();
  showFeedback("분석 보드를 기본 배치로 되돌렸습니다.");
});

elements.profileWorkspace.addEventListener("change", (event) => {
  const card = event.target.closest("[data-area-id]");
  const area = analysisAreas.find((item) => item.id === card?.dataset.areaId);
  if (!area) return;
  if (event.target.dataset.action === "toggle-auto") {
    area.autoAnalyze = event.target.checked;
    persistAnalysisWorkspace();
    refreshAnalysisControls();
    return;
  }
  const select = event.target.closest('[data-action="change-profile"]');
  if (
    !select ||
    !aiProfiles.some((profile) => profile.id === select.value) ||
    analysisAreas.some(
      (item) => item.id !== area.id && item.profileId === select.value,
    )
  ) {
    return;
  }
  area.profileId = select.value;
  analysisAreaErrors.delete(area.id);
  persistAnalysisWorkspace();
  renderProfileWorkspace();
});

elements.profileWorkspace.addEventListener("click", (event) => {
  const card = event.target.closest("[data-area-id]");
  if (!card) return;
  const area = analysisAreas.find((item) => item.id === card.dataset.areaId);
  if (!area) return;
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "run") {
    runAnalysis({ areaIds: [area.id] });
    return;
  }
  if (action === "open-detail") {
    openAnalysisDrawer(area.id);
    return;
  }
  if (action === "remove") {
    if (analysisAreas.length <= 1) return;
    const index = analysisAreas.findIndex((item) => item.id === area.id);
    if (index !== -1) analysisAreas.splice(index, 1);
    persistAnalysisWorkspace();
    renderProfileWorkspace();
    return;
  }
  if (action === "set-size") {
    area.size = event.target.closest("[data-size]").dataset.size;
    persistAnalysisWorkspace();
    renderProfileWorkspace();
    return;
  }
  if (action === "move-previous" || action === "move-next") {
    globalThis.AnalysisWorkspace.moveArea(
      analysisAreas,
      area.id,
      action === "move-previous" ? -1 : 1,
    );
    persistAnalysisWorkspace();
    renderProfileWorkspace();
    return;
  }
});

elements.profileWorkspace.addEventListener("dragstart", (event) => {
  const card = event.target.closest("[data-area-id]");
  if (
    !layoutEditMode ||
    !card ||
    armedAnalysisAreaId !== card.dataset.areaId
  ) {
    event.preventDefault();
    return;
  }
  draggingAnalysisAreaId = card.dataset.areaId;
  card.classList.add("dragging");
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", draggingAnalysisAreaId);
});

elements.profileWorkspace.addEventListener("mousedown", (event) => {
  const handle = event.target.closest(".profile-drag-handle");
  const card = event.target.closest("[data-area-id]");
  armedAnalysisAreaId = handle && card ? card.dataset.areaId : null;
});

elements.profileWorkspace.addEventListener("dragover", (event) => {
  if (!draggingAnalysisAreaId) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  const dragged = [
    ...elements.profileWorkspace.querySelectorAll("[data-area-id]"),
  ].find((card) => card.dataset.areaId === draggingAnalysisAreaId);
  const target = event.target.closest("[data-area-id]");
  if (!dragged || !target || dragged === target) return;
  const bounds = target.getBoundingClientRect();
  const after =
    event.clientY > bounds.top + bounds.height / 2 ||
    (Math.abs(event.clientY - (bounds.top + bounds.height / 2)) <
      bounds.height / 3 &&
      event.clientX > bounds.left + bounds.width / 2);
  elements.profileWorkspace.insertBefore(
    dragged,
    after ? target.nextSibling : target,
  );
});

function persistWorkspaceDomOrder() {
  const positions = new Map(
    [...elements.profileWorkspace.querySelectorAll("[data-area-id]")].map(
      (card, index) => [card.dataset.areaId, index],
    ),
  );
  analysisAreas.sort(
    (left, right) =>
      (positions.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (positions.get(right.id) ?? Number.MAX_SAFE_INTEGER),
  );
  persistAnalysisWorkspace();
}

elements.profileWorkspace.addEventListener("drop", (event) => {
  if (!draggingAnalysisAreaId) return;
  event.preventDefault();
  persistWorkspaceDomOrder();
});

elements.profileWorkspace.addEventListener("dragend", () => {
  elements.profileWorkspace
    .querySelector(".profile-analysis-card.dragging")
    ?.classList.remove("dragging");
  if (draggingAnalysisAreaId) persistWorkspaceDomOrder();
  draggingAnalysisAreaId = null;
  armedAnalysisAreaId = null;
});

document.addEventListener("mouseup", () => {
  if (!draggingAnalysisAreaId) armedAnalysisAreaId = null;
});

document.addEventListener("click", (event) => {
  if (!event.target.closest(".add-area-control")) {
    elements.addAreaMenu.hidden = true;
  }
});

elements.profileWorkspace.addEventListener("keydown", (event) => {
  if (!["Enter", " "].includes(event.key)) return;
  const target = event.target.closest('[data-action="open-detail"]');
  const card = event.target.closest("[data-area-id]");
  if (!target || !card) return;
  event.preventDefault();
  openAnalysisDrawer(card.dataset.areaId);
});

elements.analysisDrawerClose.addEventListener("click", closeAnalysisDrawer);
elements.analysisDrawer.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeAnalysisDrawer();
});
elements.analysisDrawer.addEventListener("click", (event) => {
  if (event.target === elements.analysisDrawer) closeAnalysisDrawer();
});
elements.analysisDrawerHistory.addEventListener("change", () => {
  selectedAnalysisId = elements.analysisDrawerHistory.value || null;
  renderAnalysisDrawer();
});
elements.clearAreaHistoryButton.addEventListener(
  "click",
  clearSelectedAreaHistory,
);
elements.autoViewLatestAnalysis.addEventListener("change", () => {
  if (!elements.autoViewLatestAnalysis.checked || !elements.analysisDrawer.open) {
    return;
  }
  const area = analysisAreas.find(
    (item) => item.id === selectedAnalysisAreaId,
  );
  selectedAnalysisId = latestRecordForArea(area)?.id || null;
  renderAnalysisDrawer();
});

elements.pauseButton.addEventListener("click", () => {
  if (!eventSource) return;
  setPaused(!isPaused);
});

elements.analyzeButton.addEventListener("click", () => runAnalysis());
elements.connectButton.addEventListener("click", connect);
elements.clearButton.addEventListener("click", clearLogs);
elements.copyButton.addEventListener("click", copyVisibleLogs);
elements.downloadButton.addEventListener("click", downloadLogs);
elements.refreshButton.addEventListener("click", loadContainers);
window.addEventListener("beforeunload", () => {
  if (elements.settingsDialog.open) persistSettingsDraft();
  disconnect({ showMessage: false });
});

elements.pauseButton.disabled = true;
elements.analyzeButton.disabled = true;
elements.addAnalysisWidget.disabled = true;
elements.layoutEditButton.disabled = true;
elements.autoAnalyze.disabled = true;
elements.autoViewLatestAnalysis.disabled = true;
setInterval(loadSystemMetrics, SYSTEM_REFRESH_INTERVAL_MS);
loadAnalysisWorkspace();
loadAnalysisHistory();
loadContainers();
loadAiStatus();
loadSystemMetrics();
if (sessionStorage.getItem(SETTINGS_OPEN_KEY) === "1") {
  openSettings();
}
