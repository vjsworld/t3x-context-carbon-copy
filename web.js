// Context Carbon Copy v1.0.0 (t3x-context-carbon-copy)
// Watches thread context usage; after your chosen number of allowed compacts (default: 0 = right
// before the 1st compact)—and ONLY when the thread is completely idle (never mid-task)—asks the
// outgoing thread for an exhaustive lossless continuity dossier, replaces it with a fresh carbon
// copy (preserving title, project, branch/worktree, model/options, pin, AND Nested Threads
// membership live so it never unnests), brings the copy 100% up to speed, and holds work until
// addressed (configurable in Settings + toggleable per individual chat).
// Runs as the body of function(host) { "use strict"; ... }

const { React, h } = host;

const DEFAULT_PREFS = Object.freeze({
  autoTrigger: true,
  compactsBeforeReplace: 0, // 0 (default) = replace right before 1st compact; N = allow N compacts, then replace right before compact #(N+1)
  requireAddressBeforeWork: true, // ON = fresh copy confirms readiness and MUST wait to be addressed before starting work
  bufferBeforeCompactPct: 5, // Trigger N% below autoCompactThreshold
  fallbackThresholdPct: 80, // Used when provider doesn't expose autoCompactThreshold
  idleCooldownSeconds: 4, // Must stay completely idle for N seconds before auto-triggering
  oldThreadDisposition: "archive", // "archive" | "settle" | "keep"
  renameOldThread: true,
  autoSwitchToNewThread: true,
  preserveNestedThreads: true,
  alwaysShowMeter: false,
  notifyOnComplete: true,
});

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const NON_COMPLETED_COMPACT_STATUSES = new Set(["failed", "cancelled", "interrupted", "running", "in_progress", "started", "pending", "preparing"]);
const SUMMARY_TIMEOUT_MS = 180_000;
const MAX_HISTORY_ENTRIES = 30;
const MAX_DOSSIER_CHARS = 72_000;

// ---------- Normalizers & Pure Helpers ----------

function normalizeMap(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? { ...v } : {};
}

function normalizeNumMap(v) {
  const out = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, val] of Object.entries(v)) {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0) out[k] = Math.floor(n);
    }
  }
  return out;
}

function normalizeArray(v) {
  return Array.isArray(v) ? [...v] : [];
}

function makeThreadKey(envId, threadId) {
  return envId && threadId ? `${envId}:${threadId}` : "";
}

function parseThreadKey(key) {
  if (typeof key !== "string") return null;
  const idx = key.lastIndexOf(":");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { environmentId: key.slice(0, idx), threadId: key.slice(idx + 1) };
}

function resolveT3AssetUrl(prefix, fallbackFilename) {
  try {
    const preload = document.querySelector?.(
      `link[rel="modulepreload"][href*="/${prefix}-"], script[src*="/${prefix}-"]`,
    );
    const rawHref = preload?.getAttribute?.("href") || preload?.getAttribute?.("src");
    if (rawHref) return new URL(rawHref, window.location.href).href;
    const modScript = document.querySelector?.('script[type="module"][src*="assets/"]');
    if (modScript?.src) return new URL(fallbackFilename, modScript.src).href;
  } catch {}
  return `/assets/${fallbackFilename}`;
}

function sanitizeMenuItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw.id !== "string" || typeof raw.label !== "string" || !raw.label.length) continue;
    const item = { id: raw.id, label: raw.label };
    if (typeof raw.detail === "string" && raw.detail.length > 0) item.detail = raw.detail;
    if (typeof raw.destructive === "boolean") item.destructive = raw.destructive;
    if (typeof raw.disabled === "boolean") item.disabled = raw.disabled;
    if (typeof raw.header === "boolean") item.header = raw.header;
    if (typeof raw.icon === "string" && raw.icon.length > 0) item.icon = raw.icon;
    if (typeof raw.iconImage === "string" && raw.iconImage.length > 0) item.iconImage = raw.iconImage;
    if (typeof raw.separatorBefore === "boolean") item.separatorBefore = raw.separatorBefore;
    if (typeof raw.checked === "boolean") item.checked = raw.checked;
    if (Array.isArray(raw.children)) {
      const kids = sanitizeMenuItems(raw.children);
      if (kids.length > 0) item.children = kids;
    }
    out.push(item);
  }
  return out;
}

/**
 * Counts completed compactions inside a thread detail snapshot.
 */
function countCompletedCompactionsFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return 0;
  const seen = new Set();
  let count = 0;

  const inspectEntry = (entry) => {
    if (!entry || typeof entry !== "object") return;
    const id = entry.id || entry.itemId || entry.activityId || null;
    if (id && seen.has(id)) return;
    const item = entry.item || entry.entry || entry;
    const payload = item?.structuredPayload || entry?.structuredPayload || null;
    const isCompaction =
      item?.type === "compaction" ||
      entry?.kind === "context-compaction" ||
      item?.sourceActivityKind === "context-compaction" ||
      payload?.type === "compaction";
    if (!isCompaction) return;

    const status = String(payload?.status ?? item?.status ?? entry?.status ?? "").toLowerCase();
    const failed = entry?.failed === true || status === "failed";
    const active = entry?.active === true;
    const completed =
      entry?.compacted === true ||
      (!failed && !active && (!status || !NON_COMPLETED_COMPACT_STATUSES.has(status)));
    if (completed) {
      if (id) seen.add(id);
      count += 1;
    }
  };

  for (const field of ["items", "activities", "workItems", "entries", "timeline"]) {
    if (Array.isArray(snapshot[field])) {
      for (const e of snapshot[field]) inspectEntry(e);
    }
  }
  return count;
}

/**
 * Computes normalized context metrics & whether the compaction-count quota has been met.
 * Note: T3 Code reports `autoCompactThreshold` in TOKENS (e.g. 160000 of 200000), not percent.
 */
function computeContextMetrics(context, prefs, completedCompacts = 0) {
  const allowedCompacts = Math.max(0, Math.floor(Number(prefs.compactsBeforeReplace ?? 0) || 0));
  const compactsDone = Math.max(0, Math.floor(Number(completedCompacts) || 0));
  const compactionQuotaMet = compactsDone >= allowedCompacts;
  const fallbackTrigger = Math.max(
    40,
    Math.min(98, Number(prefs.fallbackThresholdPct || 80) - Number(prefs.bufferBeforeCompactPct || 5)),
  );

  if (!context || typeof context !== "object") {
    return {
      available: false,
      usedPct: null,
      compactPct: null,
      triggerPct: fallbackTrigger,
      nearCompact: false,
      atThreshold: false,
      compactsDone,
      allowedCompacts,
      compactionQuotaMet,
      shouldTrigger: false,
    };
  }
  const usedTokens = Number(context.usedTokens);
  const maxTokens = Number(context.maxTokens);
  let usedPct = null;
  if (Number.isFinite(context.usedPercentage)) {
    usedPct = Math.max(0, Math.min(100, Number(context.usedPercentage)));
  } else if (Number.isFinite(usedTokens) && Number.isFinite(maxTokens) && maxTokens > 0) {
    usedPct = Math.max(0, Math.min(100, (usedTokens / maxTokens) * 100));
  }

  let compactPct = null;
  const rawThresh = Number(context.autoCompactThreshold);
  if (Number.isFinite(rawThresh) && rawThresh > 0) {
    if (Number.isFinite(maxTokens) && maxTokens > 0 && rawThresh < maxTokens) {
      compactPct = (rawThresh / maxTokens) * 100;
    } else if (rawThresh <= 100) {
      compactPct = rawThresh;
    }
  }

  const effectiveCompactPct = compactPct ?? Number(prefs.fallbackThresholdPct || 80);
  const buffer = Math.max(1, Math.min(35, Number(prefs.bufferBeforeCompactPct || 5)));
  const triggerPct = Math.max(40, Math.min(98, effectiveCompactPct - buffer));
  const atThreshold = usedPct !== null && usedPct >= triggerPct;
  const shouldTrigger = atThreshold && compactionQuotaMet;
  const nearCompact = usedPct !== null && usedPct >= Math.max(30, triggerPct - 10);

  return {
    available: usedPct !== null,
    usedTokens: Number.isFinite(usedTokens) ? usedTokens : null,
    maxTokens: Number.isFinite(maxTokens) ? maxTokens : null,
    usedPct,
    compactPct: effectiveCompactPct,
    triggerPct,
    nearCompact,
    atThreshold,
    compactsDone,
    allowedCompacts,
    compactionQuotaMet,
    shouldTrigger,
  };
}

function hasActiveSubagent(subagents) {
  if (!Array.isArray(subagents) || subagents.length === 0) return false;
  for (const s of subagents) {
    if (!s || typeof s !== "object") continue;
    if (s.running === true || s.active === true) return true;
    const st = String(s.status || s.runStatus || "").toLowerCase();
    if (st && (ACTIVE_RUN_STATUSES.has(st) || st === "working" || st === "in_progress")) return true;
  }
  return false;
}

/**
 * Returns a list of reasons why this thread is busy/in-the-middle-of-a-task.
 * Empty array => strictly idle and safe for Carbon Copy handoff.
 */
