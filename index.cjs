const ROOT_ID = "codexpp-rate-limit-progress";
const STYLE_ID = "codexpp-rate-limit-progress-style";
const USAGE_GLOBAL_KEY = "__codexpp_rate_limit_progress_usage_service__";
const USAGE_HANDLER_KEY = "__codexpp_rate_limit_progress_usage_handler_v2__";
const USAGE_IPC_CHANNEL = "usage-fetch-v2";

let cleanupFns = [];
let latestSnapshot = null;
let latestError = "";
let apiRef = null;
let usageRequestSeq = 0;
let usageRefreshInFlight = false;
let usageBridgeScriptInjected = false;

module.exports = {
  async start(api) {
    if (api.process === "main") {
      try {
        startMainUsageProvider(api);
      } catch (error) {
        api.log.error("rate-limit progress main provider failed", errorDetails(error));
        throw error;
      }
      return;
    }

    apiRef = api;
    injectStyles();
    installNetworkObservers();
    installComposerMount();
    installUsageRefresh();
    registerSettings(api);
    api.log.info("rate-limit progress started");
  },

  stop() {
    for (const cleanup of cleanupFns.splice(0)) {
      try {
        cleanup();
      } catch {
        // Best effort cleanup during tweak reload.
      }
    }

    if (typeof document !== "undefined") {
      document.getElementById(ROOT_ID)?.remove();
      document.getElementById(STYLE_ID)?.remove();
    }

    if (refreshSoonTimer) {
      clearTimeout(refreshSoonTimer);
      refreshSoonTimer = null;
    }

    latestSnapshot = null;
    latestError = "";
    apiRef = null;
  },
};

function installNetworkObservers() {
  const originalFetch = window.fetch;
  if (typeof originalFetch === "function") {
    window.fetch = async function patchedFetch(input, init) {
      const response = await originalFetch.apply(this, arguments);
      try {
        ingestHeaders(response.headers, requestUrl(input));
      } catch (error) {
        apiRef?.log.debug("could not read fetch rate-limit headers", error);
      }
      return response;
    };
    cleanupFns.push(() => {
      window.fetch = originalFetch;
    });
  }

  const OriginalXhr = window.XMLHttpRequest;
  if (typeof OriginalXhr === "function") {
    const originalOpen = OriginalXhr.prototype.open;
    const originalSend = OriginalXhr.prototype.send;

    OriginalXhr.prototype.open = function patchedOpen(method, url) {
      this.__codexppRateLimitUrl = url;
      return originalOpen.apply(this, arguments);
    };

    OriginalXhr.prototype.send = function patchedSend() {
      this.addEventListener("loadend", () => {
        try {
          ingestRawHeaders(this.getAllResponseHeaders(), this.__codexppRateLimitUrl);
        } catch (error) {
          apiRef?.log.debug("could not read xhr rate-limit headers", error);
        }
      });
      return originalSend.apply(this, arguments);
    };

    cleanupFns.push(() => {
      OriginalXhr.prototype.open = originalOpen;
      OriginalXhr.prototype.send = originalSend;
    });
  }
}

