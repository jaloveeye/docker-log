(function exposeAutoAnalysisSignals(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.AutoAnalysisSignals = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function factory() {
  "use strict";

  function fingerprint(text) {
    const normalized = String(text)
      .toLowerCase()
      .replace(/\b\d{4}-\d{2}-\d{2}[t ][\d:.+-z]+\b/g, "<time>")
      .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
      .replace(/\b\d+\b/g, "<n>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    let hash = 2166136261;
    for (let index = 0; index < normalized.length; index += 1) {
      hash ^= normalized.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${(hash >>> 0).toString(16)}-${normalized.length}`;
  }

  function createAutomaticSignalDetector(options = {}) {
    const now = options.now || Date.now;
    const warningWindowMs = options.warningWindowMs || 60_000;
    const authWindowMs = options.authWindowMs || 120_000;
    const warningSignals = new Map();
    const authSignals = new Map();

    const record = (store, key, windowMs) => {
      const currentTime = now();
      const active = (store.get(key) || []).filter(
        (timestamp) => timestamp >= currentTime - windowMs,
      );
      active.push(currentTime);
      store.set(key, active);
      return active.length;
    };

    return {
      clear() {
        warningSignals.clear();
        authSignals.clear();
      },
      detect(entry, { suppressed = false } = {}) {
        if (suppressed || entry.level === "system") return null;
        const text = String(entry.text || "");
        const completionAuthFailure =
          /\bPOST\s+\/(?:v1\/)?chat\/completions\b/i.test(text) &&
          /\b(?:401|403)\b/.test(text);
        if (completionAuthFailure) {
          const client =
            text.match(
              /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f0-9]{0,4}:){2,}[a-f0-9]{0,4}/i,
            )?.[0] || "unknown";
          const key = `auth:${client}`;
          if (record(authSignals, key, authWindowMs) >= 3) {
            return {
              id: `${key}:${fingerprint(text)}`,
              label: `${client} completion 인증 실패 반복`,
            };
          }
          return null;
        }

        if (/\bGET\s+\//i.test(text) && /\b(?:401|403)\b/.test(text)) {
          return null;
        }

        if (entry.level === "error") {
          return {
            id: `error:${fingerprint(text)}`,
            label: "새 오류 로그",
          };
        }

        if (entry.level === "warn") {
          const key = `warn:${fingerprint(text)}`;
          if (record(warningSignals, key, warningWindowMs) >= 3) {
            return { id: key, label: "동일 경고 반복" };
          }
        }

        return null;
      },
    };
  }

  return { createAutomaticSignalDetector, fingerprint };
});