function getBusyReasons({ working, awaiting, compacting, runStatus, subagents, liveThread, quietProjection, jobActive }) {
  const reasons = [];
  if (jobActive) reasons.push("Carbon Copy handoff already in progress");
  if (working) reasons.push("Agent is actively working");
  if (liveThread?.running) reasons.push("Thread has an active run");
  if (compacting) reasons.push("Context compaction is already in progress");
  if (awaiting || liveThread?.needs) reasons.push("Waiting for approval or user input");
  if (typeof runStatus === "string" && ACTIVE_RUN_STATUSES.has(runStatus.toLowerCase())) {
    reasons.push(`Run status is ${runStatus}`);
  }
  if (hasActiveSubagent(subagents)) reasons.push("Subagent is still running");
  if (quietProjection) {
    if (quietProjection.activeRun || quietProjection.thread?.runtime?.activeRunId) {
      reasons.push("Active run in thread projection");
    }
    const runs = Array.isArray(quietProjection.runs) ? quietProjection.runs : [];
    if (runs.some((r) => r && ACTIVE_RUN_STATUSES.has(String(r.status || "").toLowerCase()))) {
      reasons.push("Queued or active run pending");
    }
  }
  return reasons;
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function formatRelativeTime(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

// ---------- Prompt Builders ----------

function buildExhaustiveSummaryPrompt(meta) {
  return [
    `[CONTEXT CARBON COPY — EXHAUSTIVE HANDOFF DOSSIER REQUEST]`,
    `Your context window is approaching compaction. You are about to be replaced by a fresh carbon copy of this exact thread ("${meta.title}").`,
    ``,
    `STRICT RULES FOR THIS REPLY:`,
    `- DO NOT call any tools, DO NOT edit any files, DO NOT run any commands, DO NOT send messages to other threads.`,
    `- Output ONLY the complete, self-contained continuity dossier below from your full conversation memory.`,
    `- Be EXTREMELY thorough, concrete, and lossless—preserve exact file paths, function/symbol names, commands, URLs, commit hashes, decisions, user preferences, and every detail needed so your fresh carbon copy wakes up knowing EVERYTHING without missing a single nuance.`,
    ``,
    `Structure your dossier with ALL 8 sections:`,
    `## 1. Identity, Role & Standing Orders`,
    `(Exact role/persona of this thread, any hierarchy/CEO/team relationships, linked thread IDs/environment IDs, and standing instructions.)`,
    `## 2. Mission, Architecture & Workspace State`,
    `(Project goals, repos, directories, active git branch/worktree, linked machines, running services/ports, relevant tools/MCPs—omit raw secrets/tokens.)`,
    `## 3. Complete Chronological Accomplishment Log`,
    `(Everything already completed in this thread—exact files created/edited, features shipped, bugs fixed, releases/tags/PRs, verified test results.)`,
    `## 4. Exact Current State`,
    `(What is working right now, what is partially done, exact file paths + line numbers/symbols of in-progress work, current blockers or open errors.)`,
    `## 5. Key Decisions, Trade-offs & Rejected Approaches`,
    `(Every non-obvious choice made AND why alternatives were rejected so the fresh copy never repeats failed attempts or undoes user choices.)`,
    `## 6. User Preferences, Constraints & Gotchas`,
    `(Exact style rules, platform quirks, OS/shell constraints, naming conventions, and corrections the user gave.)`,
    `## 7. Pending Tasks & Exact Next Step`,
    `(Ordered checklist of everything remaining, clearly marking the single exact next action and any open questions waiting on the user.)`,
    `## 8. Quick Reference Index`,
    `(Compact lookup table of all key absolute file paths, URLs, repos, thread IDs, commands, and config keys.)`,
  ].join("\n");
}

function buildCarbonCopyBootstrapPrompt({ meta, dossier, usedPct, requireAddressBeforeWork }) {
  const pctNote = Number.isFinite(usedPct) ? `${Math.round(usedPct)}%` : "high";
  const header = [
    `[CONTEXT CARBON COPY — FRESH CONTINUATION OF "${meta.title}"]`,
    `You are the fresh, clean-context carbon copy replacing the previous instance of "${meta.title}" before it compacted (previous context: ${pctNote}).`,
    `Original thread reference (for optional archival lookup via \`t3_thread_read\` if ever needed): environmentId=\`${meta.environmentId}\`, threadId=\`${meta.threadId}\`.`,
    meta.branch ? `Active git branch: \`${meta.branch}\`` : null,
    meta.worktreePath ? `Workspace/worktree path: \`${meta.worktreePath}\`` : null,
  ].filter(Boolean);

  const gateBlock = requireAddressBeforeWork
    ? [
        `====================================================================`,
        `MANDATORY STOP RULE — MUST BE ADDRESSED BEFORE STARTING WORK:`,
        `1. Absorb the entire continuity dossier below so you are 100% up to speed on every fact, file, decision, rule, and pending item.`,
        `2. Reply ONLY with a crisp readiness confirmation showing:`,
        `   - Your role & current state (2–4 bullets proving you have full context)`,
        `   - The exact next task(s) queued and ready`,
        `   - A short line confirming you are standing by for the user's go-ahead.`,
        `3. DO NOT run any tools, DO NOT edit any files, DO NOT run any commands, DO NOT message other threads, and DO NOT start executing any pending task until the user explicitly addresses you in their next message.`,
        `====================================================================`,
      ]
    : [
        `====================================================================`,
        `CONTINUITY MODE — READY TO PROCEED:`,
        `You are fully up to speed as the fresh carbon copy of "${meta.title}". Briefly acknowledge that you have absorbed the dossier and immediately continue any active pending work (or stand by if nothing is pending).`,
        `====================================================================`,
      ];

  return [
    ...header,
    ``,
    ...gateBlock,
    ``,
    `--- FULL EXHAUSTIVE CONTINUITY DOSSIER ---`,
    ``,
    dossier.trim(),
    ``,
    `--- END OF CONTINUITY DOSSIER ---`,
  ].join("\n");
}

// ---------- Persistent & Runtime State ----------

const state = {
  prefs: { ...DEFAULT_PREFS, ...normalizeMap(host.storage.get("prefs", {})) },
  // newThreadKey -> { oldKey, newKey, title, environmentId, oldThreadId, newThreadId, createdAt, oldUsedPct, requireAddress, addressed, initialUserMsgCount }
  handoffs: normalizeMap(host.storage.get("handoffs", {})),
  // oldThreadKey -> newThreadKey (prevents ever replacing the same old thread twice)
  replacedBy: normalizeMap(host.storage.get("replacedBy", {})),
  // threadKey -> { disabled: true, title, updatedAt } (per-chat opt-out toggle!)
  disabledThreads: normalizeMap(host.storage.get("disabledThreads", {})),
  // threadKey -> integer count of completed compactions observed on that thread
  compactionCounts: normalizeNumMap(host.storage.get("compactionCounts", {})),
  // recent list of handoff keys (newest first)
  history: normalizeArray(host.storage.get("history", [])),
  // runtime per-thread status: threadKey -> { phase, message, startedAt, error }
  jobs: new Map(),
  // threads the user dismissed the pre-compact notice for in this session
  snoozedKeys: new Set(),
  // live thread lookup updated from overlay
  threadsByKey: new Map(),
};

let disposed = false;
const uiListeners = new Set();
const idleTimers = new Map();
const activeWaiters = new Set();
const prevCompactingByKey = new Map();
let lastRightClick = { key: null, at: 0 };
let restoreNativeContextMenu = null;

function notifyUi() {
  for (const fn of uiListeners) {
    try { fn(); } catch {}
  }
}

function setPref(key, val) {
  state.prefs = { ...state.prefs, [key]: val };
  host.storage.set("prefs", state.prefs);
  notifyUi();
}

function isChatDisabled(threadKey) {
  return !!(threadKey && state.disabledThreads[threadKey]?.disabled === true);
}

function setChatDisabled(threadKey, disabled, title = "") {
  if (!threadKey) return;
  const next = { ...state.disabledThreads };
  if (disabled) {
    const liveTitle = title || state.threadsByKey.get(threadKey)?.title || threadKey;
    next[threadKey] = { disabled: true, title: liveTitle, updatedAt: Date.now() };
  } else {
    delete next[threadKey];
  }
  state.disabledThreads = next;
  host.storage.set("disabledThreads", next);
  notifyUi();
}

function recordCompletedCompaction(threadKey, minCount = null) {
  if (!threadKey) return 0;
  const prev = state.compactionCounts[threadKey] || 0;
  const nextVal = minCount !== null ? Math.max(prev, minCount) : prev + 1;
  if (nextVal !== prev) {
    state.compactionCounts = { ...state.compactionCounts, [threadKey]: nextVal };
    host.storage.set("compactionCounts", state.compactionCounts);
    notifyUi();
  }
  return nextVal;
}

function saveHandoffRecord(rec) {
  state.handoffs = { ...state.handoffs, [rec.newKey]: rec };
  state.replacedBy = { ...state.replacedBy, [rec.oldKey]: rec.newKey };
  const nextHist = [rec.newKey, ...state.history.filter((k) => k !== rec.newKey)].slice(0, MAX_HISTORY_ENTRIES);
  state.history = nextHist;
  host.storage.set("handoffs", state.handoffs);
  host.storage.set("replacedBy", state.replacedBy);
  host.storage.set("history", nextHist);
  notifyUi();
}

function markHandoffAddressed(newKey) {
  const rec = state.handoffs[newKey];
  if (!rec || rec.addressed) return false;
  state.handoffs = {
    ...state.handoffs,
    [newKey]: { ...rec, addressed: true, addressedAt: Date.now() },
  };
  host.storage.set("handoffs", state.handoffs);
  notifyUi();
  return true;
}

function clearHandoffHistory() {
  state.handoffs = {};
  state.history = [];
  host.storage.set("handoffs", {});
  host.storage.set("history", []);
  notifyUi();
}

host.storage.subscribe("prefs", (v) => { state.prefs = { ...DEFAULT_PREFS, ...normalizeMap(v) }; notifyUi(); });
host.storage.subscribe("handoffs", (v) => { state.handoffs = normalizeMap(v); notifyUi(); });
host.storage.subscribe("replacedBy", (v) => { state.replacedBy = normalizeMap(v); notifyUi(); });
host.storage.subscribe("disabledThreads", (v) => { state.disabledThreads = normalizeMap(v); notifyUi(); });
host.storage.subscribe("compactionCounts", (v) => { state.compactionCounts = normalizeNumMap(v); notifyUi(); });
host.storage.subscribe("history", (v) => { state.history = normalizeArray(v); notifyUi(); });

// ---------- Version-Agnostic T3 Internals Bridge (works across 0.1.14 / 0.1.15 / 0.1.16+) ----------

let t3RuntimePromise = null;

function collectCandidateModuleUrls() {
  const urls = [];
  const seen = new Set();
  const add = (u) => {
    if (typeof u === "string" && u && !seen.has(u)) {
      seen.add(u);
      urls.push(u);
    }
  };
  try {
    const entries = typeof performance !== "undefined" ? performance.getEntriesByType?.("resource") || [] : [];
    const priority = [];
    const secondary = [];
    for (const e of entries) {
      const name = e?.name;
      if (typeof name !== "string" || !name.includes("/assets/") || !name.endsWith(".js")) continue;
      const base = name.split("/").pop() || "";
      if (/^(diffRendering|collapsible|ChatView|ThreadRouteView|button|issuePresentation|presentation|index|ServerUpdateAction)-/.test(base)) {
        priority.push(name);
      } else if (!/worker|shiki|katex|mermaid|xlsx|pdf|office|highlight|lang|zh-|en-|font/i.test(base)) {
        secondary.push(name);
      }
    }
    for (const u of priority) add(u);
    for (const u of secondary.slice(0, 25)) add(u);
  } catch {}
  for (const [prefix, file] of [
    ["diffRendering", "diffRendering-C4CKImKg.js"],
    ["collapsible", "collapsible-W_gtMjcM.js"],
    ["button", "button-Dbe1jNP_.js"],
    ["issuePresentation", "issuePresentation-B5GmOMfm.js"],
    ["presentation", "presentation-q1oCasyZ.js"],
  ]) {
    add(resolveT3AssetUrl(prefix, file));
  }
  return urls;
}

function inspectLoadedModule(mod, found) {
  if (!mod || typeof mod !== "object") return;
  for (const val of Object.values(mod)) {
    if (!val) continue;
    if (typeof val === "object") {
      if (
        !found.registry &&
        typeof val.get === "function" &&
        typeof val.set === "function" &&
        typeof val.subscribe === "function" &&
        typeof val.refresh === "function" &&
        typeof val.mount === "function"
      ) {
        found.registry = val;
      }
      if (
        !found.threadCommands &&
        val.startTurn &&
        val.startTurn.label === "environment-data:commands:thread:start-turn"
      ) {
        found.threadCommands = val;
      }
      if (!found.nativeApi && val.contextMenu && typeof val.contextMenu.show === "function") {
        found.nativeApi = val;
      }
    } else if (typeof val === "function") {
      if (!found.runCommand) {
        try {
          const src = Function.prototype.toString.call(val);
          if (src.length < 240 && /\.run\([^)]+\)/.test(src) && src.includes(".label")) {
            found.runCommand = val;
          }
        } catch {}
      }
      if (!found.nativeApi) {
        try {
          const src = Function.prototype.toString.call(val);
          if (src.length < 200 && src.includes("Local API not found")) {
            const cand = val();
            if (cand?.contextMenu && typeof cand.contextMenu.show === "function") {
              found.nativeApi = cand;
            }
          }
        } catch {}
      }
    }
  }
}

async function discoverT3Runtime() {
  if (t3RuntimePromise) return t3RuntimePromise;
  const p = (async () => {
    const found = { registry: null, runCommand: null, threadCommands: null, nativeApi: null };
    for (const url of collectCandidateModuleUrls()) {
      let mod;
      try { mod = await import(url); } catch { continue; }
      inspectLoadedModule(mod, found);
      if (found.registry && found.runCommand && found.threadCommands && found.nativeApi) break;
    }
    return found;
  })();
  t3RuntimePromise = p;
  const res = await p;
  if (!res.registry || !res.runCommand || !res.threadCommands) {
    if (t3RuntimePromise === p) t3RuntimePromise = null;
  }
  return res;
}

async function getT3Bridge() {
  try {
    const rt = await discoverT3Runtime();
    if (rt.registry && typeof rt.runCommand === "function" && rt.threadCommands?.startTurn) {
      return { registry: rt.registry, runCommand: rt.runCommand, threadCommands: rt.threadCommands };
    }
  } catch (err) {
    console.warn("[t3x-context-carbon-copy] T3 thread command bridge unavailable:", err?.message ?? err);
  }
  return null;
}

function extractOptionData(result) {
  if (!result || typeof result !== "object") return null;
  const val = result._tag === "Success" ? result.value : result;
  if (!val || typeof val !== "object") return null;
  const data = val.data;
  if (!data) return val.messages ? val : null;
  if (data._tag === "Some") return data.value;
  if (data.messages || data.thread) return data;
  return null;
}

function getQuietProjection(environmentId, threadId) {
  try {
    const fn = host.t3?.atoms?.threadStatus?.quietThreadAtom;
    if (typeof fn !== "function") return null;
    const val = host.t3.get(fn({ environmentId, threadId }));
    return val?.projection ?? null;
  } catch {
    return null;
  }
}

function readThreadSnapshotOnce(environmentId, threadId, timeoutMs = 4000) {
  return new Promise((resolve) => {
    try {
      const atomFn = host.t3?.atoms?.threadState;
      if (typeof atomFn !== "function") return resolve(null);
      const atom = atomFn(environmentId, threadId);
      const immediate = extractOptionData(host.t3.get(atom));
      if (immediate && Array.isArray(immediate.messages)) return resolve(immediate);

      let done = false;
      let unsub = null;
      const timer = setTimeout(() => finish(extractOptionData(host.t3.get(atom))), timeoutMs);
      function finish(v) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        activeWaiters.delete(cleanup);
        try { unsub?.(); } catch {}
        resolve(v || null);
      }
      function cleanup() { finish(null); }
      activeWaiters.add(cleanup);
      unsub = host.t3.subscribe(atom, () => {
        const d = extractOptionData(host.t3.get(atom));
        if (d && Array.isArray(d.messages)) finish(d);
      });
    } catch {
      resolve(null);
    }
  });
}

