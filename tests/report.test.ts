// reportFromCredentials с подменённым fetch: разбор ответов DeepSeek,
// откат на ключ API, ошибки и то, куда уходит токен.
import { describe, expect, it } from "vitest";
import { dshReportSchema } from "../contract.js";
import { dshAccountKey, reportFromCredentials, type DshCredentials, parseDshCredentials } from "../dsh.js";
import {
  API_BALANCE,
  API_KEY,
  BALANCE_PATH,
  COST_BIZ,
  COST_PATH,
  envelope,
  fakeFetch,
  ISSUER,
  json,
  SUMMARY_BIZ,
  SUMMARY_PATH,
  TOKEN,
} from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const account = { token: TOKEN, origin: ISSUER };
const ACCOUNT_KEY_TOKEN = dshAccountKey({ account, apiKey: null });
const ACCOUNT_KEY_API = dshAccountKey({ account: null, apiKey: API_KEY });

function run(credentials: DshCredentials, fetchImpl: typeof fetch, signal?: AbortSignal) {
  return reportFromCredentials(credentials, {
    fetchImpl,
    now: NOW,
    signal: signal ?? new AbortController().signal,
  });
}

describe("reportFromCredentials: вход через аккаунт", () => {
  it("баланс = обычный + бонусный, расход суммируется по моделям и типам, USD перед CNY", async () => {
    const summary = {
      ...SUMMARY_BIZ,
      // CNY идёт первым, чтобы проверить сортировку; бонус USD ненулевой.
      normal_wallets: [SUMMARY_BIZ.normal_wallets[1], SUMMARY_BIZ.normal_wallets[0]],
      bonus_wallets: [{ currency: "USD", balance: "1.5", token_estimation: "0" }],
    };
    const { impl, calls } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(summary),
      [COST_PATH]: () => envelope(COST_BIZ),
    });
    const report = await run({ account, apiKey: null }, impl);
    expect(dshReportSchema.safeParse(report).success).toBe(true);
    if (report.status !== "ok") throw new Error(`status ${report.status}`);
    expect(report.auth).toBe("account");
    expect(report.accountKey).toBe(ACCOUNT_KEY_TOKEN);
    expect(report.accountKey).toMatch(/^dsh:token:[0-9a-f]{64}$/u);
    expect(report.accountKey).not.toContain(TOKEN);
    expect(report.wallets.map((w) => w.currency)).toEqual(["USD", "CNY"]);
    expect(report.wallets[0].balance).toBeCloseTo(21.342296582 + 1.5, 9);
    expect(report.wallets[0].bonus).toBe(1.5);
    expect(report.wallets[1]).toEqual({ currency: "CNY", balance: 9.53, bonus: 0 });
    expect(report.monthSpend?.map((s) => s.currency)).toEqual(["USD", "CNY"]);
    expect(report.monthSpend?.[0].amount).toBeCloseTo(1.65, 9);
    expect(report.monthSpend?.[1].amount).toBeCloseTo(5.39, 9);
    expect(report.month).toBe("2026-11");
    expect(report.monthResetsAt).toBe("2026-11-30T16:00:00.000Z");

    const costCall = calls.find((c) => c.url.startsWith(COST_PATH));
    expect(costCall).toBeDefined();
    const costUrl = new URL(costCall!.url);
    expect(costUrl.searchParams.get("month")).toBe("11");
    expect(costUrl.searchParams.get("year")).toBe("2026");
  });

  it("месяц для /usage/cost считается по UTC+8", async () => {
    const { impl, calls } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
      [COST_PATH]: () => envelope(COST_BIZ),
    });
    const report = await reportFromCredentials(
      { account, apiKey: null },
      { fetchImpl: impl, now: new Date("2026-12-31T16:30:00Z"), signal: new AbortController().signal },
    );
    const costUrl = new URL(calls.find((c) => c.url.startsWith(COST_PATH))!.url);
    expect(costUrl.searchParams.get("month")).toBe("1");
    expect(costUrl.searchParams.get("year")).toBe("2027");
    expect(report).toMatchObject({ status: "ok", month: "2027-01" });
  });

  it("HTTP 401 на сводке -> expired", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => json({ code: 401 }, 401),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "expired",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("code 40003 в обёртке -> expired", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => json({ code: 40003, msg: "token expired", data: null }),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "expired",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("40003 на /usage/cost тоже означает потерю сессии", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
      [COST_PATH]: () => json({ code: 40003, msg: "", data: null }),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "expired",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("истёкший аккаунт + ключ -> откат на ключ API", async () => {
    const { impl, calls } = fakeFetch({
      [SUMMARY_PATH]: () => json({ code: 40003, msg: "", data: null }),
      [BALANCE_PATH]: () => json(API_BALANCE),
    });
    const report = await run({ account, apiKey: API_KEY }, impl);
    expect(report).toEqual({
      status: "ok",
      accountKey: ACCOUNT_KEY_API,
      auth: "api_key",
      accountIssue: "expired",
      wallets: [{ currency: "USD", balance: 21.34, bonus: 0 }],
      month: null,
      monthSpend: null,
      monthResetsAt: null,
    });
    expect(calls.map((c) => c.url)).toEqual([SUMMARY_PATH, BALANCE_PATH]);
  });

  it("истёкший аккаунт + ключ, который тоже не принят -> expired", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => json({}, 401),
      [BALANCE_PATH]: () => json({}, 401),
    });
    expect(await run({ account, apiKey: API_KEY }, impl)).toEqual({
      status: "expired",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("сбой /usage/cost (не 401) не ломает баланс: monthSpend = null", async () => {
    for (const costResponse of [
      () => json({ error: "boom" }, 500),
      () => json({ code: 5000, msg: "", data: null }),
      () => envelope({ unexpected: true }),
      () => new Response("<html>", { status: 200 }),
    ]) {
      const { impl } = fakeFetch({
        [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
        [COST_PATH]: costResponse,
      });
      const report = await run({ account, apiKey: null }, impl);
      expect(report).toMatchObject({
        status: "ok",
        auth: "account",
        month: null,
        monthSpend: null,
        monthResetsAt: null,
      });
      if (report.status === "ok") expect(report.wallets).toHaveLength(2);
    }
  });

  it("сетевой сбой /usage/cost тоже не ломает баланс", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
      [COST_PATH]: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await run({ account, apiKey: null }, impl)).toMatchObject({
      status: "ok",
      monthSpend: null,
    });
  });

  it("HTTP 500 на сводке -> error без токена и ключа в сообщении", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => new Response(`internal error for ${TOKEN}`, { status: 500 }),
    });
    const report = await run({ account, apiKey: null }, impl);
    expect(report).toEqual({
      status: "error",
      message: "DeepSeek ответил HTTP 500.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("сетевая ошибка с секретом в тексте не попадает в message", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => {
        throw new TypeError(`Headers: invalid value ${TOKEN}`);
      },
    });
    const report = await run({ account, apiKey: API_KEY }, impl);
    expect(report.status).toBe("error");
    const message = report.status === "error" ? report.message : "";
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(API_KEY);
    expect(message).toBe("Не удалось связаться с DeepSeek.");
  });

  it("ненулевой code платформы (не 40003) + ключ -> баланс по ключу, accountIssue=failed", async () => {
    const { impl, calls } = fakeFetch({
      [SUMMARY_PATH]: () => json({ code: 5001, msg: "", data: null }),
      [BALANCE_PATH]: () => json(API_BALANCE),
    });
    const report = await run({ account, apiKey: API_KEY }, impl);
    expect(report).toMatchObject({
      status: "ok",
      auth: "api_key",
      accountKey: ACCOUNT_KEY_API,
      accountIssue: "failed",
    });
    expect(calls.map((c) => c.url)).toEqual([SUMMARY_PATH, BALANCE_PATH]);
  });

  it("ненулевой code платформы без ключа -> error", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => json({ code: 5001, msg: "", data: null }),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "error",
      message: "Платформа DeepSeek вернула код 5001.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("сбой аккаунта и сбой ключа -> сообщается ошибка аккаунта", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => json({}, 503),
      [BALANCE_PATH]: () => json({}, 500),
    });
    expect(await run({ account, apiKey: API_KEY }, impl)).toEqual({
      status: "error",
      message: "DeepSeek ответил HTTP 503.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("ответ больше лимита обрывается, тело не читается целиком", async () => {
    const big = "x".repeat(1_100_000);
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => new Response(big, { status: 200 }),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "error",
      message: "DeepSeek вернул слишком большой ответ.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("ответ сводки не по схеме -> error", async () => {
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => envelope({ normal_wallets: [{ currency: "USD", balance: "abc" }] }),
    });
    expect(await run({ account, apiKey: null }, impl)).toEqual({
      status: "error",
      message: "Неожиданный формат баланса DeepSeek.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("отменённый signal -> error «не ответил вовремя»", async () => {
    const controller = new AbortController();
    const { impl } = fakeFetch({
      [SUMMARY_PATH]: () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    expect(await run({ account, apiKey: null }, impl, controller.signal)).toEqual({
      status: "error",
      message: "DeepSeek не ответил вовремя.",
      accountKey: ACCOUNT_KEY_TOKEN,
    });
  });

  it("x-dsh-auth-token уходит только на origin из issuer, Bearer — только на api.deepseek.com", async () => {
    const { impl, calls } = fakeFetch({
      [SUMMARY_PATH]: () => json({}, 401),
      [BALANCE_PATH]: () => json(API_BALANCE),
    });
    await run({ account, apiKey: API_KEY }, impl);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const origin = new URL(call.url).origin;
      expect(call.redirect).toBe("error");
      if (call.headers["x-dsh-auth-token"] !== undefined) {
        expect(origin).toBe(ISSUER);
        expect(call.headers["x-dsh-auth-token"]).toBe(TOKEN);
      }
      if (call.headers.authorization !== undefined) {
        expect(origin).toBe("https://api.deepseek.com");
        expect(call.headers.authorization).toBe(`Bearer ${API_KEY}`);
      }
    }
    expect(calls[0].headers["x-dsh-auth-token"]).toBe(TOKEN);
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[1].headers["x-dsh-auth-token"]).toBeUndefined();
  });

  it("недоверенный issuer из файла: аккаунт игнорируется, токен никуда не уходит", async () => {
    const credentials = parseDshCredentials(
      [
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        `      token: ${TOKEN}`,
        "      issuer: https://platform-beta.deepseek.com",
        "",
      ].join("\n"),
    );
    expect(credentials.account).toBeNull();
    const { impl, calls } = fakeFetch({});
    expect(await run(credentials, impl)).toEqual({ status: "unauthenticated" });
    expect(calls).toHaveLength(0);
  });
});

