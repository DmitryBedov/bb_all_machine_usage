// Сбор квоты DeepSeek Harness (DSH) на машине, где он установлен.
// Работает внутри host entry: токены читаются из DSH_HOME и не покидают машину,
// наружу уходят только балансы и суммы расхода.
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { DshReport } from "./contract.js";

const ACCOUNT_KEY = "deepseek-account-platform/default";
const API_ORIGIN = "https://api.deepseek.com";
const MAX_BODY_BYTES = 1_000_000;
/** Таймаут одного запроса к DeepSeek: host call ждёт 30 с, запросов до трёх. */
const REQUEST_TIMEOUT_MS = 8_000;
/** Куда можно отправлять токен аккаунта. Другой issuer DSH добавлять явно. */
const TRUSTED_ACCOUNT_ORIGINS = new Set(["https://platform.deepseek.com"]);
/** Календарь платформы DeepSeek (расход по дням) ведётся в UTC+8. */
const PLATFORM_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface DshCredentials {
  account: { token: string; origin: string } | null;
  apiKey: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type DshAuthMode = "account" | "api_key";

/**
 * Стабильный ключ аккаунта DSH (только SHA-256, без секретов),
 * привязанный строго к способу авторизации, которым получен отчёт.
 */
export function dshAccountKey(
  credentials: DshCredentials,
  mode?: DshAuthMode,
): string | null {
  if (mode === "account") {
    return credentials.account !== null
      ? `dsh:token:${sha256Hex(`bb-usage:dsh:token:v1:${credentials.account.origin}\0${credentials.account.token}`)}`
      : null;
  }
  if (mode === "api_key") {
    return credentials.apiKey !== null
      ? `dsh:apikey:${sha256Hex(`bb-usage:dsh:apikey:v1:${credentials.apiKey}`)}`
      : null;
  }
  if (credentials.account !== null) {
    return `dsh:token:${sha256Hex(`bb-usage:dsh:token:v1:${credentials.account.origin}\0${credentials.account.token}`)}`;
  }
  if (credentials.apiKey !== null) {
    return `dsh:apikey:${sha256Hex(`bb-usage:dsh:apikey:v1:${credentials.apiKey}`)}`;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Токен аккаунта отправляем только на известный origin платформы DeepSeek. */
export function trustedOrigin(issuer: string): string | null {
  try {
    const url = new URL(issuer);
    if (url.username || url.password || url.port) return null;
    return TRUSTED_ACCOUNT_ORIGINS.has(url.origin) ? url.origin : null;
  } catch {
    return null;
  }
}

/** Разбирает $DSH_HOME/.credentials.yaml: вход через аккаунт и ключ API. */
export function parseDshCredentials(text: string): DshCredentials {
  // logLevel "error": ошибки бросаются, а предупреждения (они печатают
  // фрагмент исходника, то есть токен, в stderr) подавлены.
  const doc: unknown = parseYaml(text, { logLevel: "error" });
  const records = isRecord(doc) && isRecord(doc.records) ? doc.records : {};
  const refs = isRecord(doc) && isRecord(doc.refs) ? doc.refs : {};
  let account: DshCredentials["account"] = null;
  const grant = records[ACCOUNT_KEY];
  if (isRecord(grant) && isRecord(grant.payload)) {
    const { token, issuer } = grant.payload;
    const origin = typeof issuer === "string" ? trustedOrigin(issuer) : null;
    if (typeof token === "string" && token.length > 0 && origin !== null) {
      account = { token, origin };
    }
  }
  const rawKey = refs.DEEPSEEK_API_KEY;
  const apiKey =
    typeof rawKey === "string" && rawKey.trim().length > 0
      ? rawKey.trim()
      : null;
  return { account, apiKey };
}

const decimal = z
  .union([z.string(), z.number()])
  .transform((value) => Number(value))
  .refine((value) => Number.isFinite(value), "not a number");

const walletRow = z.object({ currency: z.string().min(1), balance: decimal });
const summarySchema = z.object({
  normal_wallets: z.array(walletRow),
  bonus_wallets: z.array(walletRow).default([]),
});
const costSchema = z.array(
  z.object({
    currency: z.string().min(1),
    total: z.array(
      z.object({
        usage: z.array(z.object({ amount: decimal })),
      }),
    ),
  }),
);
const apiBalanceSchema = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(
    z.object({
      currency: z.string().min(1),
      total_balance: decimal,
      granted_balance: decimal,
    }),
  ),
});

export type DshSummary = z.infer<typeof summarySchema>;

/** Кошельки из get_user_summary: баланс = пополнения + бонусы. */
export function walletsFromSummary(
  summary: DshSummary,
): Extract<DshReport, { status: "ok" }>["wallets"] {
  const byCurrency = new Map<string, { balance: number; bonus: number }>();
  for (const row of summary.normal_wallets) {
    const entry = byCurrency.get(row.currency) ?? { balance: 0, bonus: 0 };
    entry.balance += row.balance;
    byCurrency.set(row.currency, entry);
  }
  for (const row of summary.bonus_wallets) {
    const entry = byCurrency.get(row.currency) ?? { balance: 0, bonus: 0 };
    entry.balance += row.balance;
    entry.bonus += row.balance;
    byCurrency.set(row.currency, entry);
  }
  return sortCurrencies(
    [...byCurrency].map(([currency, value]) => ({ currency, ...value })),
  );
}

/** Расход за месяц из /api/v0/usage/cost: сумма по всем моделям и типам. */
export function spendFromCost(
  cost: z.infer<typeof costSchema>,
): { currency: string; amount: number }[] {
  return sortCurrencies(
    cost.map((row) => ({
      currency: row.currency,
      amount: row.total
        .flatMap((model) => model.usage)
        .reduce((sum, item) => sum + item.amount, 0),
    })),
  );
}

function sortCurrencies<T extends { currency: string }>(rows: T[]): T[] {
  const rank = (currency: string) =>
    currency === "USD" ? 0 : currency === "CNY" ? 1 : 2;
  return rows.sort(
    (a, b) =>
      rank(a.currency) - rank(b.currency) ||
      a.currency.localeCompare(b.currency),
  );
}

/** Текущий месяц платформы и момент его окончания. */
export function platformMonth(now: Date): {
  year: number;
  month: number;
  label: string;
  resetsAt: string;
} {
  const shifted = new Date(now.getTime() + PLATFORM_UTC_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const nextStart =
    Date.UTC(year, month, 1) - PLATFORM_UTC_OFFSET_MS; // month — уже следующий (0-based)
  return {
    year,
    month,
    label: `${year}-${String(month).padStart(2, "0")}`,
    resetsAt: new Date(nextStart).toISOString(),
  };
}

class Unauthorized extends Error {}
/** Ошибка с текстом, который можно показать пользователю (без секретов). */
class DshError extends Error {}

type Fetch = typeof fetch;

async function readJson(
  fetchImpl: Fetch,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", ...headers },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
  if (response.status === 401) {
    await response.body?.cancel();
    throw new Unauthorized();
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new DshError(`DeepSeek ответил HTTP ${response.status}.`);
  }
  const text = await readBounded(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DshError("DeepSeek вернул не JSON.");
  }
}

/** Читает тело потоком и обрывает его, как только превышен лимит байт. */
async function readBounded(response: Response): Promise<string> {
  const tooLarge = () => new DshError("DeepSeek вернул слишком большой ответ.");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const envelopeSchema = z.object({
  code: z.number(),
  data: z
    .object({ biz_code: z.number(), biz_data: z.unknown() })
    .nullish(),
});

/** Ответ платформы обёрнут в { code, data: { biz_code, biz_data } }. */
async function platformGet(
  fetchImpl: Fetch,
  origin: string,
  path: string,
  token: string,
  signal: AbortSignal,
): Promise<unknown> {
  const body = await readJson(
    fetchImpl,
    `${origin}${path}`,
    { "x-dsh-auth-token": token },
    signal,
  );
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) throw new DshError("Неожиданный ответ платформы DeepSeek.");
  if (envelope.data.code === 40003) throw new Unauthorized();
  if (envelope.data.code !== 0 || envelope.data.data?.biz_code !== 0) {
    throw new DshError(`Платформа DeepSeek вернула код ${envelope.data.code}.`);
  }
  return envelope.data.data.biz_data;
}

async function readByAccount(
  fetchImpl: Fetch,
  account: NonNullable<DshCredentials["account"]>,
  accountKey: string | null,
  now: Date,
  signal: AbortSignal,
): Promise<DshReport> {
  const summary = summarySchema.safeParse(
    await platformGet(
      fetchImpl,
      account.origin,
      "/api/v0/users/get_user_summary",
      account.token,
      signal,
    ),
  );
  if (!summary.success) throw new DshError("Неожиданный формат баланса DeepSeek.");
  const month = platformMonth(now);
  let monthSpend: { currency: string; amount: number }[] | null = null;
  try {
    const cost = costSchema.safeParse(
      await platformGet(
        fetchImpl,
        account.origin,
        `/api/v0/usage/cost?month=${month.month}&year=${month.year}`,
        account.token,
        signal,
      ),
    );
    if (cost.success) monthSpend = spendFromCost(cost.data);
  } catch (error) {
    // Без расхода баланс всё равно полезен; потерю сессии не скрываем.
    if (error instanceof Unauthorized) throw error;
  }
  return {
    status: "ok",
    accountKey,
    auth: "account",
    accountIssue: null,
    wallets: walletsFromSummary(summary.data),
    month: monthSpend === null ? null : month.label,
    monthSpend,
    monthResetsAt: monthSpend === null ? null : month.resetsAt,
  };
}

async function readByApiKey(
  fetchImpl: Fetch,
  apiKey: string,
  accountKey: string | null,
  signal: AbortSignal,
): Promise<DshReport> {
  const parsed = apiBalanceSchema.safeParse(
    await readJson(
      fetchImpl,
      `${API_ORIGIN}/user/balance`,
      { authorization: `Bearer ${apiKey}` },
      signal,
    ),
  );
  if (!parsed.success) throw new DshError("Неожиданный формат баланса DeepSeek.");
  return {
    status: "ok",
    accountKey,
    auth: "api_key",
    accountIssue: null,
    wallets: sortCurrencies(
      parsed.data.balance_infos.map((row) => ({
        currency: row.currency,
        balance: row.total_balance,
        bonus: row.granted_balance,
      })),
    ),
    month: null,
    monthSpend: null,
    monthResetsAt: null,
  };
}

function failureReport(
  error: unknown,
  mode: "account" | "api_key",
  accountKey: string | null,
): DshReport {
  if (error instanceof Unauthorized) {
    // Сессия бывает только у аккаунта; неверный ключ — это «нет входа».
    return mode === "account"
      ? { status: "expired", accountKey }
      : { status: "unauthenticated" };
  }
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return { status: "error", message: "DeepSeek не ответил вовремя.", accountKey };
  }
  return {
    status: "error",
    message:
      error instanceof DshError ? error.message : "Не удалось связаться с DeepSeek.",
    accountKey,
  };
}

/**
 * Квота по учётным данным DSH: сначала аккаунт, затем ключ API.
 * На ключ откатываемся при любой ошибке аккаунта и сообщаем причину.
 */
export async function reportFromCredentials(
  credentials: DshCredentials,
  options: { fetchImpl?: Fetch; now?: Date; signal: AbortSignal },
): Promise<DshReport> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  if (credentials.account === null && credentials.apiKey === null) {
    return { status: "unauthenticated" };
  }
  const accountModeKey = dshAccountKey(credentials, "account");
  const apiKeyModeKey = dshAccountKey(credentials, "api_key");
  let accountError: unknown = null;
  if (credentials.account !== null) {
    try {
      return await readByAccount(
        fetchImpl,
        credentials.account,
        accountModeKey,
        now,
        options.signal,
      );
    } catch (error) {
      if (credentials.apiKey === null || options.signal.aborted) {
        return failureReport(error, "account", accountModeKey);
      }
      accountError = error;
    }
  }
  try {
    const report = await readByApiKey(
      fetchImpl,
      credentials.apiKey as string,
      apiKeyModeKey,
      options.signal,
    );
    return report.status === "ok" && accountError !== null
      ? {
          ...report,
          accountIssue:
            accountError instanceof Unauthorized ? "expired" : "failed",
        }
      : report;
  } catch (error) {
    // Ключ тоже не сработал: важнее сообщить о проблеме аккаунта.
    return accountError !== null
      ? failureReport(accountError, "account", accountModeKey)
      : failureReport(error, "api_key", apiKeyModeKey);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function onPath(command: string): Promise<boolean> {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const names =
    process.platform === "win32" ? [`${command}.cmd`, `${command}.exe`] : [command];
  for (const dir of dirs) {
    for (const name of names) {
      if (await exists(join(dir, name))) return true;
    }
  }
  return false;
}

/** Полный отчёт для этой машины. HOME может быть не задан: берём homedir(). */
export async function collectDshReport(signal: AbortSignal): Promise<DshReport> {
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  if (!(await exists(dshHome)) && !(await onPath("dsh"))) {
    return { status: "not_installed" };
  }
  let text: string;
  try {
    text = await readFile(join(dshHome, ".credentials.yaml"), "utf8");
  } catch {
    return { status: "unauthenticated" };
  }
  let credentials: DshCredentials;
  try {
    credentials = parseDshCredentials(text);
  } catch {
    return {
      status: "error",
      message: "Не удалось прочитать учётные данные DSH.",
      accountKey: null,
    };
  }
  return reportFromCredentials(credentials, { signal });
}