function getMessageText(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text;
  if (typeof msg.content === "string" && msg.content.trim()) return msg.content;
  if (Array.isArray(msg.parts)) {
    return msg.parts
      .map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function buildFallbackTranscriptDossier(meta, snapshot) {
  const msgs = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  const recent = msgs.slice(-30);
  const lines = [
    `## Fallback Continuity Digest for "${meta.title}"`,
    `(The outgoing thread's summary reply was unavailable; below is the preserved metadata and recent conversation log.)`,
    `- Environment: ${meta.environmentId}`,
    `- Original Thread ID: ${meta.threadId}`,
    meta.branch ? `- Branch: ${meta.branch}` : null,
    meta.worktreePath ? `- Worktree: ${meta.worktreePath}` : null,
    ``,
    `## Recent Messages`,
  ].filter((x) => x !== null);
  for (const m of recent) {
    const role = String(m?.role || "unknown").toUpperCase();
    const txt = getMessageText(m).trim();
    if (!txt) continue;
    lines.push(`### ${role}\n${txt.slice(0, 2400)}`);
  }
  return lines.join("\n\n").slice(0, MAX_DOSSIER_CHARS);
}

/**
 * Waits for the outgoing thread's summary run to finish and extracts the FULL untruncated assistant reply.
 */
function waitForSummaryReply(environmentId, threadId, prevAssistantIds, sentAtMs, timeoutMs = SUMMARY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let sawRunning = false;
    let unsub = null;
    let pollId = 0;
    const deadline = Date.now() + timeoutMs;

    function finish(result) {
      if (settled) return;
      settled = true;
      clearInterval(pollId);
      activeWaiters.delete(cleanup);
      try { unsub?.(); } catch {}
      resolve(result);
    }
    function cleanup() {
      finish({ ok: false, error: "Cancelled" });
    }
    activeWaiters.add(cleanup);

    function check() {
      if (disposed || settled) return;
      if (Date.now() > deadline) {
        finish({ ok: false, error: "Timed out waiting for summary dossier" });
        return;
      }

      const proj = getQuietProjection(environmentId, threadId);
      const isActiveRun = !!(
        proj?.activeRun ||
        proj?.thread?.runtime?.activeRunId ||
        (Array.isArray(proj?.runs) && proj.runs.some((r) => r && ACTIVE_RUN_STATUSES.has(String(r.status || "").toLowerCase())))
      );
      if (isActiveRun) sawRunning = true;

      let snap = null;
      try {
        const atomFn = host.t3?.atoms?.threadState;
        if (typeof atomFn === "function") {
          snap = extractOptionData(host.t3.get(atomFn(environmentId, threadId)));
        }
      } catch {}

      const msgs = Array.isArray(snap?.messages) ? snap.messages : [];
      let candidate = null;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || m.role !== "assistant") continue;
        if (m.id && prevAssistantIds.has(m.id)) continue;
        const txt = getMessageText(m).trim();
        if (txt.length > 0) {
          candidate = { msg: m, text: txt };
          break;
        }
      }

      const latestRun = proj?.thread?.latestRun;
      const latestCompletedMs = latestRun?.completedAt ? Date.parse(String(latestRun.completedAt)) : 0;
      const latestFailed =
        !isActiveRun &&
        sawRunning &&
        latestCompletedMs >= sentAtMs - 2000 &&
        (latestRun?.status === "failed" || latestRun?.status === "interrupted" || latestRun?.status === "cancelled");

      if (latestFailed && !candidate) {
        finish({ ok: false, error: `Summary run ${latestRun.status}`, snapshot: snap });
        return;
      }

      if (candidate && !isActiveRun) {
        const streaming = candidate.msg.streaming === true || candidate.msg.status === "streaming";
        if (!streaming && (sawRunning || Date.now() - sentAtMs >= 1500)) {
          finish({ ok: true, text: candidate.text.slice(0, MAX_DOSSIER_CHARS), snapshot: snap });
          return;
        }
      }
    }

    try {
      const atomFn = host.t3?.atoms?.threadState;
      if (typeof atomFn === "function") {
        unsub = host.t3.subscribe(atomFn(environmentId, threadId), check);
      }
    } catch {}
    pollId = setInterval(check, 600);
    check();
  });
}

