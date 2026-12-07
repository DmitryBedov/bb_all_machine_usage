// Тесты сборщика Qwen Code (qwen.ts): strictly read-only, JWT payload,
// кэш userinfo, поведение при 401 / истёкшем токене и локальные счётчики JSONL.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { qwenReportSchema } from "../contract.js";
import {
  collectQwenReport,
  decodeJwtPayload,
  isUsageFileOlderThanCutoff,
  normalizeMemberType,
  parseQwenCredentials,
  readQwenLocalStats,
  type ProfileCacheEntry,
} from "../qwen.js";
import { fakeFetch, json } from "./helpers.js";

const USERINFO_PATH = "https://auth.qwen.ai/api/oauth/userinfo";
const NOW = new Date("2026-12-05T12:00:00.000Z");

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fake-signature`;
}

let dir: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "qwen-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("parseQwenCredentials & decodeJwtPayload & normalizeMemberType", () => {
  it("разбирает реальную структуру subscription_credentials.json", () => {
    const jwt = makeJwt({ sub: "user-42", exp: Math.floor(NOW.getTime() / 1000) + 600 });
    const creds = parseQwenCredentials(
      JSON.stringify({
        baseUrl: "https://auth.qwen.ai",
        tokens: {
          access_token: jwt,
          refresh_token: "refresh-secret-value",
          expiresAt: NOW.getTime() + 600_000,
        },
      }),
    );
    expect(creds.accessToken).toBe(jwt);
    expect(creds.hasRefreshToken).toBe(true);
    expect(creds.expiresAtMs).toBe(NOW.getTime() + 600_000);
    expect(JSON.stringify(creds)).not.toContain("refresh-secret-value");

    const claims = decodeJwtPayload(jwt);
    expect(claims.sub).toBe("user-42");
    expect(claims.expMs).toBe(Math.floor(NOW.getTime() / 1000) * 1000 + 600_000);
  });

  it("нормализует member_type", () => {
    expect(normalizeMemberType("plus")).toBe("Plus");
    expect(normalizeMemberType("PRO")).toBe("Pro");
    expect(normalizeMemberType("lite")).toBe("Lite");
    expect(normalizeMemberType("  ")).toBeNull();
  });
});

describe("isUsageFileOlderThanCutoff & readQwenLocalStats", () => {
  it("поддерживает и месячные (YYYY-MM), и дневные (YYYY-MM-DD) имена файлов", () => {
    const nowMs = Date.parse("2026-12-05T12:00:00Z");
    expect(isUsageFileOlderThanCutoff("token-usage-2026-12.jsonl", nowMs)).toBe(false);
    expect(isUsageFileOlderThanCutoff("token-usage-2026-11.jsonl", nowMs)).toBe(false);
    expect(isUsageFileOlderThanCutoff("token-usage-2026-10.jsonl", nowMs)).toBe(true);
    expect(isUsageFileOlderThanCutoff("token-usage-2026-12-01.jsonl", nowMs)).toBe(false);
    expect(isUsageFileOlderThanCutoff("token-usage-2026-11-20.jsonl", nowMs)).toBe(true);
  });

  it("считает окна 5ч и 7д по реальному формату token-usage-*.jsonl", async () => {
    const usageDir = join(dir, "usage");
    await mkdir(usageDir, { recursive: true });
    const lines = [
      // В пределах 5ч (2 часа назад)
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-12-05T10:00:00.000Z",
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        authType: "qwen-subscription",
      }),
      // В пределах 7д, но старше 5ч (2 дня назад)
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-12-03T08:30:58.134Z",
        inputTokens: 48358,
        outputTokens: 573,
        totalTokens: 48931,
        authType: "qwen-subscription",
      }),
      // Старше 7д (10 дней назад) — не должен попасть
      JSON.stringify({
        schemaVersion: 1,
        timestamp: "2026-11-25T08:00:00.000Z",
        inputTokens: 9999,
        outputTokens: 1111,
        totalTokens: 11110,
      }),
      // Битая строка — пропускается
      "{broken-json",
    ];
    await writeFile(join(usageDir, "token-usage-2026-12.jsonl"), lines.join("\n"));

    const stats = await readQwenLocalStats(dir, NOW);
    expect(stats).toEqual({
      last5h: { requests: 1, totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
      last7d: { requests: 2, totalTokens: 50131, inputTokens: 49358, outputTokens: 773 },
      truncated: false,
    });
  });

  it("фильтрует строки по authType/auth_type: учитывает только qwen-subscription и легаси без authType", async () => {
    const usageDir = join(dir, "usage");
    await mkdir(usageDir, { recursive: true });
    const lines = [
      // qwen-subscription -> учитывается (5ч и 7д)
      JSON.stringify({
        timestamp: "2026-12-05T11:00:00.000Z",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        authType: "qwen-subscription",
      }),
      // qwen-subscription с пробелами и snake_case -> учитывается (7д)
      JSON.stringify({
        timestamp: "2026-12-04T11:00:00.000Z",
        inputTokens: 200,
        outputTokens: 100,
        totalTokens: 300,
        auth_type: " qwen-subscription ",
      }),
      // openai -> пропускается
      JSON.stringify({
        timestamp: "2026-12-05T11:10:00.000Z",
        inputTokens: 5000,
        outputTokens: 2000,
        totalTokens: 7000,
        authType: "openai",
      }),
      // api-key (snake_case) -> пропускается
      JSON.stringify({
        timestamp: "2026-12-05T11:20:00.000Z",
        inputTokens: 4000,
        outputTokens: 1000,
        totalTokens: 5000,
        auth_type: "api-key",
      }),
      // qwen-oauth (другой режим авторизации Qwen) -> пропускается
      JSON.stringify({
        timestamp: "2026-12-05T11:22:00.000Z",
        inputTokens: 3000,
        outputTokens: 500,
        totalTokens: 3500,
        authType: "qwen-oauth",
      }),
      // пустой authType + не-подписочный auth_type -> пропускается
      JSON.stringify({
        timestamp: "2026-12-05T11:25:00.000Z",
        inputTokens: 2000,
        outputTokens: 500,
        totalTokens: 2500,
        authType: "  ",
        auth_type: "openai",
      }),
      // легаси без authType -> учитывается (5ч и 7д)
      JSON.stringify({
        timestamp: "2026-12-05T11:30:00.000Z",
        inputTokens: 30,
        outputTokens: 20,
        totalTokens: 50,
      }),
      // легаси с authType: null / пустой строкой -> учитывается (7д)
      JSON.stringify({
        timestamp: "2026-12-03T11:30:00.000Z",
        inputTokens: 40,
        outputTokens: 10,
        totalTokens: 50,
        authType: null,
      }),
      JSON.stringify({
        timestamp: "2026-12-03T11:40:00.000Z",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        authType: "   ",
      }),
    ];
    await writeFile(join(usageDir, "token-usage-2026-12.jsonl"), lines.join("\n"));

    const stats = await readQwenLocalStats(dir, NOW);
    expect(stats).toEqual({
      last5h: { requests: 2, totalTokens: 200, inputTokens: 130, outputTokens: 70 },
      last7d: { requests: 5, totalTokens: 565, inputTokens: 380, outputTokens: 185 },
      truncated: false,
    });
  });

  it("более 16 файлов -> выставляет truncated=true", async () => {
    const usageDir = join(dir, "usage");
    await mkdir(usageDir, { recursive: true });
    for (let i = 1; i <= 17; i += 1) {
      await writeFile(
        join(usageDir, `token-usage-2026-12-part-${String(i).padStart(2, "0")}.jsonl`),
        JSON.stringify({ timestamp: "2026-12-05T11:00:00.000Z", inputTokens: 10, outputTokens: 5, totalTokens: 15 }) + "\n",
      );
    }
    const stats = await readQwenLocalStats(dir, NOW);
    expect(stats.truncated).toBe(true);
    expect(stats.last5h.requests).toBe(16);
  });

  it("файл больше 4 MiB -> читает хвост (пропуская обрезанную строку) и ставит truncated=true", async () => {
    const usageDir = join(dir, "usage");
    await mkdir(usageDir, { recursive: true });
    const oldLine =
      JSON.stringify({
        timestamp: "2026-12-05T11:00:00.000Z",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        pad: "a".repeat(200),
      }) + "\n";
    const repeatCount = Math.ceil((4.5 * 1024 * 1024) / oldLine.length);
    const bigContent =
      oldLine.repeat(repeatCount) +
      JSON.stringify({
        timestamp: "2026-12-05T11:30:00.000Z",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
      }) +
      "\n";
    await writeFile(join(usageDir, "token-usage-2026-12.jsonl"), bigContent);
    const stats = await readQwenLocalStats(dir, NOW);
    expect(stats.truncated).toBe(true);
    expect(stats.last5h.requests).toBeGreaterThan(0);
    expect(stats.last5h.totalTokens).toBeGreaterThanOrEqual(150);
  });
});

describe("collectQwenReport", () => {
  it("нет QWEN_HOME и бинарника -> not_installed", async () => {
    const { impl, calls } = fakeFetch({});
    const report = await collectQwenReport(signal, {
      env: { QWEN_HOME: join(dir, "missing"), PATH: join(dir, "empty-bin") },
      homedir: join(dir, "empty-home"),
      fetchImpl: impl,
      now: NOW,
      profileCache: new Map(),
    });
    expect(report).toEqual({ status: "not_installed" });
    expect(calls).toHaveLength(0);
  });

  it("settings.json с режимом openai (не qwen-subscription) -> unauthenticated", async () => {
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ security: { auth: { selectedType: "openai" } } }),
    );
    const { impl, calls } = fakeFetch({});
    const report = await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: NOW,
      profileCache: new Map(),
    });
    expect(report).toEqual({ status: "unauthenticated" });
    expect(calls).toHaveLength(0);
  });

  it("валидный токен -> запрашивает userinfo, кэширует на 15 мин, forceProfile обновляет, файлы read-only", async () => {
    const jwt = makeJwt({ sub: "sub-123", exp: Math.floor(NOW.getTime() / 1000) + 900 });
    const credContent = JSON.stringify({
      tokens: {
        access_token: jwt,
        refresh_token: "ref-tok",
        expiresAt: NOW.getTime() + 900_000,
      },
    });
    const credPath = join(dir, "subscription_credentials.json");
    await writeFile(credPath, credContent);

    const { impl, calls } = fakeFetch({
      [USERINFO_PATH]: () => json({ email: "alice@qwen.test", member_type: "plus" }),
    });
    const cache = new Map<string, ProfileCacheEntry>();

    const first = await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: NOW,
      profileCache: cache,
    });
    expect(qwenReportSchema.safeParse(first).success).toBe(true);
    expect(first).toMatchObject({
      status: "ok",
      accountKey: "qwen:subscription:sub-123",
      accountEmail: "alice@qwen.test",
      memberType: "Plus",
      tokenExpired: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].redirect).toBe("error");
    expect(calls[0].headers.authorization).toBe(`Bearer ${jwt}`);

    // Второй вызов через 5 минут — из in-worker кэша, без сети.
    await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: new Date(NOW.getTime() + 5 * 60_000),
      profileCache: cache,
    });
    expect(calls).toHaveLength(1);

    // С forceProfile=true — снова идёт в userinfo.
    await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: new Date(NOW.getTime() + 5 * 60_000),
      profileCache: cache,
      forceProfile: true,
    });
    expect(calls).toHaveLength(2);

    // Строго read-only: файл учётных данных не менялся.
    expect(await readFile(credPath, "utf8")).toBe(credContent);
  });

  it("истёкший access_token + refresh_token -> ok (tokenExpired=true), без сети и без refresh", async () => {
    const jwt = makeJwt({ sub: "sub-exp", exp: Math.floor(NOW.getTime() / 1000) - 10 });
    await writeFile(
      join(dir, "subscription_credentials.json"),
      JSON.stringify({
        tokens: {
          access_token: jwt,
          refresh_token: "ref-tok",
          expiresAt: NOW.getTime() - 10_000,
        },
      }),
    );
    const { impl, calls } = fakeFetch({});
    const report = await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: NOW,
      profileCache: new Map(),
    });
    expect(report).toMatchObject({
      status: "ok",
      accountKey: "qwen:subscription:sub-exp",
      accountEmail: null,
      memberType: null,
      tokenExpired: true,
    });
    expect(calls).toHaveLength(0);
  });

  it("истёкший access_token БЕЗ refresh_token -> expired", async () => {
    const jwt = makeJwt({ sub: "sub-noref", exp: Math.floor(NOW.getTime() / 1000) - 10 });
    await writeFile(
      join(dir, "subscription_credentials.json"),
      JSON.stringify({
        tokens: {
          access_token: jwt,
          expiresAt: NOW.getTime() - 10_000,
        },
      }),
    );
    const { impl, calls } = fakeFetch({});
    expect(
      await collectQwenReport(signal, {
        env: { QWEN_HOME: dir },
        fetchImpl: impl,
        now: NOW,
        profileCache: new Map(),
      }),
    ).toEqual({
      status: "expired",
      accountKey: "qwen:subscription:sub-noref",
    });
    expect(calls).toHaveLength(0);
  });

  it("HTTP 401 от userinfo: с refresh_token -> ok(tokenExpired=true), без refresh_token -> expired", async () => {
    const jwt = makeJwt({ sub: "sub-401", exp: Math.floor(NOW.getTime() / 1000) + 900 });
    const { impl } = fakeFetch({ [USERINFO_PATH]: () => json({}, 401) });

    await writeFile(
      join(dir, "subscription_credentials.json"),
      JSON.stringify({
        tokens: { access_token: jwt, refresh_token: "ref", expiresAt: NOW.getTime() + 900_000 },
      }),
    );
    const withRefresh = await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: NOW,
      profileCache: new Map(),
    });
    expect(withRefresh).toMatchObject({
      status: "ok",
      accountKey: "qwen:subscription:sub-401",
      tokenExpired: true,
    });

    await writeFile(
      join(dir, "subscription_credentials.json"),
      JSON.stringify({
        tokens: { access_token: jwt, expiresAt: NOW.getTime() + 900_000 },
      }),
    );
    const withoutRefresh = await collectQwenReport(signal, {
      env: { QWEN_HOME: dir },
      fetchImpl: impl,
      now: NOW,
      profileCache: new Map(),
    });
    expect(withoutRefresh).toEqual({
      status: "expired",
      accountKey: "qwen:subscription:sub-401",
    });
  });

  it("строго read-only: subscription_credentials.json не модифицируется при tokenExpired и 401, токены не утекают", async () => {
    const { chmod, stat } = await import("node:fs/promises");
    const jwt = makeJwt({ sub: "sub-ro", exp: Math.floor(NOW.getTime() / 1000) - 60 });
    const credContent = JSON.stringify({
      tokens: {
        access_token: jwt,
        refresh_token: "super-secret-qwen-refresh",
        expiresAt: NOW.getTime() - 60_000,
      },
    });
    const credPath = join(dir, "subscription_credentials.json");
    await writeFile(credPath, credContent);
    await chmod(credPath, 0o444);
    const beforeStat = await stat(credPath);

    try {
      const { impl, calls } = fakeFetch({ [USERINFO_PATH]: () => json({}, 401) });
      const report = await collectQwenReport(signal, {
        env: { QWEN_HOME: dir },
        fetchImpl: impl,
        now: NOW,
        profileCache: new Map(),
      });
      expect(report).toMatchObject({
        status: "ok",
        accountKey: "qwen:subscription:sub-ro",
        tokenExpired: true,
      });
      expect(calls).toHaveLength(0);
      const afterStat = await stat(credPath);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(await readFile(credPath, "utf8")).toBe(credContent);
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(jwt);
      expect(serialized).not.toContain("super-secret-qwen-refresh");
    } finally {
      await chmod(credPath, 0o600);
    }
  });
});