describe("reportFromCredentials: только ключ API", () => {
  it("баланс из /user/balance, бонус = granted_balance, без расхода", async () => {
    const { impl, calls } = fakeFetch({
      [BALANCE_PATH]: () =>
        json({
          is_available: true,
          balance_infos: [
            { currency: "CNY", total_balance: "9.53", granted_balance: "1.00", topped_up_balance: "8.53" },
            ...API_BALANCE.balance_infos,
          ],
        }),
    });
    const report = await run({ account: null, apiKey: API_KEY }, impl);
    expect(report).toEqual({
      status: "ok",
      accountKey: ACCOUNT_KEY_API,
      auth: "api_key",
      accountIssue: null,
      wallets: [
        { currency: "USD", balance: 21.34, bonus: 0 },
        { currency: "CNY", balance: 9.53, bonus: 1 },
      ],
      month: null,
      monthSpend: null,
      monthResetsAt: null,
    });
    expect(ACCOUNT_KEY_API).toMatch(/^dsh:apikey:[0-9a-f]{64}$/u);
    expect(ACCOUNT_KEY_API).not.toContain(API_KEY);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["x-dsh-auth-token"]).toBeUndefined();
  });

  it("неверный ключ (401) -> unauthenticated (сессии у ключа нет)", async () => {
    const { impl } = fakeFetch({ [BALANCE_PATH]: () => json({}, 401) });
    expect(await run({ account: null, apiKey: API_KEY }, impl)).toEqual({
      status: "unauthenticated",
    });
  });

  it("HTTP 503 -> error без ключа в сообщении", async () => {
    const { impl } = fakeFetch({ [BALANCE_PATH]: () => json({ key: API_KEY }, 503) });
    const report = await run({ account: null, apiKey: API_KEY }, impl);
    expect(report).toEqual({
      status: "error",
      message: "DeepSeek ответил HTTP 503.",
      accountKey: ACCOUNT_KEY_API,
    });
  });
});