function installComposerMount() {
  let scheduled = false;

  const mount = () => {
    scheduled = false;

    const composer = findComposer();

    let root = document.getElementById(ROOT_ID);
    if (!composer) {
      root?.remove();
      return false;
    }

    let shouldRender = false;
    if (!root) {
      root = buildRoot();
      shouldRender = true;
    }

    if (isStableCurrentMount(root, composer)) {
      if (shouldRender) render(root);
      return true;
    }

    const target =
      findWorkspaceRowMountTarget(composer) ||
      findComposerControlMountTarget(composer) ||
      findFixedFallbackMountTarget(composer);
    if (target && root.parentElement !== target.parent) {
      target.parent.insertBefore(root, target.before || null);
      shouldRender = true;
    } else if (
      target &&
      root.parentElement === target.parent &&
      (target.before ? root.nextSibling !== target.before : root.nextElementSibling)
    ) {
      target.parent.insertBefore(root, target.before || null);
    }

    root.dataset.mountMode = target?.mode || "inline";
    root.style.marginLeft = target?.mode === "fixed" ? "0" : "auto";
    if (shouldRender) render(root);
    return true;
  };

  mount();

  const scheduleMount = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(mount);
  };

  const observer = new MutationObserver((mutations) => {
    const root = document.getElementById(ROOT_ID);
    if (
      root &&
      mutations.every((mutation) => root.contains(mutation.target))
    ) {
      return;
    }
    scheduleMount();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  cleanupFns.push(() => observer.disconnect());
}

function isStableCurrentMount(root, composer) {
  if (!root.parentElement || !root.isConnected || !isVisible(root.parentElement)) return false;

  const mode = root.dataset.mountMode || "inline";
  if (mode === "fixed") return true;

  const composerRect = findComposerContainer(composer).getBoundingClientRect();
  const parentRect = root.parentElement.getBoundingClientRect();
  if (parentRect.width < 240 || parentRect.height < 18) return false;

  const nearComposer =
    parentRect.top >= composerRect.top - 16 &&
    parentRect.top <= composerRect.bottom + 96;
  return nearComposer;
}

function installUsageRefresh() {
  const refresh = () => {
    refreshUsageFromApi().catch((error) => {
      apiRef?.log.debug("usage refresh failed", error);
    });
  };

  refresh();

  const interval = window.setInterval(refresh, 15_000);
  const onFocus = () => refresh();
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") refresh();
  };
  const onMessage = (event) => {
    if (applyUsageMessage(event.data)) refreshSoon(refresh);
  };

  window.addEventListener("focus", onFocus);
  window.addEventListener("message", onMessage);
  document.addEventListener("visibilitychange", onVisibilityChange);

  cleanupFns.push(() => {
    window.clearInterval(interval);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("message", onMessage);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });
}

function registerSettings(api) {
  const register = api.settings.registerPage || api.settings.register;
  if (typeof register !== "function") return;

  const handle = register.call(api.settings, {
    id: "main",
    title: "Rate Limit Progress",
    description: "Display Codex's built-in rate-limit status below the message box.",
    render(root) {
      root.innerHTML = "";

      const titleRow = document.createElement("div");
      titleRow.className = "flex h-toolbar items-center justify-between gap-2 px-0 py-0";

      const inner = document.createElement("div");
      inner.className = "flex min-w-0 flex-1 flex-col gap-1";

      const title = document.createElement("div");
      title.className = "text-base font-medium text-token-text-primary";
      title.textContent = "Rate limit source";

      const subtitle = document.createElement("div");
      subtitle.className = "text-token-text-secondary text-sm";
      subtitle.textContent =
        "The bar mirrors Codex's built-in rate-limit status and falls back to response headers when available.";

      inner.append(title, subtitle);
      titleRow.appendChild(inner);

      const card = document.createElement("div");
      card.className =
        "border-token-border flex flex-col divide-y-[0.5px] divide-token-border rounded-lg border";
      card.style.backgroundColor = "var(--color-background-panel, var(--color-token-bg-fog))";

      const row = document.createElement("div");
      row.className = "flex items-center justify-between gap-4 p-3";

      const left = document.createElement("div");
      left.className = "flex min-w-0 flex-col gap-1";

      const label = document.createElement("div");
      label.className = "min-w-0 text-sm text-token-text-primary";
      label.textContent = "Status";

      const desc = document.createElement("div");
      desc.className = "text-token-text-secondary min-w-0 text-sm";
      desc.textContent = latestSnapshot
        ? formatSettingsSnapshot(latestSnapshot)
        : "Waiting for the first rate-limit-aware response.";

      left.append(label, desc);
      row.appendChild(left);
      card.appendChild(row);
      root.append(titleRow, card);

      const interval = window.setInterval(() => {
        desc.textContent = latestSnapshot
          ? formatSettingsSnapshot(latestSnapshot)
          : "Waiting for the first rate-limit-aware response.";
      }, 1000);

      return () => window.clearInterval(interval);
    },
  });

  if (handle && typeof handle.dispose === "function") {
    cleanupFns.push(() => handle.dispose());
  }
}

function ingestHeaders(headers, url) {
  if (!headers || typeof headers.get !== "function") return;

  const headerMap = new Map();
  for (const name of RATE_LIMIT_HEADER_NAMES) {
    const value = headers.get(name);
    if (value != null && value !== "") headerMap.set(name.toLowerCase(), value);
  }

  ingestHeaderMap(headerMap, url);
}

function ingestRawHeaders(rawHeaders, url) {
  if (!rawHeaders) return;

  const headerMap = new Map();
  for (const line of String(rawHeaders).split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;

    const name = line.slice(0, index).trim().toLowerCase();
    if (!RATE_LIMIT_HEADER_NAMES.includes(name)) continue;
    headerMap.set(name, line.slice(index + 1).trim());
  }

  ingestHeaderMap(headerMap, url);
}

