// Общие заготовки для тестов: подменный fetch и реальные формы ответов DeepSeek.
import type { DshReport } from "../contract.js";

export const TOKEN = "secret-account-token-123";
export const API_KEY = "sk-secret-api-key-456";
export const ISSUER = "https://platform.deepseek.com";

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
}

type Route = (url: URL) => Response | Promise<Response>;

/**
 * Подменный fetch: записывает каждый запрос и отвечает по маршрутам.
 * Неизвестный адрес — исключение, чтобы тест не ушёл в сеть незаметно.
 */
export function fakeFetch(routes: Record<string, Route>) {
  const calls: RecordedRequest[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    calls.push({ url: url.toString(), headers, redirect: init?.redirect });
    const route = routes[`${url.origin}${url.pathname}`];
    if (route === undefined) {
      throw new Error(`unexpected request in test: ${url.toString()}`);
    }
    return route(url);
  }) as typeof fetch;
  return { impl, calls };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Обёртка платформы { code, data: { biz_code, biz_data } }. */
export function envelope(bizData: unknown, code = 0, bizCode = 0): Response {
  return json({
    code,
    msg: "",
    data: { biz_code: bizCode, biz_msg: "", biz_data: bizData },
  });
}

export const SUMMARY_BIZ = {
  normal_wallets: [
    { currency: "USD", balance: "21.3422965820000000", token_estimation: "0" },
    { currency: "CNY", balance: "9.53", token_estimation: "0" },
  ],
  bonus_wallets: [{ currency: "USD", balance: "0", token_estimation: "0" }],
  total_costs: [{ currency: "USD", amount: "1.65" }],
};

export const COST_BIZ = [
  {
    currency: "CNY",
    total: [
      {
        model: "deepseek-flash",
        usage: [
          { type: "PROMPT_CACHE_HIT_TOKEN", amount: "2.45" },
          { type: "RESPONSE_TOKEN", amount: "2.94" },
        ],
      },
    ],
    days: [],
  },
  {
    currency: "USD",
    total: [
      {
        model: "deepseek-flash",
        usage: [
          { type: "PROMPT_CACHE_HIT_TOKEN", amount: "0.40" },
          { type: "RESPONSE_TOKEN", amount: "1.00" },
        ],
      },
      {
        model: "deepseek-pro",
        usage: [{ type: "RESPONSE_TOKEN", amount: "0.25" }],
      },
    ],
    days: [],
  },
];

export const API_BALANCE = {
  is_available: true,
  balance_infos: [
    {
      currency: "USD",
      total_balance: "21.34",
      granted_balance: "0.00",
      topped_up_balance: "21.34",
    },
  ],
};

export const SUMMARY_PATH = `${ISSUER}/api/v0/users/get_user_summary`;
export const COST_PATH = `${ISSUER}/api/v0/usage/cost`;
export const BALANCE_PATH = "https://api.deepseek.com/user/balance";

export type OkReport = Extract<DshReport, { status: "ok" }>;

export function okReport(overrides: Partial<OkReport> = {}): OkReport {
  return {
    status: "ok",
    accountKey: null,
    auth: "account",
    accountIssue: null,
    wallets: [{ currency: "USD", balance: 10, bonus: 0 }],
    month: "2026-11",
    monthSpend: [{ currency: "USD", amount: 0 }],
    monthResetsAt: "2026-11-30T16:00:00.000Z",
    ...overrides,
  };
}