describe("reportFromCredentials: нет учётных данных", () => {
  it("unauthenticated и ни одного запроса", async () => {
    const { impl, calls } = fakeFetch({});
    expect(await run({ account: null, apiKey: null }, impl)).toEqual({
      status: "unauthenticated",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("dshAccountKey", () => {
  it("привязывает accountKey строго к способу авторизации без утечки секретов", async () => {
    const onlyApiKey = dshAccountKey({ account: null, apiKey: API_KEY }, "api_key");
    const onlyToken = dshAccountKey({ account, apiKey: null }, "account");
    const account2 = { token: "different-session-token", origin: ISSUER };
    const secondToken = dshAccountKey({ account: account2, apiKey: API_KEY }, "account");
    const apiKeyFromBoth = dshAccountKey({ account, apiKey: API_KEY }, "api_key");

    expect(onlyApiKey).toMatch(/^dsh:apikey:[0-9a-f]{64}$/u);
    expect(onlyToken).toMatch(/^dsh:token:[0-9a-f]{64}$/u);
    expect(secondToken).toMatch(/^dsh:token:[0-9a-f]{64}$/u);
    expect(onlyApiKey).not.toContain(API_KEY);
    expect(onlyToken).not.toContain(TOKEN);
    expect(apiKeyFromBoth).toBe(onlyApiKey);
    expect(onlyToken).not.toBe(onlyApiKey);
    expect(onlyToken).not.toBe(secondToken);
    expect(dshAccountKey({ account: null, apiKey: null })).toBeNull();
    expect(dshAccountKey({ account, apiKey: API_KEY })).toBe(onlyToken);
    expect(dshAccountKey({ account: null, apiKey: API_KEY }, "account")).toBeNull();
    expect(dshAccountKey({ account, apiKey: null }, "api_key")).toBeNull();

    // Два разных аккаунта с одинаковым apiKey при auth: "account" дают РАЗНЫЕ accountKey.
    const { impl: impl1 } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
      [COST_PATH]: () => envelope(COST_BIZ),
    });
    const { impl: impl2 } = fakeFetch({
      [SUMMARY_PATH]: () => envelope(SUMMARY_BIZ),
      [COST_PATH]: () => envelope(COST_BIZ),
    });
    const report1 = await run({ account, apiKey: API_KEY }, impl1);
    const report2 = await run({ account: account2, apiKey: API_KEY }, impl2);
    expect(report1).toMatchObject({
      status: "ok",
      auth: "account",
      accountKey: onlyToken,
    });
    expect(report2).toMatchObject({
      status: "ok",
      auth: "account",
      accountKey: secondToken,
    });
    if (report1.status !== "ok" || report2.status !== "ok") {
      throw new Error("expected ok reports");
    }
    expect(report1.accountKey).not.toBe(report2.accountKey);

    // Вход по api_key даёт dsh:apikey:<sha256>.
    const { impl: implApi } = fakeFetch({
      [BALANCE_PATH]: () => json(API_BALANCE),
    });
    const reportApi = await run({ account: null, apiKey: API_KEY }, implApi);
    expect(reportApi).toMatchObject({
      status: "ok",
      auth: "api_key",
      accountKey: onlyApiKey,
    });
  });
});