function ingestHeaderMap(headerMap, url) {
  const buckets = [
    readBucket(headerMap, "requests", "Requests"),
    readBucket(headerMap, "tokens", "Tokens"),
    readBucket(headerMap, "", "Rate limit"),
  ].filter(Boolean);

  if (buckets.length === 0) return;

  latestSnapshot = {
    url: typeof url === "string" ? url : "",
    updatedAt: Date.now(),
    buckets,
  };

  render(document.getElementById(ROOT_ID));
}

let refreshSoonTimer = null;
function refreshSoon(refresh) {
  if (refreshSoonTimer) return;
  refreshSoonTimer = window.setTimeout(() => {
    refreshSoonTimer = null;
    refresh();
  }, 500);
}

function applyUsageMessage(message) {
  if (!message || typeof message !== "object") return false;
  const buckets = bucketsFromUsageStatus(message);
  if (buckets.length === 0) return false;

  latestSnapshot = {
    url: "message",
    updatedAt: Date.now(),
    buckets,
    source: "message",
  };
  latestError = "";
  render(document.getElementById(ROOT_ID));
  return true;
}

async function refreshUsageFromApi() {
  if (usageRefreshInFlight) return false;
  usageRefreshInFlight = true;
  try {
    const status = await fetchCodexUsageJson("/wham/usage");
    const buckets = bucketsFromUsageStatus(status);
    if (buckets.length === 0) {
      latestError = "レート制限データが見つかりません";
      render(document.getElementById(ROOT_ID));
      return false;
    }

    latestSnapshot = {
      url: "/wham/usage",
      updatedAt: Date.now(),
      buckets,
      source: "usage",
    };
    latestError = "";
    apiRef?.log.info("rate-limit usage refreshed", buckets);
    render(document.getElementById(ROOT_ID));
    return true;
  } catch (error) {
    latestError = `レート制限を取得できません: ${errorMessage(error)}`;
    render(document.getElementById(ROOT_ID));
    throw error;
  } finally {
    usageRefreshInFlight = false;
  }
}

async function fetchCodexUsageJson(url, timeoutMs = 10_000) {
  if (apiRef?.ipc && typeof apiRef.ipc.invoke === "function") {
    try {
      const value = await withTimeout(
        apiRef.ipc.invoke(USAGE_IPC_CHANNEL, url),
        timeoutMs,
        "main usage request timed out",
      );
      if (value) return value;
    } catch (error) {
      apiRef?.log.debug("main usage provider unavailable; falling back to bridge", error);
    }
  }

  ensureUsageBridgeScript();

  const hostId = new URL(window.location.href).searchParams.get("hostId")?.trim() || "local";
  const requestId = `codexpp-rate-limit-${Date.now()}-${++usageRequestSeq}`;

  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      done = true;
      window.removeEventListener("message", onMessage);
      window.removeEventListener("codexpp-rate-limit-response", onBridgeResponse);
      window.clearTimeout(timer);
    };
    const finish = (fn, value) => {
      if (done) return;
      cleanup();
      fn(value);
    };
    const onMessage = (event) => {
      const data =
        event.data?.type === "codexpp-rate-limit-response" ? event.data.detail : event.data;
      handleResponse(data);
    };
    const onBridgeResponse = (event) => {
      handleResponse(event.detail);
    };
    const handleResponse = (data) => {
      if (
        !data ||
        typeof data !== "object" ||
        data.type !== "fetch-response" ||
        data.requestId !== requestId
      ) {
        return;
      }

      if (data.responseType !== "success") {
        finish(reject, new Error(data.error || "usage fetch failed"));
        return;
      }

      try {
        const body = JSON.parse(data.bodyJsonString);
        if (data.status >= 200 && data.status < 300) {
          finish(resolve, body);
        } else {
          finish(reject, new Error(`HTTP ${data.status}`));
        }
      } catch (error) {
        finish(reject, error);
      }
    };

    const timer = window.setTimeout(() => {
      dispatchCodexViewMessage({ type: "cancel-fetch", requestId });
      finish(reject, new Error("usage request timed out"));
    }, timeoutMs);

    window.addEventListener("message", onMessage);
    window.addEventListener("codexpp-rate-limit-response", onBridgeResponse);
    dispatchCodexViewMessage({
      type: "fetch",
      hostId,
      requestId,
      method: "GET",
      url,
    });
  });
}

