"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { afterEach, describe, test } = require("node:test");

const {
  calculateCpuPercent,
  createServer,
  formatLlmRequestError,
  isValidContainer,
  normalizeAnalysis,
  normalizeTail,
  parsePort,
  parseCpuSample,
  parseMeminfo,
  parseNvidiaMetrics,
  parseRootDisk,
  prepareAnalysisInput,
  redactSensitiveText,
} = require("../server");
const {
  createLlmConfigStore,
  normalizeLlmConfig,
} = require("../lib/llm-config");
const {
  createAutomaticSignalDetector,
} = require("../public/auto-signals");
const {
  moveArea,
  reconcileAreas,
  serializeWorkspace,
} = require("../public/analysis-workspace");

const openServers = new Set();
const DEFAULT_TEST_LLM = {
  baseUrl: "http://local-vllm.test/v1",
  apiKey: "test-key",
  model: "test-model",
};

function createTestServer(options = {}) {
  return createServer({
    llmConfig: DEFAULT_TEST_LLM,
    ...options,
  });
}

afterEach(async () => {
  await Promise.all(
    [...openServers].map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections?.();
        }),
    ),
  );
  openServers.clear();
});

function fakeChild(onStart) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killedWith = null;
  child.kill = (signal) => {
    child.killedWith = signal;
    child.stdout.end();
    child.stderr.end();
    queueMicrotask(() => child.emit("close", null, signal));
    return true;
  };
  queueMicrotask(() => onStart(child));
  return child;
}