// ---------- Nested Threads (t3x-thread-groups) Live + Persistent Migration ----------

async function migrateNestedThreadsMembership(oldKey, newKey) {
  if (!state.prefs.preserveNestedThreads || !oldKey || !newKey || oldKey === newKey) return false;

  // 1. Live in-memory handoff directly to Nested Threads (instant UI + IndexedDB + linked-device sync!)
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      const detail = { oldKey, newKey, handled: false, migrated: false };
      const ev = typeof CustomEvent === "function"
        ? new CustomEvent("t3x-thread-groups:migrate-thread", { detail })
        : { type: "t3x-thread-groups:migrate-thread", detail };
      window.dispatchEvent(ev);
      if (detail.handled) return !!detail.migrated;
    }
  } catch (err) {
    console.warn("[t3x-context-carbon-copy] Live Nested Threads event failed, falling back to IndexedDB:", err?.message ?? err);
  }

  // 2. Fallback: update Nested Threads IndexedDB store directly if extension wasn't mounted in memory
  if (typeof indexedDB === "undefined") return false;
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("t3x", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!db.objectStoreNames.contains("kv")) return false;

    const readKey = (k) =>
      new Promise((resolve) => {
        const tx = db.transaction("kv", "readonly");
        const req = tx.objectStore("kv").get(k);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(undefined);
      });

    const writeEntries = (pairs) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction("kv", "readwrite");
        const store = tx.objectStore("kv");
        for (const [k, v] of pairs) store.put(v, k);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });

    const parentsKey = "ext:t3x-thread-groups:parents";
    const orderKey = "ext:t3x-thread-groups:order";
    const expandedKey = "ext:t3x-thread-groups:expanded";
    const syncDocKey = "ext:t3x-thread-groups:syncDoc";

    const [parents, order, expanded, syncDoc] = await Promise.all([
      readKey(parentsKey),
      readKey(orderKey),
      readKey(expandedKey),
      readKey(syncDocKey),
    ]);

    if (!parents || typeof parents !== "object") return false;

    let changed = false;
    const nextParents = { ...parents };
    if (nextParents[oldKey]) {
      nextParents[newKey] = nextParents[oldKey];
      delete nextParents[oldKey];
      changed = true;
    }
    for (const [c, p] of Object.entries(nextParents)) {
      if (p === oldKey) {
        nextParents[c] = newKey;
        changed = true;
      }
    }
    if (!changed) return false;

    const nextOrder = order && typeof order === "object" ? { ...order } : {};
    if (Array.isArray(nextOrder[oldKey])) {
      nextOrder[newKey] = nextOrder[oldKey].map((x) => (x === oldKey ? newKey : x));
      delete nextOrder[oldKey];
    }
    for (const [pk, arr] of Object.entries(nextOrder)) {
      if (Array.isArray(arr) && arr.includes(oldKey)) {
        nextOrder[pk] = arr.map((x) => (x === oldKey ? newKey : x));
      }
    }

    const nextExpanded = expanded && typeof expanded === "object" ? { ...expanded } : {};
    if (Object.prototype.hasOwnProperty.call(nextExpanded, oldKey)) {
      nextExpanded[newKey] = nextExpanded[oldKey];
      delete nextExpanded[oldKey];
    }

    const pairs = [
      [parentsKey, nextParents],
      [orderKey, nextOrder],
      [expandedKey, nextExpanded],
    ];

    if (syncDoc && typeof syncDoc === "object") {
      const now = Date.now();
      const nextDoc = JSON.parse(JSON.stringify(syncDoc));
      nextDoc.updatedAt = Math.max(now, (nextDoc.updatedAt || 0) + 1);
      nextDoc.parents = nextDoc.parents || {};
      nextDoc.order = nextDoc.order || {};
      nextDoc.expanded = nextDoc.expanded || {};
      if (nextDoc.parents[oldKey]?.parent) {
        const p = nextDoc.parents[oldKey].parent;
        nextDoc.parents[oldKey] = { parent: null, updatedAt: nextDoc.updatedAt };
        nextDoc.parents[newKey] = { parent: p, updatedAt: nextDoc.updatedAt };
      }
      for (const [c, entry] of Object.entries(nextDoc.parents)) {
        if (entry?.parent === oldKey) {
          nextDoc.parents[c] = { parent: newKey, updatedAt: nextDoc.updatedAt };
        }
      }
      if (nextOrder[newKey]) {
        nextDoc.order[newKey] = { list: nextOrder[newKey], updatedAt: nextDoc.updatedAt };
      }
      if (Object.prototype.hasOwnProperty.call(nextExpanded, newKey)) {
        nextDoc.expanded[newKey] = { value: !!nextExpanded[newKey], updatedAt: nextDoc.updatedAt };
      }
      pairs.push([syncDocKey, nextDoc]);
    }

    await writeEntries(pairs);
    return true;
  } catch (err) {
    console.warn("[t3x-context-carbon-copy] Nested Threads migration skipped:", err?.message ?? err);
    return false;
  }
}

// ---------- Core Carbon Copy Orchestrator ----------

function setJob(threadKey, info) {
  if (!info) state.jobs.delete(threadKey);
  else state.jobs.set(threadKey, info);
  notifyUi();
}

function resolveModelSelection(meta, liveThread) {
  const fromProj = meta?.modelSelection;
  if (fromProj?.instanceId && fromProj?.model) return fromProj;
  const instanceId = liveThread?.instanceId || meta?.providerInstanceId || null;
  let model = liveThread?.model || null;
  if (!model || !instanceId) {
    try {
      const providers = host.agent.providers?.() ?? [];
      const match = providers.find((p) => p.instanceId === instanceId) || providers.find((p) => p.enabled);
      const def = match?.models?.find((m) => m.isDefault) || match?.models?.[0];
      return {
        instanceId: instanceId || match?.instanceId || null,
        model: model || def?.id || null,
      };
    } catch {}
  }
  return { instanceId, model };
}

