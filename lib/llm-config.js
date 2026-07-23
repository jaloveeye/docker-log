"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const CONFIG_VERSION = 1;
const MAX_CONNECTIONS = 20;
const MAX_PROFILES = 50;
const DEFAULT_LLM_BASE_URL = "http://127.0.0.1:8000/v1";
const DEFAULT_LLM_MODEL = "local-model";
const DEFAULT_PROFILE_INSTRUCTION =
  "에러의 원인과 서비스 영향, 반복 패턴, 지금 해야 할 조치를 분석하세요.";

function createConfigError(message) {
  const error = new Error(message);
  error.code = "INVALID_LLM_CONFIG";
  return error;
}

function normalizeBaseUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || "").trim());
  } catch {
    throw createConfigError("LLM Base URL 형식이 올바르지 않습니다.");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw createConfigError("LLM Base URL은 http 또는 https만 지원합니다.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw createConfigError(
      "LLM Base URL에는 인증 정보, 쿼리, fragment를 넣을 수 없습니다.",
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

function normalizeIdentifier(value, prefix) {
  const candidate = String(value || "").trim();
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(candidate)) {
    return candidate;
  }
  return `${prefix}-${randomUUID()}`;
}

function normalizeText(value, label, maximum, { required = true } = {}) {
  const normalized = String(value ?? "").trim();
  if ((required && !normalized) || normalized.length > maximum) {
    const range = required ? `1자부터 ${maximum}자` : `${maximum}자 이하`;
    throw createConfigError(`${label}은 ${range}여야 합니다.`);
  }
  return normalized;
}

function createSeedConfig(environment = process.env) {
  const connectionId = "local-vllm";
  const profileId = "general";
  return {
    version: CONFIG_VERSION,
    connections: [
      {
        id: connectionId,
        name: "DGX 로컬 LLM",
        baseUrl: normalizeBaseUrl(
          environment.LLM_BASE_URL || DEFAULT_LLM_BASE_URL,
        ),
        apiKey: String(environment.LLM_API_KEY || "").trim(),
      },
    ],
    profiles: [
      {
        id: profileId,
        name: "일반 로그 분석",
        connectionId,
        model: String(environment.LLM_MODEL || DEFAULT_LLM_MODEL).trim(),
        instruction: DEFAULT_PROFILE_INSTRUCTION,
      },
    ],
    defaultProfileId: profileId,
  };
}

function normalizeLlmConfig(candidate, currentConfig = null) {
  if (!candidate || typeof candidate !== "object") {
    throw createConfigError("LLM 설정 객체가 필요합니다.");
  }

  const rawConnections = Array.isArray(candidate.connections)
    ? candidate.connections
    : [];
  const rawProfiles = Array.isArray(candidate.profiles)
    ? candidate.profiles
    : [];

  if (rawConnections.length > MAX_CONNECTIONS) {
    throw createConfigError(`LLM 연결은 최대 ${MAX_CONNECTIONS}개입니다.`);
  }
  if (rawProfiles.length > MAX_PROFILES) {
    throw createConfigError(`분석 프로필은 최대 ${MAX_PROFILES}개입니다.`);
  }

  const existingKeys = new Map(
    (currentConfig?.connections || []).map((item) => [item.id, item.apiKey]),
  );
  const connectionIds = new Set();
  const connections = rawConnections.map((item) => {
    const id = normalizeIdentifier(item?.id, "connection");
    if (connectionIds.has(id)) {
      throw createConfigError(`중복된 LLM 연결 ID가 있습니다: ${id}`);
    }
    connectionIds.add(id);

    let apiKey;
    if (Object.prototype.hasOwnProperty.call(item || {}, "apiKey")) {
      apiKey = item.apiKey === null ? "" : String(item.apiKey).trim();
    } else {
      apiKey = existingKeys.get(id) || "";
    }
    if (apiKey.length > 4096) {
      throw createConfigError("API 키가 너무 깁니다.");
    }

    return {
      id,
      name: normalizeText(item?.name, "연결 이름", 80),
      baseUrl: normalizeBaseUrl(item?.baseUrl),
      apiKey,
    };
  });

  const profileIds = new Set();
  const profiles = rawProfiles.map((item) => {
    const id = normalizeIdentifier(item?.id, "profile");
    if (profileIds.has(id)) {
      throw createConfigError(`중복된 분석 프로필 ID가 있습니다: ${id}`);
    }
    profileIds.add(id);

    const connectionId = String(item?.connectionId || "").trim();
    if (!connectionIds.has(connectionId)) {
      throw createConfigError(
        `${item?.name || id} 프로필의 LLM 연결을 찾을 수 없습니다.`,
      );
    }

    return {
      id,
      name: normalizeText(item?.name, "프로필 이름", 80),
      connectionId,
      model: normalizeText(item?.model, "모델 ID", 200),
      instruction: normalizeText(
        item?.instruction,
        "기본 분석 지시문",
        2000,
      ),
    };
  });

  let defaultProfileId = String(candidate.defaultProfileId || "").trim();
  if (profiles.length && !profileIds.has(defaultProfileId)) {
    defaultProfileId = profiles[0].id;
  }
  if (!profiles.length) defaultProfileId = "";

  return {
    version: CONFIG_VERSION,
    connections,
    profiles,
    defaultProfileId,
  };
}

function redactLlmConfig(config) {
  return {
    version: CONFIG_VERSION,
    connections: config.connections.map(({ apiKey, ...connection }) => ({
      ...connection,
      hasApiKey: Boolean(apiKey),
    })),
    profiles: config.profiles.map((profile) => ({ ...profile })),
    defaultProfileId: config.defaultProfileId,
  };
}

function writeConfigFile(filePath, config) {
  const directory = path.dirname(filePath);
  const directoryExisted = fs.existsSync(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!directoryExisted) fs.chmodSync(directory, 0o700);
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(temporaryPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

function createLlmConfigStore(options = {}) {
  const environment = options.environment || process.env;
  const filePath =
    options.filePath ||
    environment.LLM_CONFIG_PATH ||
    path.join(__dirname, "..", ".data", "llm-config.json");
  const persistent = options.persistent !== false;

  let config;
  if (options.initialConfig) {
    config = normalizeLlmConfig(options.initialConfig);
  } else if (persistent && fs.existsSync(filePath)) {
    try {
      config = normalizeLlmConfig(
        JSON.parse(fs.readFileSync(filePath, "utf8")),
      );
    } catch (error) {
      throw new Error(`LLM 설정 파일을 읽지 못했습니다: ${error.message}`);
    }
  } else {
    config = createSeedConfig(environment);
  }

  if (persistent && !fs.existsSync(filePath)) {
    writeConfigFile(filePath, config);
  }

  return {
    filePath,
    get() {
      return config;
    },
    getRedacted() {
      return redactLlmConfig(config);
    },
    replace(candidate) {
      const next = normalizeLlmConfig(candidate, config);
      if (persistent) writeConfigFile(filePath, next);
      config = next;
      return config;
    },
  };
}

function createLegacyLlmConfig(config) {
  const connectionId = "local-vllm";
  const profileId = "general";
  return {
    version: CONFIG_VERSION,
    connections: [
      {
        id: connectionId,
        name: "로컬 LLM",
        baseUrl: normalizeBaseUrl(config.baseUrl),
        apiKey: String(config.apiKey || "").trim(),
      },
    ],
    profiles: [
      {
        id: profileId,
        name: "일반 로그 분석",
        connectionId,
        model: String(config.model || DEFAULT_LLM_MODEL),
        instruction: DEFAULT_PROFILE_INSTRUCTION,
      },
    ],
    defaultProfileId: profileId,
  };
}

module.exports = {
  CONFIG_VERSION,
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_PROFILE_INSTRUCTION,
  createLegacyLlmConfig,
  createLlmConfigStore,
  createSeedConfig,
  normalizeBaseUrl,
  normalizeLlmConfig,
  redactLlmConfig,
};