async function listen(server) {
  openServers.add(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

describe("입력 검증", () => {
  test("Docker 컨테이너 ID와 이름 형식을 검증한다", () => {
    assert.equal(isValidContainer("8f71114a62f2"), true);
    assert.equal(isValidContainer("api-server_1.2"), true);
    assert.equal(isValidContainer("-invalid"), false);
    assert.equal(isValidContainer("api server"), false);
    assert.equal(isValidContainer("a;docker ps"), false);
    assert.equal(isValidContainer(""), false);
  });

  test("tail 기본값과 허용 범위를 적용한다", () => {
    assert.equal(normalizeTail(null), 200);
    assert.equal(normalizeTail("1"), 1);
    assert.equal(normalizeTail("2000"), 2000);
    assert.equal(normalizeTail("0"), null);
    assert.equal(normalizeTail("2001"), null);
    assert.equal(normalizeTail("10.5"), null);
  });

  test("서버 포트 범위를 검증한다", () => {
    assert.equal(parsePort("3000"), 3000);
    assert.throws(() => parsePort("0"), /PORT/);
    assert.throws(() => parsePort("abc"), /PORT/);
    assert.throws(() => parsePort("65536"), /PORT/);
  });

  test("LLM에 전달하기 전에 일반적인 비밀값을 마스킹한다", () => {
    const redacted = redactSensitiveText(
      "Authorization: Bearer abc.def.ghi password=hunter2 api_key='secret-key'",
    );
    assert.doesNotMatch(redacted, /hunter2|secret-key|abc\.def\.ghi/);
    assert.match(redacted, /\[REDACTED\]/);
  });

  test("최근 로그만 분석 입력으로 준비하고 JSON 결과를 정규화한다", () => {
    const input = prepareAnalysisInput({
      instruction: "오류 원인을 찾아줘",
      container: "api",
      logs: [
        { id: 1, level: "info", text: "started" },
        { id: 2, level: "error", text: "token=very-secret failed" },
      ],
    });
    assert.equal(input.logs.length, 2);
    assert.doesNotMatch(input.logs[1].text, /very-secret/);

    assert.deepEqual(
      normalizeAnalysis(
        '```json\n{"severity":"high","summary":"장애","evidence":["line 2"],"hypotheses":[],"actions":["재시작"]}\n```',
      ),
      {
        severity: "high",
        summary: "장애",
        evidence: ["line 2"],
        hypotheses: [],
        actions: ["재시작"],
      },
    );
  });

  test("CPU·메모리·디스크·GPU 지표를 해석한다", () => {
    const previous = parseCpuSample("cpu  100 0 50 850 0 0 0 0\n");
    const current = parseCpuSample("cpu  140 0 70 890 0 0 0 0\n");
    assert.equal(calculateCpuPercent(previous, current), 60);

    const memory = parseMeminfo(
      "MemTotal:       1000 kB\nMemAvailable:    250 kB\nSwapTotal:       500 kB\nSwapFree:        400 kB\n",
    );
    assert.equal(memory.memory.percent, 75);
    assert.equal(memory.swap.percent, 20);

    assert.deepEqual(
      parseRootDisk(
        "1B-blocks Used Avail Use% Mounted on\n1000 250 750 25% /\n",
      ),
      {
        total: 1000,
        used: 250,
        available: 750,
        percent: 25,
        mount: "/",
      },
    );
    assert.deepEqual(parseNvidiaMetrics("NVIDIA GB10, 70, 95, 32.97\n"), {
      name: "NVIDIA GB10",
      temperature: 70,
      utilization: 95,
      powerWatts: 32.97,
    });
  });

  test("다중 LLM 연결과 분석 프로필을 검증하고 API 키를 마스킹한다", () => {
    const initialConfig = normalizeLlmConfig({
      connections: [
        {
          id: "dgx",
          name: "DGX",
          baseUrl: "http://dgx.test:8888/v1/",
          apiKey: "secret",
        },
      ],
      profiles: [
        {
          id: "auth",
          name: "인증 분석",
          connectionId: "dgx",
          model: "auth-model",
          instruction: "인증 장애를 분석하세요.",
        },
      ],
      defaultProfileId: "auth",
    });
    const store = createLlmConfigStore({
      initialConfig,
      persistent: false,
    });
    const redacted = store.getRedacted();

    assert.equal(redacted.connections[0].baseUrl, "http://dgx.test:8888/v1");
    assert.equal(redacted.connections[0].hasApiKey, true);
    assert.equal("apiKey" in redacted.connections[0], false);

    store.replace(redacted);
    assert.equal(store.get().connections[0].apiKey, "secret");
    assert.throws(
      () =>
        normalizeLlmConfig({
          connections: [],
          profiles: [
            {
              id: "bad",
              name: "잘못된 프로필",
              connectionId: "missing",
              model: "model",
              instruction: "분석",
            },
          ],
        }),
      /연결/,
    );
  });

  test("분석 작업 보드 v1 배치를 v2로 정리하고 프로필 중복을 막는다", () => {
    let sequence = 0;
    const createId = () => `area-${++sequence}`;
    const profiles = [{ id: "general" }, { id: "performance" }];
    const migrated = reconcileAreas(
      [
        { id: "old-1", profileId: "general" },
        { id: "duplicate", profileId: "general" },
        { id: "missing", profileId: "removed" },
        {
          id: "old-2",
          profileId: "performance",
          size: "wide",
          autoAnalyze: false,
        },
      ],
      profiles,
      createId,
    );

    assert.deepEqual(migrated, [
      {
        id: "old-1",
        profileId: "general",
        size: "medium",
        autoAnalyze: true,
      },
      {
        id: "old-2",
        profileId: "performance",
        size: "wide",
        autoAnalyze: false,
      },
    ]);
    assert.equal(moveArea(migrated, "old-2", -1), true);
    assert.equal(migrated[0].id, "old-2");
    assert.deepEqual(serializeWorkspace(migrated), {
      version: 2,
      areas: migrated,
    });

    const defaults = reconcileAreas([], profiles, createId);
    assert.deepEqual(
      defaults.map(({ profileId, size, autoAnalyze }) => ({
        profileId,
        size,
        autoAnalyze,
      })),
      [
        { profileId: "general", size: "medium", autoAnalyze: true },
        { profileId: "performance", size: "medium", autoAnalyze: true },
      ],
    );
  });

  test("자동 분석은 실제 오류와 반복 신호만 감지한다", () => {
    let currentTime = 0;
    const detector = createAutomaticSignalDetector({
      now: () => currentTime,
    });

    assert.equal(
      detector.detect({
        level: "error",
        text: '192.0.2.184 GET /v1/models HTTP/1.1" 401',
      }),
      null,
    );
    assert.equal(
      detector.detect(
        { level: "error", text: "real service failure" },
        { suppressed: true },
      ),
      null,
    );
    assert.match(
      detector.detect({ level: "error", text: "database connection failed" })
        .id,
      /^error:/,
    );

    const warning = {
      level: "warn",
      text: "grammar matcher warning line 612",
    };
    assert.equal(detector.detect(warning), null);
    currentTime += 10_000;
    assert.equal(detector.detect(warning), null);
    currentTime += 10_000;
    assert.match(detector.detect(warning).id, /^warn:/);

    const authFailure = {
      level: "error",
      text: '192.0.2.184 POST /v1/chat/completions HTTP/1.1" 401',
    };
    assert.equal(detector.detect(authFailure), null);
    assert.equal(detector.detect(authFailure), null);
    assert.match(detector.detect(authFailure).id, /^auth:192\.0\.2\.184/);
  });

  test("LiteLLM upstream 연결 오류를 운영자가 이해할 수 있게 변환한다", () => {
    const message = formatLlmRequestError(
      500,
      JSON.stringify({
        error: {
          message:
            "OpenAIException - Connection error.. Received Model Group=code-main\nAvailable Model Group Fallbacks=None",
        },
      }),
    );
    assert.match(message, /게이트웨이는 응답/);
    assert.match(message, /code-main/);
    assert.match(message, /fallback/);
  });
});

describe("HTTP API", () => {
  test("docker ps 결과를 컨테이너 JSON으로 변환한다", async () => {
    let invocation;
    const dockerSpawn = (command, args, options) => {
      invocation = { command, args, options };
      return fakeChild((child) => {
        child.stdout.end(
          `${JSON.stringify({
            ID: "abc123",
            Names: "api",
            Image: "node:24",
            Status: "Up 2 hours",
          })}\n`,
        );
        child.stderr.end();
        child.emit("close", 0, null);
      });
    };

    const baseUrl = await listen(createTestServer({ dockerSpawn }));
    const response = await fetch(`${baseUrl}/api/containers`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      containers: [
        {
          id: "abc123",
          name: "api",
          image: "node:24",
          status: "Up 2 hours",
        },
      ],
    });
    assert.equal(invocation.command, "docker");
    assert.deepEqual(invocation.args, ["ps", "--format", "{{json .}}"]);
    assert.deepEqual(invocation.options.stdio, ["ignore", "pipe", "pipe"]);
  });

  test("유효하지 않은 로그 요청을 Docker 실행 전에 거부한다", async () => {
    let spawnCount = 0;
    const server = createTestServer({
      dockerSpawn: () => {
        spawnCount += 1;
        throw new Error("호출되면 안 됩니다.");
      },
    });
    const baseUrl = await listen(server);

    const invalidContainer = await fetch(
      `${baseUrl}/api/logs?container=bad%3Bid&tail=200`,
    );
    const invalidTail = await fetch(
      `${baseUrl}/api/logs?container=abc123&tail=9999`,
    );

    assert.equal(invalidContainer.status, 400);
    assert.match((await invalidContainer.json()).error, /컨테이너/);
    assert.equal(invalidTail.status, 400);
    assert.match((await invalidTail.json()).error, /tail/);
    assert.equal(spawnCount, 0);
  });

  test("docker logs를 셸 없이 실행하고 SSE 로그를 전달한다", async () => {
    let child;
    let invocation;
    const dockerSpawn = (command, args, options) => {
      invocation = { command, args, options };
      child = fakeChild((process) => {
        process.emit("spawn");
        process.stdout.write("hello from stdout\n");
      });
      return child;
    };

    const baseUrl = await listen(createTestServer({ dockerSpawn }));
    const response = await fetch(
      `${baseUrl}/api/logs?container=abc123&tail=50`,
    );
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = "";

    while (!body.includes("hello from stdout")) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
    }

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(body, /event: status/);
    assert.match(body, /event: log/);
    assert.match(body, /hello from stdout/);
    assert.equal(invocation.command, "docker");
    assert.deepEqual(invocation.args, [
      "logs",
      "--tail",
      "50",
      "--follow",
      "abc123",
    ]);
    assert.deepEqual(invocation.options.stdio, ["ignore", "pipe", "pipe"]);

    await reader.cancel();
    for (let attempt = 0; attempt < 20 && !child.killedWith; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(child.killedWith, "SIGTERM");
  });

  test("로컬 vLLM 상태와 구조화된 로그 분석 결과를 제공한다", async () => {
    let llmRequest;
    const llmFetch = async (url, options) => {
      llmRequest = { url, options };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  severity: "medium",
                  summary: "메모리 사용량이 증가하고 있습니다.",
                  evidence: ["line 7: allocation warning"],
                  hypotheses: ["캐시 누적"],
                  actions: ["메모리 추이를 확인하세요."],
                }),
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    };
    const server = createTestServer({
      llmFetch,
      llmConfig: {
        baseUrl: "http://local-vllm.test/v1",
        apiKey: "server-only-key",
        model: "local-model",
      },
    });
    const baseUrl = await listen(server);

    const statusResponse = await fetch(`${baseUrl}/api/ai/status`);
    assert.deepEqual(await statusResponse.json(), {
      enabled: true,
      provider: "openai-compatible-local",
      model: "local-model",
      profiles: [
        {
          id: "general",
          name: "일반 로그 분석",
          model: "local-model",
          connectionName: "로컬 LLM",
        },
      ],
      defaultProfileId: "general",
    });

    const response = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instruction: "성능 문제를 찾아줘",
        container: "api",
        logs: [
          {
            id: 7,
            time: "2026-07-23T00:00:00.000Z",
            level: "warn",
            text: "allocation warning",
          },
        ],
      }),
    });
    const payload = await response.json();

    assert.equal(response.status, 200);
    assert.equal(payload.analysis.severity, "medium");
    assert.equal(payload.meta.profile, "일반 로그 분석");
    assert.equal(payload.meta.connection, "로컬 LLM");
    assert.equal(payload.meta.model, "local-model");
    assert.equal(payload.meta.analyzedLines, 1);
    assert.equal(llmRequest.url, "http://local-vllm.test/v1/chat/completions");
    assert.equal(
      llmRequest.options.headers.Authorization,
      "Bearer server-only-key",
    );
    const requestBody = JSON.parse(llmRequest.options.body);
    assert.equal(requestBody.model, "local-model");
    assert.match(requestBody.messages[1].content, /allocation warning/);
    assert.match(requestBody.messages[0].content, /Running=0/);
  });

  test("API 키가 없는 OpenAI 호환 로컬 모델도 분석할 수 있다", async () => {
    let authorizationHeader = "not-called";
    const server = createTestServer({
      llmFetch: async (_url, options) => {
        authorizationHeader = options.headers.Authorization;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '{"severity":"info","summary":"정상","evidence":[],"hypotheses":[],"actions":[]}',
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      llmConfig: {
        baseUrl: "http://local-vllm.test/v1",
        apiKey: "",
        model: "local-model",
      },
    });
    const baseUrl = await listen(server);
    const response = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instruction: "",
        logs: [{ id: 1, level: "info", text: "idle" }],
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(authorizationHeader, undefined);
  });

  test("헤더용 시스템 지표를 반환한다", async () => {
    const snapshot = {
      timestamp: "2026-07-23T00:00:00.000Z",
      uptimeSeconds: 100,
      cpu: { percent: 42, cores: 20, load1: 4.2 },
      memory: { total: 1000, used: 600, available: 400, percent: 60 },
      swap: { total: 500, used: 50, free: 450, percent: 10 },
      storage: {
        total: 2000,
        used: 1000,
        available: 1000,
        percent: 50,
        mount: "/",
      },
      gpu: {
        name: "NVIDIA GB10",
        temperature: 70,
        utilization: 95,
        powerWatts: 33,
      },
    };
    const server = createTestServer({
      systemMetricsCollector: async () => snapshot,
    });
    const baseUrl = await listen(server);
    const response = await fetch(`${baseUrl}/api/system`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), snapshot);
  });

  test("시스템 지표는 여러 요청에서 캐시된 스냅샷을 공유한다", async () => {
    let collectionCount = 0;
    const snapshot = {
      timestamp: "2026-07-23T00:00:00.000Z",
      cpu: { percent: 1, cores: 1, load1: 0 },
      memory: { total: 1, used: 0, available: 1, percent: 0 },
      swap: { total: 0, used: 0, free: 0, percent: 0 },
      storage: null,
      gpu: null,
    };
    const server = createTestServer({
      systemMetricsCollector: async () => {
        collectionCount += 1;
        return snapshot;
      },
      systemRefreshIntervalMs: 60_000,
    });
    const baseUrl = await listen(server);

    await Promise.all([
      fetch(`${baseUrl}/api/system`),
      fetch(`${baseUrl}/api/system`),
      fetch(`${baseUrl}/api/system`),
    ]);
    assert.equal(collectionCount, 1);
  });

  test("설정 API는 비밀번호 세션으로 보호하고 비밀값을 반환하지 않는다", async () => {
    const server = createTestServer({ settingsPassword: "correct-horse" });
    const baseUrl = await listen(server);

    const denied = await fetch(`${baseUrl}/api/settings/llm`);
    assert.equal(denied.status, 401);

    const login = await fetch(`${baseUrl}/api/settings/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "correct-horse" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const settings = await fetch(`${baseUrl}/api/settings/llm`, {
      headers: { Cookie: cookie },
    });
    const payload = await settings.json();

    assert.equal(settings.status, 200);
    assert.equal(payload.connections[0].hasApiKey, true);
    assert.equal("apiKey" in payload.connections[0], false);
  });

  test("연결 테스트에서 모델을 조회하고 분석 프로필에 맞게 라우팅한다", async () => {
    const requests = [];
    const llmFetch = async (url, options = {}) => {
      requests.push({ url, options });
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"severity":"low","summary":"분석됨","evidence":[],"hypotheses":[],"actions":[]}',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const server = createTestServer({
      llmFetch,
      settingsPassword: "secret",
    });
    const baseUrl = await listen(server);
    const login = await fetch(`${baseUrl}/api/settings/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "secret" }),
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const discovery = await fetch(`${baseUrl}/api/settings/llm/test`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ connectionId: "local-vllm" }),
    });
    assert.deepEqual((await discovery.json()).models, ["model-a", "model-b"]);

    const modelTest = await fetch(`${baseUrl}/api/settings/llm/test`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        connectionId: "local-vllm",
        model: "model-a",
      }),
    });
    assert.equal((await modelTest.json()).modelReady, true);
    const completionRequest = requests.find((request) =>
      request.url.endsWith("/chat/completions"),
    );
    assert.ok(completionRequest);
    assert.equal(JSON.parse(completionRequest.options.body).max_tokens, 64);

    const analysisBody = {
      profileId: "general",
      container: "api",
      instruction: "인증 실패를 확인",
      logs: [{ id: 1, level: "error", text: "POST /v1/chat/completions 401" }],
      automatic: true,
      triggerId: "auth-client-a",
    };
    const first = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(analysisBody),
    });
    const duplicate = await fetch(`${baseUrl}/api/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(analysisBody),
    });

    assert.equal(first.status, 200);
    assert.equal(duplicate.status, 409);
    assert.equal(
      requests.filter((request) => request.url.endsWith("/chat/completions"))
        .length,
      2,
    );
  });

  test("같은 LLM 연결을 사용하는 서로 다른 프로필을 병렬 분석한다", async () => {
    const pendingResponses = [];
    let started = 0;
    let signalBothStarted;
    const bothStarted = new Promise((resolve) => {
      signalBothStarted = resolve;
    });
    const llmFetch = async () => {
      started += 1;
      if (started === 2) signalBothStarted();
      return new Promise((resolve) => {
        pendingResponses.push(() =>
          resolve(
            new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content:
                        '{"severity":"low","summary":"병렬 분석됨","evidence":[],"hypotheses":[],"actions":[]}',
                    },
                  },
                ],
              }),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          ),
        );
      });
    };
    const llmStore = createLlmConfigStore({
      persistent: false,
      initialConfig: {
        version: 1,
        connections: [
          {
            id: "shared",
            name: "Shared LLM",
            baseUrl: "http://shared.test/v1",
            apiKey: "",
          },
        ],
        profiles: [
          {
            id: "performance",
            name: "성능 분석",
            connectionId: "shared",
            model: "model-a",
            instruction: "성능을 분석하세요.",
          },
          {
            id: "auth",
            name: "인증 분석",
            connectionId: "shared",
            model: "model-a",
            instruction: "인증을 분석하세요.",
          },
        ],
        defaultProfileId: "performance",
      },
    });
    const server = createServer({ llmFetch, llmStore });
    const baseUrl = await listen(server);
    const body = (profileId) => ({
      profileId,
      container: "api",
      logs: [{ id: 1, level: "error", text: "request failed" }],
    });

    const requests = [
      fetch(`${baseUrl}/api/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body("performance")),
      }),
      fetch(`${baseUrl}/api/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body("auth")),
      }),
    ];

    await Promise.race([
      bothStarted,
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    const ranConcurrently = started === 2;
    pendingResponses.forEach((respond) => respond());
    const responses = await Promise.all(requests);

    assert.equal(ranConcurrently, true);
    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200],
    );
  });
});