async function runCarbonCopyReplacement({
  environmentId,
  threadId,
  liveThread,
  overlayCtx,
  usedPct,
  manual = false,
  fallbackSend = null,
}) {
  const oldKey = makeThreadKey(environmentId, threadId);
  if (disposed || !oldKey) return { ok: false, error: "Invalid thread" };

  if (state.jobs.has(oldKey)) return { ok: false, error: "Already in progress" };
  if (!manual && isChatDisabled(oldKey)) return { ok: false, error: "Disabled for this chat" };
  if (!manual && state.replacedBy[oldKey]) return { ok: false, error: "Already replaced" };

  // Strict idle safety guard — NEVER runs while working or mid-task!
  const quietProj = getQuietProjection(environmentId, threadId);
  const busyReasons = getBusyReasons({
    working: overlayCtx?.working,
    awaiting: overlayCtx?.awaiting,
    compacting: overlayCtx?.compacting,
    runStatus: overlayCtx?.runStatus,
    subagents: overlayCtx?.subagents,
    liveThread,
    quietProjection: quietProj,
    jobActive: false,
  });
  if (busyReasons.length > 0) {
    return { ok: false, error: `Cannot replace while busy: ${busyReasons[0]}` };
  }

  const bridge = await getT3Bridge();
  const projThread = quietProj?.thread || null;
  const title = projThread?.title || liveThread?.title || "Untitled";
  const projectId = projThread?.projectId ?? liveThread?.projectId ?? null;
  const modelSelection = resolveModelSelection(projThread, liveThread);
  const runtimeMode = projThread?.runtimeMode || liveThread?.runtimeMode || "auto";
  const interactionMode = projThread?.interactionMode || liveThread?.interactionMode || "default";
  const branch = projThread?.branch ?? liveThread?.branch ?? null;
  const worktreePath = projThread?.worktreePath ?? null;
  const wasPinned = !!(projThread?.pinnedAt || liveThread?.pinned);
  const pinOrderKey = projThread?.pinOrderKey ?? liveThread?.pinOrderKey ?? null;

  if (!modelSelection?.instanceId || !modelSelection?.model) {
    setJob(oldKey, { phase: "error", message: "No model configured on this thread.", startedAt: Date.now() });
    return { ok: false, error: "No model configured on this thread" };
  }
  if (!projectId) {
    setJob(oldKey, { phase: "error", message: "Thread has no project ID yet.", startedAt: Date.now() });
    return { ok: false, error: "Thread has no project ID" };
  }

  const meta = {
    environmentId,
    threadId,
    title,
    projectId,
    modelSelection,
    runtimeMode,
    interactionMode,
    branch,
    worktreePath,
    wasPinned,
    pinOrderKey,
  };

  setJob(oldKey, {
    phase: "summarizing",
    message: "Step 1/2: Asking outgoing thread for exhaustive continuity dossier…",
    startedAt: Date.now(),
  });

  try {
    const preSnap = await readThreadSnapshotOnce(environmentId, threadId, 3000);
    const prevAssistantIds = new Set(
      (preSnap?.messages || []).filter((m) => m?.role === "assistant" && m?.id).map((m) => m.id),
    );

    const summaryPrompt = buildExhaustiveSummaryPrompt(meta);
    const sentAtMs = Date.now();

    if (bridge) {
      const sumExit = await bridge.runCommand(
        bridge.registry,
        bridge.threadCommands.startTurn,
        {
          environmentId,
          input: {
            threadId,
            message: {
              messageId: crypto.randomUUID(),
              role: "user",
              text: summaryPrompt,
              attachments: [],
            },
            modelSelection,
            runtimeMode,
            interactionMode,
            dispatchMode: "queue",
            createdAt: new Date(sentAtMs).toISOString(),
          },
        },
        { label: "context-carbon-copy:summarize", reportFailure: false },
      );
      if (sumExit?._tag === "Failure") {
        throw new Error("T3 rejected the summary prompt on the outgoing thread.");
      }
    } else if (typeof fallbackSend === "function") {
      await fallbackSend({ target: { threadId }, model: modelSelection.model, text: summaryPrompt });
    } else {
      throw new Error("T3 thread command bridge unavailable.");
    }

    const replyRes = await waitForSummaryReply(environmentId, threadId, prevAssistantIds, sentAtMs, SUMMARY_TIMEOUT_MS);
    if (disposed) return { ok: false, error: "Extension disabled" };

    let dossier = replyRes.ok && replyRes.text ? replyRes.text : "";
    if (dossier.length < 80) {
      try {
        const rep = await host.agent.replies?.([{ environmentId, threadId }]);
        if (rep?.[threadId]?.text && rep[threadId].text.length > dossier.length) {
          dossier = rep[threadId].text;
        }
      } catch {}
    }
    if (dossier.length < 80) {
      dossier = buildFallbackTranscriptDossier(meta, replyRes.snapshot || preSnap);
    }

    setJob(oldKey, {
      phase: "creating",
      message: "Step 2/2: Creating fresh carbon copy & bringing it up to speed…",
      startedAt: Date.now(),
    });

    const requireAddr = !!state.prefs.requireAddressBeforeWork;
    const bootstrapPrompt = buildCarbonCopyBootstrapPrompt({
      meta,
      dossier,
      usedPct,
      requireAddressBeforeWork: requireAddr,
    });

    let newThreadId = crypto.randomUUID();
    const createdAtIso = new Date().toISOString();

    if (bridge) {
      const createExit = await bridge.runCommand(
        bridge.registry,
        bridge.threadCommands.startTurn,
        {
          environmentId,
          input: {
            threadId: newThreadId,
            message: {
              messageId: crypto.randomUUID(),
              role: "user",
              text: bootstrapPrompt,
              attachments: [],
            },
            modelSelection,
            runtimeMode,
            interactionMode,
            // Omit titleSeed so T3 preserves our exact carbon-copy title
            bootstrap: {
              createThread: {
                projectId,
                title,
                modelSelection,
                runtimeMode,
                interactionMode,
                branch,
                worktreePath,
                createdAt: createdAtIso,
              },
            },
            createdAt: createdAtIso,
          },
        },
        { label: "context-carbon-copy:create-copy", reportFailure: false },
      );
      if (createExit?._tag === "Failure") {
        throw new Error("Could not create the fresh carbon copy thread.");
      }
    } else if (typeof fallbackSend === "function") {
      const created = await fallbackSend({
        target: { newThread: { projectId, title } },
        instanceId: modelSelection.instanceId,
        model: modelSelection.model,
        runtimeMode,
        text: bootstrapPrompt,
      });
      if (created?.threadId) newThreadId = created.threadId;
    }

    const newKey = makeThreadKey(environmentId, newThreadId);

    // 1. Migrate Nested Threads membership IMMEDIATELY (BEFORE archiving old thread so it NEVER unnests!)
    await migrateNestedThreadsMembership(oldKey, newKey);

    // 2. Mirror pin status on fresh copy
    if (bridge && wasPinned && bridge.threadCommands.pin) {
      try {
        await bridge.runCommand(
          bridge.registry,
          bridge.threadCommands.pin,
          {
            environmentId,
            input: { threadId: newThreadId, ...(pinOrderKey ? { orderKey: pinOrderKey } : {}) },
          },
          { label: "context-carbon-copy:pin-copy", reportFailure: false },
        );
      } catch {}
    }

    // 3. Cleanly retire old thread per user preference
    if (bridge) {
      if (state.prefs.renameOldThread && bridge.threadCommands.updateMetadata) {
        try {
          await bridge.runCommand(
            bridge.registry,
            bridge.threadCommands.updateMetadata,
            { environmentId, input: { threadId, title: `${title} (Pre-Handoff)` } },
            { label: "context-carbon-copy:rename-old", reportFailure: false },
          );
        } catch {}
      }
      if (state.prefs.oldThreadDisposition === "archive" && bridge.threadCommands.archive) {
        try {
          await bridge.runCommand(
            bridge.registry,
            bridge.threadCommands.archive,
            { environmentId, input: { threadId } },
            { label: "context-carbon-copy:archive-old", reportFailure: false },
          );
        } catch {}
      } else if (state.prefs.oldThreadDisposition === "settle" && bridge.threadCommands.settle) {
        try {
          await bridge.runCommand(
            bridge.registry,
            bridge.threadCommands.settle,
            { environmentId, input: { threadId } },
            { label: "context-carbon-copy:settle-old", reportFailure: false },
          );
        } catch {}
      }
    }

    const record = {
      oldKey,
      newKey,
      title,
      environmentId,
      oldThreadId: threadId,
      newThreadId,
      createdAt: Date.now(),
      oldUsedPct: Number.isFinite(usedPct) ? Math.round(usedPct) : null,
      requireAddress: requireAddr,
      addressed: !requireAddr,
      initialUserMsgCount: 1,
    };
    saveHandoffRecord(record);
    setJob(oldKey, null);

    if (state.prefs.autoSwitchToNewThread) {
      try {
        host.agent.open({ environmentId, threadId: newThreadId });
      } catch {}
    }

    if (state.prefs.notifyOnComplete && host.system?.notify) {
      try {
        await host.system.notify({
          title: `Fresh Carbon Copy ready: ${title}`,
          body: requireAddr
            ? `Up to speed from ${record.oldUsedPct ?? "high"}% context. Standing by until you address it.`
            : `Up to speed from ${record.oldUsedPct ?? "high"}% context and ready to continue.`,
          onClick: () => {
            try { host.agent.open({ environmentId, threadId: newThreadId }); } catch {}
          },
        });
      } catch {}
    }

    return { ok: true, newKey, newThreadId, record };
  } catch (err) {
    const msg = String(err?.message ?? err ?? "Carbon Copy handoff failed");
    console.error("[t3x-context-carbon-copy] Replacement failed:", err);
    setJob(oldKey, { phase: "error", message: msg, startedAt: Date.now() });
    return { ok: false, error: msg };
  }
}

async function sendGoAheadToFreshCopy(rec, fallbackSend) {
  markHandoffAddressed(rec.newKey);
  const text = "You've been addressed—go ahead and start working on the pending task(s) from the continuity dossier.";
  try {
    const bridge = await getT3Bridge();
    const proj = getQuietProjection(rec.environmentId, rec.newThreadId);
    const live = proj?.thread;
    const ms = resolveModelSelection(live, null);
    if (bridge && ms?.instanceId && ms?.model) {
      await bridge.runCommand(
        bridge.registry,
        bridge.threadCommands.startTurn,
        {
          environmentId: rec.environmentId,
          input: {
            threadId: rec.newThreadId,
            message: {
              messageId: crypto.randomUUID(),
              role: "user",
              text,
              attachments: [],
            },
            modelSelection: ms,
            runtimeMode: live?.runtimeMode || "auto",
            interactionMode: live?.interactionMode || "default",
            dispatchMode: "queue",
            createdAt: new Date().toISOString(),
          },
        },
        { label: "context-carbon-copy:go-ahead", reportFailure: false },
      );
      return;
    }
    if (typeof fallbackSend === "function" && ms?.model) {
      await fallbackSend({ target: { threadId: rec.newThreadId }, model: ms.model, text });
    }
  } catch (err) {
    console.error("[t3x-context-carbon-copy] Failed sending go-ahead:", err);
  }
}

// ---------- Sidebar Right-Click Menu (Per-Chat Toggle + Manual Copy) ----------

function looksLikeThreadMenu(items) {
  if (!Array.isArray(items) || items.length === 0) return false;
  const ids = new Set(items.map((it) => it?.id));
  return ids.has("rename") || ids.has("pin") || ids.has("unpin") || ids.has("settle") || ids.has("unsettle") || ids.has("delete");
}

function buildContextMenuItemsForThread(threadKey) {
  const parsed = parseThreadKey(threadKey);
  if (!parsed) return [];
  const live = state.threadsByKey.get(threadKey) || null;
  const quiet = getQuietProjection(parsed.environmentId, parsed.threadId);
  const busy = getBusyReasons({ liveThread: live, quietProjection: quiet, jobActive: state.jobs.has(threadKey) }).length > 0;
  const enabled = !isChatDisabled(threadKey);

  return sanitizeMenuItems([
    {
      id: `t3x-ccc:toggle-chat:${threadKey}`,
      label: "Auto Carbon Copy for this chat",
      icon: "refresh-cw",
      checked: enabled,
      separatorBefore: true,
    },
    {
      id: `t3x-ccc:copy-now:${threadKey}`,
      label: busy ? "Carbon Copy (waiting: thread is busy)" : "Carbon Copy: fresh copy now",
      icon: "copy",
      disabled: busy,
    },
  ]);
}

function onContextMenuCapture(e) {
  if (disposed) return;
  const li = e.target?.closest?.("li[data-thread-item]");
  if (!li) return;
  const raw = li.dataset?.threadItem;
  if (!raw) return;
  lastRightClick = { key: raw, at: Date.now() };
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("contextmenu", onContextMenuCapture, true);
}