function startMainUsageProvider(api) {
  const service = createUsageService();
  globalThis[USAGE_GLOBAL_KEY] = service;

  if (!globalThis[USAGE_HANDLER_KEY]) {
    api.ipc.handle(USAGE_IPC_CHANNEL, () => {
      const active = globalThis[USAGE_GLOBAL_KEY];
      return active?.fetchUsage?.() || null;
    });
    globalThis[USAGE_HANDLER_KEY] = true;
  }

  api.log.info("rate-limit progress main provider active");
}

function errorDetails(error) {
  if (!error || typeof error !== "object") return String(error);
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
}

function createUsageService() {
  let cache = { at: 0, value: null };
  const TTL_MS = 10_000;

  return {
    async fetchUsage() {
      const now = Date.now();
      if (cache.value && now - cache.at < TTL_MS) return cache.value;

      const value = await withTimeout(fetchUsageInCodexWebview(), 12_000, "main usage fetch timed out");
      cache = { at: Date.now(), value };
      return value;
    },
  };
}

async function fetchUsageInCodexWebview() {
  const { webContents } = require("electron");
  const candidates = webContents
    .getAllWebContents()
    .filter((wc) => {
      const url = wc.getURL();
      return !wc.isDestroyed() && (url.startsWith("app://") || url.includes("codex"));
    });

  let lastError = null;
  for (const wc of candidates) {
    try {
      return await withTimeout(
        wc.executeJavaScript(mainUsageFetchScript(), true),
        11_000,
        "webContents usage script timed out",
      );
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("no Codex webview available for usage fetch");
}

function mainUsageFetchScript() {
  return `(() => new Promise((resolve, reject) => {
    const bridge = window.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") {
      reject(new Error("electronBridge unavailable"));
      return;
    }

    const hostId = new URL(window.location.href).searchParams.get("hostId")?.trim() || "local";
    const requestId = "codexpp-rate-limit-main-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    let done = false;

    const cleanup = () => {
      done = true;
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
    };
    const finish = (fn, value) => {
      if (done) return;
      cleanup();
      fn(value);
    };
    const onMessage = (event) => {
      const data = event.data;
      if (!data || typeof data !== "object" || data.type !== "fetch-response" || data.requestId !== requestId) return;

      if (data.responseType !== "success") {
        finish(reject, new Error(data.error || "usage fetch failed"));
        return;
      }

      try {
        const body = JSON.parse(data.bodyJsonString);
        if (data.status >= 200 && data.status < 300) finish(resolve, body);
        else finish(reject, new Error("HTTP " + data.status));
      } catch (error) {
        finish(reject, error);
      }
    };

    const timer = window.setTimeout(() => {
      bridge.sendMessageFromView({ type: "cancel-fetch", requestId }).catch(() => {});
      finish(reject, new Error("usage request timed out"));
    }, 10000);

    window.addEventListener("message", onMessage);
    bridge.sendMessageFromView({
      type: "fetch",
      hostId,
      requestId,
      method: "GET",
      url: "/wham/usage",
    }).catch((error) => finish(reject, error));
  }))();`;
}

function ensureUsageBridgeScript() {
  if (usageBridgeScriptInjected) return;
  usageBridgeScriptInjected = true;

  const script = document.createElement("script");
  script.dataset.codexppRateLimitBridge = "true";
  script.textContent = `(() => {
    if (window.__codexppRateLimitBridgeInstalled) return;
    window.__codexppRateLimitBridgeInstalled = true;
    const pending = new Set();
    window.addEventListener("codexpp-rate-limit-request", (event) => {
      const message = event.detail;
      if (!message || typeof message !== "object" || !message.requestId) return;
      pending.add(message.requestId);
      const bridge = window.electronBridge;
      if (typeof bridge?.sendMessageFromView === "function") {
        bridge.sendMessageFromView(message).catch(() => {});
      }
      window.dispatchEvent(new CustomEvent("codex-message-from-view", { detail: message }));
    });
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (
        !data ||
        typeof data !== "object" ||
        data.type !== "fetch-response" ||
        !pending.has(data.requestId)
      ) {
        return;
      }
      pending.delete(data.requestId);
      window.dispatchEvent(new CustomEvent("codexpp-rate-limit-response", { detail: data }));
      window.postMessage({ type: "codexpp-rate-limit-response", detail: data }, "*");
    });
  })();`;
  (document.head || document.documentElement).appendChild(script);
  script.remove();
}

function dispatchCodexViewMessage(message) {
  ensureUsageBridgeScript();
  window.dispatchEvent(new CustomEvent("codexpp-rate-limit-request", { detail: message }));

  const bridge = window.electronBridge;
  if (typeof bridge?.sendMessageFromView === "function") {
    bridge.sendMessageFromView(message).catch(() => {});
  }
  window.dispatchEvent(new CustomEvent("codex-message-from-view", { detail: message }));
}

function bucketsFromUsageStatus(status) {
  const windows = collectUsageWindows(status);
  const five = pickClosestWindow(windows, 300, (minutes) => minutes > 0 && minutes < 1440);
  const weekly = pickClosestWindow(windows, 7 * 24 * 60, (minutes) => minutes >= 1440);

  return [
    bucketFromUsageWindow(five, "5h"),
    bucketFromUsageWindow(weekly, "7d"),
  ].filter(Boolean);
}

function collectUsageWindows(value, out = [], seen = new WeakSet()) {
  if (!value || typeof value !== "object") return out;
  if (seen.has(value)) return out;
  seen.add(value);

  if (
    "used_percent" in value &&
    "limit_window_seconds" in value &&
    "reset_at" in value
  ) {
    out.push(value);
  }

  if (Array.isArray(value)) {
    for (const item of value) collectUsageWindows(item, out, seen);
  } else {
    for (const item of Object.values(value)) collectUsageWindows(item, out, seen);
  }

  return out;
}

function pickClosestWindow(windows, targetMinutes, predicate) {
  let best = null;
  let bestDistance = Infinity;

  for (const window of windows) {
    const minutes = Number(window?.limit_window_seconds) / 60;
    if (!Number.isFinite(minutes) || !predicate(minutes)) continue;

    const distance = Math.abs(minutes - targetMinutes);
    if (
      !best ||
      distance < bestDistance ||
      (distance === bestDistance && minutes > Number(best.limit_window_seconds) / 60)
    ) {
      best = window;
      bestDistance = distance;
    }
  }

  return best;
}

function bucketFromUsageWindow(window, label) {
  if (!window || typeof window !== "object") return null;

  const used = Number(window.used_percent);
  if (!Number.isFinite(used)) return null;

  const remaining = Math.round(Math.max(0, Math.min(100, 100 - used)));
  return {
    label,
    limit: 100,
    remaining,
    reset: resetTimestamp(window.reset_at) || formatUsageReset(window.reset_at),
  };
}

function formatUsageReset(epochSeconds) {
  const seconds = Number(epochSeconds);
  if (!Number.isFinite(seconds)) return "";

  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return "";

  return date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function readBucket(headers, suffix, label) {
  const key = suffix ? `-${suffix}` : "";
  const limit = readNumber(headers.get(`x-ratelimit-limit${key}`));
  const remaining = readNumber(headers.get(`x-ratelimit-remaining${key}`));
  const reset = headers.get(`x-ratelimit-reset${key}`) || "";

  if (limit == null || remaining == null || limit <= 0) return null;

  return {
    label,
    limit,
    remaining: Math.max(0, Math.min(limit, remaining)),
    reset,
  };
}

function render(root) {
  if (!root) return;

  root.innerHTML = "";

  const wrapper = document.createElement("div");
  wrapper.className = "codexpp-rlp-wrap";

  if (!latestSnapshot) {
    wrapper.appendChild(buildEmptyState());
    root.appendChild(wrapper);
    return;
  }

  const buckets = compactBuckets(latestSnapshot.buckets);
  wrapper.appendChild(buildCompactGroup(buckets));

  root.appendChild(wrapper);
}

function buildCompactGroup(buckets) {
  const group = document.createElement("div");
  group.className = "codexpp-rlp-compact-group";
  for (const bucket of buckets) {
    group.appendChild(buildCompactRow(bucket));
  }
  return group;
}

function buildCompactRow(bucket) {
  const percentRemaining = bucket.limit > 0 ? (bucket.remaining / bucket.limit) * 100 : 0;

  const row = document.createElement("div");
  row.className = "codexpp-rlp-compact";

  const label = document.createElement("span");
  label.className = "codexpp-rlp-compact-label";
  label.textContent = bucket.label;

  const track = document.createElement("span");
  track.className = "codexpp-rlp-track";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", `${bucket.label} rate limit remaining`);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(bucket.limit));
  track.setAttribute("aria-valuenow", String(bucket.remaining));

  const fill = document.createElement("span");
  fill.className = "codexpp-rlp-fill";
  fill.style.width = `${percentRemaining}%`;
  fill.dataset.level = percentRemaining < 15 ? "danger" : percentRemaining < 35 ? "warn" : "ok";
  track.appendChild(fill);

  const value = document.createElement("span");
  value.className = "codexpp-rlp-compact-value";
  value.textContent = `${formatNumber(bucket.remaining)}%`;

  const reset = document.createElement("span");
  reset.className = "codexpp-rlp-compact-reset";
  reset.textContent = formatCompactReset(bucket);

  row.append(label, track, value);
  if (reset.textContent) row.appendChild(reset);
  return row;
}

function buildBucketRow(bucket, updatedAt) {
  const percentRemaining = bucket.limit > 0 ? (bucket.remaining / bucket.limit) * 100 : 0;
  const percentUsed = Math.max(0, Math.min(100, 100 - percentRemaining));

  const header = document.createElement("div");
  header.className = "codexpp-rlp-header";

  const title = document.createElement("span");
  title.className = "codexpp-rlp-title";
  title.textContent =
    bucket.limit === 100
      ? `${bucket.label}: ${formatNumber(bucket.remaining)}%`
      : `${bucket.label}: ${formatNumber(bucket.remaining)} / ${formatNumber(bucket.limit)} remaining`;

  const reset = document.createElement("span");
  reset.className = "codexpp-rlp-reset";
  reset.textContent = formatReset(bucket.reset, updatedAt);

  header.append(title, reset);

  const track = document.createElement("div");
  track.className = "codexpp-rlp-track";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", `${bucket.label} rate limit remaining`);
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(bucket.limit));
  track.setAttribute("aria-valuenow", String(bucket.remaining));

  const fill = document.createElement("div");
  fill.className = "codexpp-rlp-fill";
  fill.style.width = `${percentRemaining}%`;
  fill.dataset.level = percentRemaining < 15 ? "danger" : percentRemaining < 35 ? "warn" : "ok";
  track.appendChild(fill);

  const detail = document.createElement("div");
  detail.className = "codexpp-rlp-detail";
  detail.textContent = `${formatNumber(percentUsed)}% used`;

  const row = document.createElement("div");
  row.className = "codexpp-rlp-row";
  row.append(header, track, detail);
  return row;
}

function buildRoot() {
  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.className = "codexpp-rlp-root";
  return root;
}

function buildEmptyState() {
  const empty = document.createElement("div");
  empty.className = "codexpp-rlp-empty";
  empty.textContent = latestError ? "5h --  7d --" : "5h ...  7d ...";
  return empty;
}

function findComposer() {
  const candidates = [
    "textarea",
    "[contenteditable='true']",
    "[role='textbox']",
    "form textarea",
  ];

  for (const selector of candidates) {
    const nodes = Array.from(document.querySelectorAll(selector));
    const visible = nodes.find((node) => isVisible(node) && isLikelyComposer(node));
    if (visible) return visible;
  }

  return null;
}

function findComposerContainer(composer) {
  const form = composer.closest("form");
  if (form) return form;

  let node = composer;
  for (let depth = 0; depth < 5 && node?.parentElement; depth += 1) {
    node = node.parentElement;
    const rect = node.getBoundingClientRect();
    if (rect.width > 260 && rect.height > 32) return node;
  }

  return composer;
}

function findWorkspaceRowMountTarget(composer) {
  const composerContainer = findComposerContainer(composer);
  const composerRect = composerContainer.getBoundingClientRect();
  const candidates = Array.from(document.querySelectorAll("button, [role='button']"))
    .filter((node) => node instanceof HTMLElement && isVisible(node))
    .filter((node) => {
      const text = (node.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
      return text.includes("ローカル") || text === "main" || text.includes("worktree");
    });

  for (const candidate of candidates) {
    const row = findWideFlexRow(candidate);
    if (!row) continue;

    const rect = row.getBoundingClientRect();
    if (rect.top < composerRect.bottom - 8) continue;
    if (rect.width < Math.min(360, composerRect.width * 0.55)) continue;
    return { parent: row, before: null };
  }

  return null;
}

function findComposerControlMountTarget(composer) {
  const container = composer ? findComposerContainer(composer) : document;
  const modelButton = findModelButton(container) || (container === document ? null : findModelButton(document));
  if (!modelButton) return null;

  const row = findWideFlexRow(modelButton);
  if (row) {
    const rightGroup = findRightControlGroup(modelButton, row);
    return { parent: row, before: rightGroup || null, mode: "inline" };
  }

  const compactGroup = findCompactControlGroup(modelButton);
  if (compactGroup?.parentElement) {
    return { parent: compactGroup.parentElement, before: compactGroup, mode: "inline" };
  }

  if (modelButton.parentElement?.parentElement) {
    return { parent: modelButton.parentElement.parentElement, before: modelButton.parentElement, mode: "inline" };
  }

  return null;
}

function findModelButton(root) {
  const nodes = Array.from(root.querySelectorAll("button, [role='button']"));
  const candidates = nodes
    .filter((node) => {
    if (!(node instanceof HTMLElement) || !isVisible(node)) return false;
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    const rect = node.getBoundingClientRect();
    if (text.length > 48 || rect.top < window.innerHeight * 0.35) return false;
    return /(?:^|\s)(?:[45](?:\.\d)?|o\d|gpt)(?:\s|$)|[45]\.\d|(?:低|中|高)/i.test(text);
  })
    .sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return br.top - ar.top || ar.left - br.left;
    });

  return candidates[0] || null;
}

function findFixedFallbackMountTarget(composer) {
  const rect = composer.getBoundingClientRect();
  if (rect.top < window.innerHeight * 0.45 || rect.width < 320) return null;
  return { parent: document.body || document.documentElement, before: null, mode: "fixed" };
}

function findRightControlGroup(modelButton, row) {
  let node = modelButton;
  while (node?.parentElement && node.parentElement !== row) {
    node = node.parentElement;
  }
  return node instanceof HTMLElement && node.parentElement === row ? node : modelButton;
}

function findCompactControlGroup(modelButton) {
  let current = modelButton;
  for (let depth = 0; depth < 6 && current?.parentElement; depth += 1) {
    current = current.parentElement;
    if (!(current instanceof HTMLElement)) continue;

    const rect = current.getBoundingClientRect();
    const buttons = current.querySelectorAll("button, [role='button']");
    if (rect.height >= 24 && rect.height <= 72 && buttons.length >= 2) {
      return current;
    }
  }

  return null;
}

function findWideFlexRow(node) {
  let current = node;
  for (let depth = 0; depth < 8 && current?.parentElement; depth += 1) {
    current = current.parentElement;
    if (!(current instanceof HTMLElement)) continue;

    const rect = current.getBoundingClientRect();
    const style = window.getComputedStyle(current);
    if (
      style.display.includes("flex") &&
      rect.width > 320 &&
      rect.height >= 24 &&
      rect.height <= 72
    ) {
      return current;
    }
  }

  return null;
}

function isLikelyComposer(node) {
  const rect = node.getBoundingClientRect();
  if (rect.width < 180 || rect.height < 20) return false;
  if (rect.top < window.innerHeight * 0.45) return false;

  const text = [
    node.getAttribute("aria-label"),
    node.getAttribute("placeholder"),
    node.getAttribute("data-testid"),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (!text) return true;
  return /message|prompt|ask|input|chat|compose|reply|send|メッセージ|入力/.test(text);
}

function isVisible(node) {
  const rect = node.getBoundingClientRect();
  const style = window.getComputedStyle(node);
  return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
}

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .codexpp-rlp-root {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      align-self: center;
      flex: 0 0 auto;
      width: auto;
      margin: 0 0 0 auto;
      box-sizing: border-box;
      pointer-events: none;
    }

    .codexpp-rlp-root[data-mount-mode="fixed"] {
      position: fixed;
      right: 168px;
      bottom: 92px;
      z-index: 2147483647;
      max-width: min(42vw, 260px);
      margin: 0;
    }

    .codexpp-rlp-wrap {
      color: var(--color-token-text-secondary);
      font-size: 12px;
      line-height: 1;
    }

    .codexpp-rlp-compact-group {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      white-space: nowrap;
    }

    .codexpp-rlp-compact {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }

    .codexpp-rlp-compact-label,
    .codexpp-rlp-compact-value,
    .codexpp-rlp-compact-reset {
      color: var(--color-token-text-secondary);
    }

    .codexpp-rlp-compact-reset {
      opacity: 0.76;
    }

    .codexpp-rlp-header,
    .codexpp-rlp-detail,
    .codexpp-rlp-empty {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-width: 0;
    }

    .codexpp-rlp-title {
      color: var(--color-token-text-primary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .codexpp-rlp-reset,
    .codexpp-rlp-detail,
    .codexpp-rlp-empty {
      color: var(--color-token-text-secondary);
    }

    .codexpp-rlp-track {
      display: inline-block;
      width: 34px;
      height: 4px;
      overflow: hidden;
      border-radius: 999px;
      background: color-mix(in srgb, var(--color-token-text-secondary) 16%, transparent);
      vertical-align: middle;
    }

    .codexpp-rlp-fill {
      display: block;
      height: 100%;
      min-width: 2px;
      border-radius: inherit;
      background: var(--color-token-charts-blue, var(--color-token-text-link-foreground));
      transition: width 180ms ease-out, background-color 180ms ease-out;
    }

    .codexpp-rlp-fill[data-level="warn"] {
      background: var(--color-token-charts-orange, var(--color-token-charts-yellow));
    }

    .codexpp-rlp-fill[data-level="danger"] {
      background: var(--color-token-charts-red);
    }
  `;
  document.head.appendChild(style);
  cleanupFns.push(() => style.remove());
}

function pickPrimaryBucket(buckets) {
  return buckets.find((bucket) => bucket.label === "Requests") || buckets[0];
}

function pickCompactBucket(buckets) {
  return (
    buckets.find((bucket) => bucket.label === "7d") ||
    buckets.find((bucket) => bucket.label === "Weekly") ||
    buckets.find((bucket) => /week|週|7d/i.test(bucket.label)) ||
    buckets[0]
  );
}

function compactBuckets(buckets) {
  const five =
    buckets.find((bucket) => bucket.label === "5h") ||
    buckets.find((bucket) => /5h|5時間|hour/i.test(bucket.label));
  const seven =
    buckets.find((bucket) => bucket.label === "7d") ||
    buckets.find((bucket) => bucket.label === "Weekly") ||
    buckets.find((bucket) => /week|週|7d/i.test(bucket.label));

  const compact = [five, seven].filter(Boolean);
  return compact.length > 0 ? compact : buckets.slice(0, 2);
}

function requestUrl(input) {
  if (typeof input === "string") return input;
  if (input && typeof input.url === "string") return input.url;
  return "";
}

function readNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(number) ? number : null;
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function errorMessage(error) {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  if (typeof error.message === "string" && error.message) return error.message;
  return String(error);
}

function formatNumber(value) {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
}

function formatReset(value, updatedAt) {
  if (!value) return `updated ${formatElapsed(updatedAt)}`;

  if (/^\d{1,2}:\d{2}/.test(String(value))) return `リセット ${value}`;

  const asDate = Date.parse(value);
  if (Number.isFinite(asDate)) return `resets ${formatElapsed(asDate, true)}`;

  return `reset ${value}`;
}

function formatCompactReset(bucket) {
  const timestamp = resetTimestamp(bucket?.reset);
  if (!timestamp) return "";

  const diffMs = timestamp - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "R: 0m";

  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (bucket?.label === "7d" || /week|週|7d/i.test(bucket?.label || "")) {
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    return `R: ${days}d ${hours}h`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `R: ${hours}h ${minutes}m`;
}

function resetTimestamp(value) {
  if (!value) return null;

  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1_000_000_000_000 ? value : value * 1000;
  }

  const text = String(value).trim();
  if (!text) return null;

  const numeric = Number(text);
  if (Number.isFinite(numeric)) {
    return numeric > 1_000_000_000_000 ? numeric : numeric * 1000;
  }

  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return parsed;

  const time = text.match(/^(\d{1,2}):(\d{2})/);
  if (time) {
    const next = new Date();
    next.setHours(Number(time[1]), Number(time[2]), 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    return next.getTime();
  }

  return null;
}

function formatElapsed(timestamp, future = false) {
  const diffSeconds = Math.round((timestamp - Date.now()) / 1000);
  const absolute = Math.abs(diffSeconds);

  if (absolute < 60) return future ? `in ${absolute}s` : "just now";
  const minutes = Math.round(absolute / 60);
  if (minutes < 60) return future ? `in ${minutes}m` : `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return future ? `in ${hours}h` : `${hours}h ago`;
}

function formatSettingsSnapshot(snapshot) {
  const primary = pickPrimaryBucket(snapshot.buckets);
  return `${primary.label}: ${formatNumber(primary.remaining)} of ${formatNumber(primary.limit)} remaining. ${formatReset(primary.reset, snapshot.updatedAt)}.`;
}

const RATE_LIMIT_HEADER_NAMES = [
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
];