(async function hookNativeContextMenu() {
  try {
    const rt = await discoverT3Runtime();
    if (disposed) return;
    const api = rt?.nativeApi || null;
    if (!api?.contextMenu || typeof api.contextMenu.show !== "function") return;
    const origShow = api.contextMenu.show;
    const wrappedShow = async function (items, position, extra) {
      let finalItems = items;
      let augmented = false;
      try {
        if (!disposed && lastRightClick.key && Date.now() - lastRightClick.at < 900 && looksLikeThreadMenu(items)) {
          const key = lastRightClick.key;
          lastRightClick = { key: null, at: 0 };
          const extraItems = buildContextMenuItemsForThread(key);
          if (extraItems.length > 0) {
            finalItems = [...items, ...extraItems];
            augmented = true;
          }
        }
      } catch {
        finalItems = items;
        augmented = false;
      }

      let chosen;
      try {
        chosen = await origShow.call(this, finalItems, position, extra);
      } catch (err) {
        if (augmented) return origShow.call(this, items, position, extra);
        throw err;
      }

      if (typeof chosen === "string" && chosen.startsWith("t3x-ccc:")) {
        if (chosen.startsWith("t3x-ccc:toggle-chat:")) {
          const key = chosen.slice("t3x-ccc:toggle-chat:".length);
          const live = state.threadsByKey.get(key);
          setChatDisabled(key, !isChatDisabled(key), live?.title || "");
        } else if (chosen.startsWith("t3x-ccc:copy-now:")) {
          const key = chosen.slice("t3x-ccc:copy-now:".length);
          const parsed = parseThreadKey(key);
          if (parsed) {
            const live = state.threadsByKey.get(key) || null;
            runCarbonCopyReplacement({
              environmentId: parsed.environmentId,
              threadId: parsed.threadId,
              liveThread: live,
              overlayCtx: {},
              usedPct: null,
              manual: true,
            });
          }
        }
        return null;
      }
      return chosen;
    };
    api.contextMenu.show = wrappedShow;
    restoreNativeContextMenu = () => {
      if (api.contextMenu.show === wrappedShow) api.contextMenu.show = origShow;
    };
  } catch (err) {
    console.warn("[t3x-context-carbon-copy] Context menu hook skipped:", err?.message ?? err);
  }
})();

// ---------- Chat Overlay UI & Auto-Trigger Controller ----------

function ChatCarbonCopyOverlay(props) {
  const {
    threadKey,
    environmentId,
    working,
    awaiting,
    compacting,
    runStatus,
    subagents,
    context,
    embedded,
  } = props;

  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const fn = () => setTick((n) => n + 1);
    uiListeners.add(fn);
    return () => uiListeners.delete(fn);
  }, []);

  const threads = host.agent.useThreads({ allEnvironments: true });
  const send = host.agent.useSend();

  // Keep live thread lookup map fresh for Settings & context menu
  React.useEffect(() => {
    if (embedded) return;
    const map = new Map();
    for (const t of threads) map.set(makeThreadKey(t.environmentId, t.threadId), t);
    state.threadsByKey = map;
  }, [threads, embedded]);

  const parsed = React.useMemo(() => {
    const p = parseThreadKey(threadKey);
    if (p) return p;
    const envFallback = typeof environmentId === "string" ? environmentId : host.chat?.last?.()?.environmentId;
    if (typeof envFallback === "string" && typeof threadKey === "string" && threadKey) {
      return { environmentId: envFallback, threadId: threadKey };
    }
    return null;
  }, [threadKey, environmentId]);

  const canonicalKey = parsed ? makeThreadKey(parsed.environmentId, parsed.threadId) : "";
  const liveThread = React.useMemo(
    () => (parsed ? threads.find((t) => t.environmentId === parsed.environmentId && t.threadId === parsed.threadId) || null : null),
    [threads, parsed],
  );

  // Track live compacting transitions (true -> false) + read snapshot compaction count
  const [snapCompacts, setSnapCompacts] = React.useState(0);
  React.useEffect(() => {
    if (embedded || !canonicalKey) return;
    const prev = prevCompactingByKey.get(canonicalKey) === true;
    if (prev && !compacting) {
      recordCompletedCompaction(canonicalKey);
    }
    prevCompactingByKey.set(canonicalKey, !!compacting);
  }, [embedded, canonicalKey, compacting]);

  React.useEffect(() => {
    if (embedded || !parsed || !canonicalKey) return;
    const atomFn = host.t3?.atoms?.threadState;
    if (typeof atomFn !== "function") return;
    const atom = atomFn(parsed.environmentId, parsed.threadId);
    const syncSnap = () => {
      const snap = extractOptionData(host.t3.get(atom));
      if (!snap) return;
      const n = countCompletedCompactionsFromSnapshot(snap);
      if (n > 0) recordCompletedCompaction(canonicalKey, n);
      setSnapCompacts(n);
    };
    const unsub = host.t3.subscribe(atom, syncSnap);
    syncSnap();
    return () => { try { unsub?.(); } catch {} };
  }, [embedded, parsed?.environmentId, parsed?.threadId, canonicalKey]);

  const prefs = state.prefs;
  const completedCompacts = Math.max(snapCompacts, state.compactionCounts[canonicalKey] || 0);
  const metrics = computeContextMetrics(context, prefs, completedCompacts);
  const quietProj = parsed ? getQuietProjection(parsed.environmentId, parsed.threadId) : null;
  const activeJob = canonicalKey ? state.jobs.get(canonicalKey) || null : null;
  const handoffRec = canonicalKey ? state.handoffs[canonicalKey] || null : null;
  const alreadyReplaced = !!(canonicalKey && state.replacedBy[canonicalKey]);
  const chatDisabled = isChatDisabled(canonicalKey);

  const busyReasons = getBusyReasons({
    working,
    awaiting,
    compacting,
    runStatus,
    subagents,
    liveThread,
    quietProjection: quietProj,
    jobActive: !!(activeJob && activeJob.phase !== "error"),
  });
  const isBusy = busyReasons.length > 0;

  // Auto-detect when the user directly addresses a fresh carbon copy (sends any new user message)
  React.useEffect(() => {
    if (embedded || !parsed || !handoffRec || handoffRec.addressed) return;
    const atomFn = host.t3?.atoms?.threadState;
    if (typeof atomFn !== "function") return;
    const atom = atomFn(parsed.environmentId, parsed.threadId);
    const checkAddressed = () => {
      const snap = extractOptionData(host.t3.get(atom));
      const userCount = (snap?.messages || []).filter((m) => m?.role === "user").length;
      if (userCount > (handoffRec.initialUserMsgCount || 1)) {
        markHandoffAddressed(handoffRec.newKey);
      }
    };
    const unsub = host.t3.subscribe(atom, checkAddressed);
    checkAddressed();
    return () => { try { unsub?.(); } catch {} };
  }, [embedded, parsed?.environmentId, parsed?.threadId, handoffRec?.newKey, handoffRec?.addressed]);

  // Idle-safe Auto-Trigger controller: NEVER fires while busy, disabled for chat, or before compaction quota met!
  React.useEffect(() => {
    if (embedded || disposed || !parsed || !canonicalKey) return;
    const prevTimer = idleTimers.get(canonicalKey);
    if (prevTimer) {
      clearTimeout(prevTimer);
      idleTimers.delete(canonicalKey);
    }

    if (
      !prefs.autoTrigger ||
      chatDisabled ||
      !metrics.shouldTrigger ||
      isBusy ||
      alreadyReplaced ||
      state.snoozedKeys.has(canonicalKey) ||
      activeJob?.phase === "error"
    ) {
      return;
    }

    const delayMs = Math.max(1000, Number(prefs.idleCooldownSeconds || 4) * 1000);
    const id = setTimeout(() => {
      idleTimers.delete(canonicalKey);
      if (disposed || !state.prefs.autoTrigger || isChatDisabled(canonicalKey) || state.snoozedKeys.has(canonicalKey)) return;
      runCarbonCopyReplacement({
        environmentId: parsed.environmentId,
        threadId: parsed.threadId,
        liveThread,
        overlayCtx: { working, awaiting, compacting, runStatus, subagents },
        usedPct: metrics.usedPct,
        manual: false,
        fallbackSend: send,
      });
    }, delayMs);
    idleTimers.set(canonicalKey, id);

    return () => {
      clearTimeout(id);
      if (idleTimers.get(canonicalKey) === id) idleTimers.delete(canonicalKey);
    };
  }, [
    embedded,
    canonicalKey,
    prefs.autoTrigger,
    prefs.idleCooldownSeconds,
    chatDisabled,
    metrics.shouldTrigger,
    metrics.usedPct,
    isBusy,
    alreadyReplaced,
    activeJob?.phase,
    liveThread,
    working,
    awaiting,
    compacting,
    runStatus,
    subagents,
    send,
  ]);

  if (embedded || !parsed) return null;

  const triggerManual = () => {
    if (isBusy) return;
    state.snoozedKeys.delete(canonicalKey);
    if (activeJob?.phase === "error") setJob(canonicalKey, null);
    runCarbonCopyReplacement({
      environmentId: parsed.environmentId,
      threadId: parsed.threadId,
      liveThread,
      overlayCtx: { working, awaiting, compacting, runStatus, subagents },
      usedPct: metrics.usedPct,
      manual: true,
      fallbackSend: send,
    });
  };

  const bars = [];

  // 1. Fresh Carbon Copy "Must Be Addressed Before Working" Hold Banner
  if (handoffRec && handoffRec.requireAddress && !handoffRec.addressed) {
    bars.push(
      h(
        "div",
        { key: "hold", className: "t3x-ccc-bar", "data-tone": "hold" },
        h(
          "div",
          { className: "t3x-ccc-left" },
          h("span", { className: "t3x-ccc-dot" }),
          h(
            "div",
            { className: "t3x-ccc-text" },
            h("div", { className: "t3x-ccc-title" }, "Fresh Carbon Copy Ready · Must be addressed before working"),
            h(
              "div",
              { className: "t3x-ccc-sub" },
              `Fully briefed from "${handoffRec.title}"${handoffRec.oldUsedPct != null ? ` (was ${handoffRec.oldUsedPct}% context)` : ""}. Standing by until you reply or click Go Ahead.`,
            ),
          ),
        ),
        h(
          "div",
          { className: "t3x-ccc-actions" },
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              "data-variant": "primary",
              disabled: isBusy,
              title: isBusy ? "Wait for initial readiness reply to finish" : "Address the fresh copy and tell it to resume pending work",
              onClick: () => sendGoAheadToFreshCopy(handoffRec, send),
            },
            "Go Ahead & Resume",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              onClick: () => markHandoffAddressed(handoffRec.newKey),
            },
            "Mark Addressed",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              "data-variant": "ghost",
              onClick: () => {
                try { host.agent.open({ environmentId: handoffRec.environmentId, threadId: handoffRec.oldThreadId }); } catch {}
              },
            },
            "View Original",
          ),
        ),
      ),
    );
  }

  // 2. Active Replacement Progress or Error Banner
  if (activeJob) {
    const isErr = activeJob.phase === "error";
    bars.push(
      h(
        "div",
        { key: "job", className: "t3x-ccc-bar", "data-tone": isErr ? "error" : "info" },
        h(
          "div",
          { className: "t3x-ccc-left" },
          h("span", { className: "t3x-ccc-dot" }),
          h(
            "div",
            { className: "t3x-ccc-text" },
            h("div", { className: "t3x-ccc-title" }, isErr ? "Carbon Copy handoff failed" : "Creating Fresh Carbon Copy…"),
            h("div", { className: "t3x-ccc-sub" }, activeJob.message),
          ),
        ),
        isErr
          ? h(
              "div",
              { className: "t3x-ccc-actions" },
              h(
                "button",
                { type: "button", className: "t3x-ccc-btn", disabled: isBusy, onClick: triggerManual },
                "Retry",
              ),
              h(
                "button",
                { type: "button", className: "t3x-ccc-btn", "data-variant": "ghost", onClick: () => setJob(canonicalKey, null) },
                "Dismiss",
              ),
            )
          : null,
      ),
    );
  } else if (metrics.shouldTrigger && !chatDisabled && !alreadyReplaced && !state.snoozedKeys.has(canonicalKey)) {
    // 3. Approaching Compaction Banner (shows waiting-for-idle lock when working + 1-click Disable for this chat!)
    const pctLabel = `${Math.round(metrics.usedPct)}%`;
    const compactNote = metrics.allowedCompacts > 0
      ? ` (compacts: ${metrics.compactsDone}/${metrics.allowedCompacts})`
      : "";
    const subText = isBusy
      ? `Blocked while task is active (${busyReasons[0]}). Will replace automatically once idle.`
      : prefs.autoTrigger
        ? `Auto-replacing with a fresh carbon copy in ${prefs.idleCooldownSeconds}s while idle…`
        : `Thread is idle and ready to be replaced with a fresh carbon copy before compaction (${Math.round(metrics.compactPct)}%).`;

    bars.push(
      h(
        "div",
        { key: "warn", className: "t3x-ccc-bar", "data-tone": "warning" },
        h(
          "div",
          { className: "t3x-ccc-left" },
          h("span", { className: "t3x-ccc-dot" }),
          h(
            "div",
            { className: "t3x-ccc-text" },
            h(
              "div",
              { className: "t3x-ccc-title" },
              `Context at ${pctLabel}${compactNote} · ${isBusy ? "Waiting for task to finish" : "Approaching compaction"}`,
            ),
            h("div", { className: "t3x-ccc-sub" }, subText),
          ),
        ),
        h(
          "div",
          { className: "t3x-ccc-actions" },
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              "data-variant": "primary",
              disabled: isBusy,
              title: isBusy ? `Disabled while busy: ${busyReasons[0]}` : "Generate exhaustive summary and replace with fresh carbon copy now",
              onClick: triggerManual,
            },
            isBusy ? "Waiting (Busy)" : "Fresh Copy Now",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              title: "Disable Auto Carbon Copy for this specific chat",
              onClick: () => setChatDisabled(canonicalKey, true, liveThread?.title || ""),
            },
            "Disable for chat",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-btn",
              "data-variant": "ghost",
              onClick: () => {
                state.snoozedKeys.add(canonicalKey);
                notifyUi();
              },
            },
            "Skip",
          ),
        ),
      ),
    );
  } else if (metrics.available && (prefs.alwaysShowMeter || metrics.nearCompact) && !alreadyReplaced) {
    // 4. Compact context meter chip (shows per-chat toggle + compact count progress!)
    const tok = metrics.usedTokens != null && metrics.maxTokens != null
      ? ` (${formatTokens(metrics.usedTokens)} / ${formatTokens(metrics.maxTokens)})`
      : "";
    const statusChunk = chatDisabled
      ? "Auto-Copy OFF for this chat"
      : !metrics.compactionQuotaMet
        ? `Compacts ${metrics.compactsDone}/${metrics.allowedCompacts} · replaces before #${metrics.allowedCompacts + 1}`
        : `triggers at ${Math.round(metrics.triggerPct)}%`;

    bars.push(
      h(
        "div",
        { key: "chip", className: "t3x-ccc-chip-row" },
        h(
          "div",
          { className: "t3x-ccc-chip" },
          h("span", null, `Context ${Math.round(metrics.usedPct)}%${tok} · ${statusChunk}`),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-chip-btn",
              onClick: () => setChatDisabled(canonicalKey, !chatDisabled, liveThread?.title || ""),
              title: chatDisabled ? "Re-enable Auto Carbon Copy for this chat" : "Disable Auto Carbon Copy for this chat",
            },
            chatDisabled ? "Enable" : "Mute chat",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ccc-chip-btn",
              disabled: isBusy,
              title: isBusy ? `Disabled while working: ${busyReasons[0]}` : "Summarize and replace with a fresh carbon copy now",
              onClick: triggerManual,
            },
            isBusy ? "Busy" : "Fresh Copy",
          ),
        ),
      ),
    );
  }

  if (bars.length === 0) return null;
  return h("div", { className: "t3x-ccc-wrap" }, bars);
}

host.register("chat.overlay", ChatCarbonCopyOverlay);

// ---------- Native Settings Panel ----------

function SelectRow({ ui, title, description, value, options, onChange }) {
  const { Row, Select, SelectTrigger, SelectValue, SelectPopup, SelectItem, Button } = ui;
  const current = options.find((o) => String(o.value) === String(value)) || options[0];
  return h(
    Row,
    { title, description },
    Select && SelectTrigger && SelectValue && SelectPopup && SelectItem
      ? h(
          Select,
          { value: String(value), onValueChange: onChange },
          h(
            SelectTrigger,
            { size: "sm", className: "w-52", "aria-label": title },
            h(SelectValue, null, current.label),
          ),
          h(
            SelectPopup,
            { align: "end", alignItemWithTrigger: false },
            options.map((opt) => h(SelectItem, { key: String(opt.value), value: String(opt.value) }, opt.label)),
          ),
        )
      : h(
          Button,
          {
            size: "sm",
            variant: "outline",
            onClick: () => {
              const idx = options.findIndex((o) => String(o.value) === String(value));
              onChange(String(options[(idx + 1) % options.length].value));
            },
          },
          current.label,
        ),
  );
}

function SettingsPanel({ ui }) {
  host.useLang();
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    const fn = () => setTick((n) => n + 1);
    uiListeners.add(fn);
    return () => uiListeners.delete(fn);
  }, []);

  const threads = host.agent.useThreads({ allEnvironments: true });
  const prefs = { ...DEFAULT_PREFS, ...host.storage.use("prefs", {}) };
  const handoffs = normalizeMap(host.storage.use("handoffs", {}));
  const disabledMap = normalizeMap(host.storage.use("disabledThreads", {}));
  const history = normalizeArray(host.storage.use("history", []));
  const recentRecords = history.map((k) => handoffs[k]).filter(Boolean);

  // Build active chat list for easy per-chat toggling in Settings
  const activeChats = React.useMemo(() => {
    const seen = new Set();
    const list = [];
    for (const t of threads) {
      if (t.archived || t.child || t.settled) continue;
      const key = makeThreadKey(t.environmentId, t.threadId);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        key,
        environmentId: t.environmentId,
        threadId: t.threadId,
        title: t.title || t.threadId,
        disabled: disabledMap[key]?.disabled === true,
      });
    }
    // Include any disabled chats that aren't currently in the active list
    for (const [key, entry] of Object.entries(disabledMap)) {
      if (entry?.disabled && !seen.has(key)) {
        const p = parseThreadKey(key);
        list.push({
          key,
          environmentId: p?.environmentId || "",
          threadId: p?.threadId || key,
          title: entry.title || p?.threadId || key,
          disabled: true,
        });
      }
    }
    // Show disabled chats first so overrides are immediately visible
    list.sort((a, b) => (a.disabled !== b.disabled ? (a.disabled ? -1 : 1) : a.title.localeCompare(b.title)));
    return list;
  }, [threads, disabledMap]);

  const { Section, Row, Switch, Button } = ui;

  return h(
    React.Fragment,
    null,
    h(
      Section,
      { title: "Automation & Safety" },
      h(
        Row,
        {
          title: "Auto-replace with fresh carbon copy before compaction",
          description: "Automatically generates an exhaustive continuity dossier and swaps in a fresh carbon copy once idle—never interrupts active work or tasks.",
        },
        h(Switch, { checked: !!prefs.autoTrigger, onCheckedChange: (v) => setPref("autoTrigger", v) }),
      ),
      h(SelectRow, {
        ui,
        title: "Compacts allowed before replacing",
        description: "0 (Default): resets and creates a fresh carbon copy right before the 1st compact. Set to 1, 2, 3+ to let T3 compact that many times before replacing.",
        value: Math.max(0, Math.floor(Number(prefs.compactsBeforeReplace ?? 0) || 0)),
        options: [
          { value: 0, label: "0 — Before 1st compact (Default)" },
          { value: 1, label: "1 — After 1 compact (before 2nd)" },
          { value: 2, label: "2 — After 2 compacts (before 3rd)" },
          { value: 3, label: "3 — After 3 compacts (before 4th)" },
          { value: 5, label: "5 — After 5 compacts (before 6th)" },
        ],
        onChange: (v) => setPref("compactsBeforeReplace", Math.max(0, Math.floor(Number(v) || 0))),
      }),
      h(
        Row,
        {
          title: "Require addressing before fresh copy starts working",
          description: "ON: the fresh carbon copy confirms it is 100% up to speed and MUST wait until you address it (or click Go Ahead) before running tools or resuming work. OFF: it may continue pending work right away.",
        },
        h(Switch, { checked: !!prefs.requireAddressBeforeWork, onCheckedChange: (v) => setPref("requireAddressBeforeWork", v) }),
      ),
      h(SelectRow, {
        ui,
        title: "Buffer before auto-compact",
        description: "How far below T3's auto-compact threshold to trigger the clean carbon copy.",
        value: prefs.bufferBeforeCompactPct,
        options: [
          { value: 3, label: "3% before compact" },
          { value: 5, label: "5% before compact (Recommended)" },
          { value: 8, label: "8% before compact" },
          { value: 10, label: "10% before compact" },
          { value: 15, label: "15% before compact" },
        ],
        onChange: (v) => setPref("bufferBeforeCompactPct", Number(v)),
      }),
      h(SelectRow, {
        ui,
        title: "Fallback trigger threshold",
        description: "Context percentage used when a provider does not expose an explicit auto-compact threshold.",
        value: prefs.fallbackThresholdPct,
        options: [
          { value: 70, label: "70% context" },
          { value: 75, label: "75% context" },
          { value: 80, label: "80% context (Default)" },
          { value: 85, label: "85% context" },
        ],
        onChange: (v) => setPref("fallbackThresholdPct", Number(v)),
      }),
      h(SelectRow, {
        ui,
        title: "Idle cooldown before auto-triggering",
        description: "How long a thread must remain completely idle after finishing a task before auto-replacement starts.",
        value: prefs.idleCooldownSeconds,
        options: [
          { value: 2, label: "2 seconds" },
          { value: 4, label: "4 seconds (Default)" },
          { value: 8, label: "8 seconds" },
          { value: 15, label: "15 seconds" },
        ],
        onChange: (v) => setPref("idleCooldownSeconds", Number(v)),
      }),
    ),
    h(
      Section,
      { title: "Carbon Copy Behavior" },
      h(SelectRow, {
        ui,
        title: "Old thread after replacement",
        description: "Choose how to retire the outgoing thread once its fresh carbon copy is up to speed.",
        value: prefs.oldThreadDisposition,
        options: [
          { value: "archive", label: "Archive old thread (Clean swap)" },
          { value: "settle", label: "Settle old thread" },
          { value: "keep", label: "Keep old thread active" },
        ],
        onChange: (v) => setPref("oldThreadDisposition", v),
      }),
      h(
        Row,
        {
          title: "Label old thread with '(Pre-Handoff)'",
          description: "Append '(Pre-Handoff)' to the retired thread's title so you can always tell it apart from the fresh carbon copy.",
        },
        h(Switch, { checked: !!prefs.renameOldThread, onCheckedChange: (v) => setPref("renameOldThread", v) }),
      ),
      h(
        Row,
        {
          title: "Auto-open fresh carbon copy when ready",
          description: "Automatically switch your active chat view to the fresh replacement thread once created.",
        },
        h(Switch, { checked: !!prefs.autoSwitchToNewThread, onCheckedChange: (v) => setPref("autoSwitchToNewThread", v) }),
      ),
      h(
        Row,
        {
          title: "Keep Nested Threads group intact (never unnest)",
          description: "Automatically migrates parent/child nesting links live in Nested Threads before retiring the old thread so nested groups stay completely intact and sync across linked devices.",
        },
        h(Switch, { checked: !!prefs.preserveNestedThreads, onCheckedChange: (v) => setPref("preserveNestedThreads", v) }),
      ),
      h(
        Row,
        {
          title: "Always show compact context meter chip",
          description: "Display a small context % pill with a per-chat toggle and 1-click Fresh Copy button in every thread.",
        },
        h(Switch, { checked: !!prefs.alwaysShowMeter, onCheckedChange: (v) => setPref("alwaysShowMeter", v) }),
      ),
      h(
        Row,
        {
          title: "Desktop notification when fresh copy is ready",
          description: "Notify you when a background carbon copy finishes briefing and is ready to address.",
        },
        h(Switch, { checked: !!prefs.notifyOnComplete, onCheckedChange: (v) => setPref("notifyOnComplete", v) }),
      ),
    ),
    h(
      Section,
      { title: `Per-Chat Controls (${activeChats.filter((c) => c.disabled).length} disabled)` },
      activeChats.length === 0
        ? h(Row, {
            title: "No active chats detected yet",
            description: "You can also right-click any thread in the sidebar and toggle 'Auto Carbon Copy for this chat'.",
          })
        : h(
            "div",
            { className: "t3x-ccc-history" },
            activeChats.slice(0, 40).map((chat) =>
              h(
                "div",
                { key: chat.key, className: "t3x-ccc-history-card" },
                h(
                  "div",
                  { className: "t3x-ccc-history-meta" },
                  h(
                    "div",
                    { className: "t3x-ccc-history-title" },
                    chat.title,
                    chat.disabled
                      ? h("span", { className: "t3x-ccc-badge", "data-status": "muted" }, "Disabled")
                      : null,
                  ),
                  h(
                    "div",
                    { className: "t3x-ccc-history-sub" },
                    chat.disabled
                      ? "Auto Carbon Copy will NOT run on this chat."
                      : "Auto Carbon Copy enabled for this chat.",
                  ),
                ),
                h(Switch, {
                  checked: !chat.disabled,
                  onCheckedChange: (enabled) => setChatDisabled(chat.key, !enabled, chat.title),
                }),
              ),
            ),
          ),
    ),
    h(
      Section,
      { title: `Recent Carbon Copies (${recentRecords.length})` },
      recentRecords.length === 0
        ? h(Row, {
            title: "No carbon copies created yet",
            description: "When a thread reaches your compact setting and becomes idle, its clean handoff will appear here.",
          })
        : h(
            "div",
            { className: "t3x-ccc-history" },
            recentRecords.map((rec) =>
              h(
                "div",
                { key: rec.newKey, className: "t3x-ccc-history-card" },
                h(
                  "div",
                  { className: "t3x-ccc-history-meta" },
                  h(
                    "div",
                    { className: "t3x-ccc-history-title" },
                    rec.title,
                    h(
                      "span",
                      { className: "t3x-ccc-badge", "data-status": rec.addressed ? "done" : "hold" },
                      rec.addressed ? "Addressed" : "Awaiting address",
                    ),
                  ),
                  h(
                    "div",
                    { className: "t3x-ccc-history-sub" },
                    `${rec.oldUsedPct != null ? `Replaced at ${rec.oldUsedPct}% context · ` : ""}${formatRelativeTime(rec.createdAt)}`,
                  ),
                ),
                h(
                  "div",
                  { className: "t3x-ccc-history-actions" },
                  h(
                    Button,
                    {
                      size: "xs",
                      variant: "outline",
                      onClick: () => {
                        try { host.agent.open({ environmentId: rec.environmentId, threadId: rec.newThreadId }); } catch {}
                      },
                    },
                    "Open Fresh",
                  ),
                  h(
                    Button,
                    {
                      size: "xs",
                      variant: "ghost",
                      onClick: () => {
                        try { host.agent.open({ environmentId: rec.environmentId, threadId: rec.oldThreadId }); } catch {}
                      },
                    },
                    "Original",
                  ),
                ),
              ),
            ),
            h(
              Row,
              { title: "Clear handoff history", description: "Clears only this history list (does not affect any threads)." },
              h(
                Button,
                {
                  size: "sm",
                  variant: "outline",
                  onClick: clearHandoffHistory,
                },
                "Clear history",
              ),
            ),
          ),
    ),
  );
}

host.settings(SettingsPanel);

// Optional test harness export (never called in production T3)
if (typeof host.__onTestExport === "function") {
  host.__onTestExport({
    state,
    DEFAULT_PREFS,
    computeContextMetrics,
    countCompletedCompactionsFromSnapshot,
    getBusyReasons,
    buildExhaustiveSummaryPrompt,
    buildCarbonCopyBootstrapPrompt,
    buildContextMenuItemsForThread,
    runCarbonCopyReplacement,
    migrateNestedThreadsMembership,
    markHandoffAddressed,
    isChatDisabled,
    setChatDisabled,
    recordCompletedCompaction,
    setPref,
    saveHandoffRecord,
    inspectLoadedModule,
  });
}

// ---------- Clean Teardown on Disable / Reload ----------

return function dispose() {
  disposed = true;
  for (const id of idleTimers.values()) clearTimeout(id);
  idleTimers.clear();
  for (const fn of [...activeWaiters]) {
    try { fn(); } catch {}
  }
  activeWaiters.clear();
  state.jobs.clear();
  if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("contextmenu", onContextMenuCapture, true);
  }
  if (restoreNativeContextMenu) {
    try { restoreNativeContextMenu(); } catch {}
    restoreNativeContextMenu = null;
  }
};
