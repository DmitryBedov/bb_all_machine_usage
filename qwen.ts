// Сбор данных Qwen Code (Qwen Subscription) на машине, где он установлен.
// Строго read-only: файлы не изменяются, OAuth refresh не вызывается.
// Токены не покидают машину: наружу уходят только accountKey (из JWT sub),
// email/тариф из userinfo и агрегированные локальные счётчики за 5ч и 7д.
import { access, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { QwenLocalStats, QwenReport, QwenStatsWindow } from "./contract.js";

const USERINFO_URL = "https://auth.qwen.ai/api/oauth/userinfo";
const USERINFO_TIMEOUT_MS = 8_000;
const USERINFO_MAX_BYTES = 256 * 1024;
const CREDENTIALS_MAX_BYTES = 256 * 1024;
const SETTINGS_MAX_BYTES = 64 * 1024;
const PROFILE_CACHE_TTL_MS = 15 * 60_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FILE_SKIP_DAYS_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_USAGE_FILES = 16;
const MAX_USAGE_BYTES = 4 * 1024 * 1024;

export interface QwenCredentials {
  accessToken: string | null;
  hasRefreshToken: boolean;
  expiresAtMs: number | null;
}

export interface QwenJwtClaims {
  sub: string | null;
  expMs: number | null;
}

export interface QwenProfile {
  email: string | null;
  memberType: string | null;
}

export interface ProfileCacheEntry {
  profile: QwenProfile;
  fetchedAt: number;
}

export interface CollectQwenOptions {
  forceProfile?: boolean;
  fetchImpl?: typeof fetch;
  now?: Date;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  profileCache?: Map<string, ProfileCacheEntry>;
}

const defaultProfileCache = new Map<string, ProfileCacheEntry>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyWindow(): QwenStatsWindow {
  return { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 };
}

function emptyStats(): QwenLocalStats {
  return { last5h: emptyWindow(), last7d: emptyWindow(), truncated: false };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // Значения < 1e12 — секунды эпохи, иначе миллисекунды.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Нормализует название тарифа Qwen Subscription (plus -> Plus, pro -> Pro, lite -> Lite). */
export function normalizeMemberType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  const known: Record<string, string> = {
    plus: "Plus",
    pro: "Pro",
    lite: "Lite",
    free: "Free",
    max: "Max",
    enterprise: "Enterprise",
  };
  if (lower in known) return known[lower];
  if (trimmed === lower || trimmed === trimmed.toUpperCase()) {
    return lower[0].toUpperCase() + lower.slice(1);
  }
  return trimmed;
}

/**
 * Разбирает содержимое subscription_credentials.json.
 * Поддерживает реальную структуру `{ tokens: { access_token, refresh_token, expiresAt } }`
 * и плоский вариант верхнего уровня. Значение refresh_token наружу не сохраняется.
 */
export function parseQwenCredentials(text: string): QwenCredentials {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error("invalid qwen credentials");
  }
  const container = isRecord(parsed.tokens) ? parsed.tokens : parsed;
  const rawAccess =
    container.access_token ?? container.accessToken ?? parsed.access_token;
  const accessToken =
    typeof rawAccess === "string" && rawAccess.trim().length > 0
      ? rawAccess.trim()
      : null;

  const rawRefresh =
    container.refresh_token ?? container.refreshToken ?? parsed.refresh_token;
  const hasRefreshToken =
    typeof rawRefresh === "string" && rawRefresh.trim().length > 0;

  const rawExpiry =
    container.expiresAt ??
    container.expiry_date ??
    container.expires_at ??
    parsed.expiresAt ??
    parsed.expiry_date;
  const expiresAtMs = parseTimestampMs(rawExpiry);

  return { accessToken, hasRefreshToken, expiresAtMs };
}

/** Локально декодирует payload JWT (base64url) без проверки подписи и без сети. */
export function decodeJwtPayload(token: string): QwenJwtClaims {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[1].length === 0) {
    return { sub: null, expMs: null };
  }
  try {
    const jsonText = Buffer.from(parts[1], "base64url").toString("utf8");
    const payload: unknown = JSON.parse(jsonText);
    if (!isRecord(payload)) return { sub: null, expMs: null };
    const sub =
      typeof payload.sub === "string" && payload.sub.trim().length > 0
        ? payload.sub.trim()
        : null;
    const expMs =
      typeof payload.exp === "number" && Number.isFinite(payload.exp)
        ? Math.round(payload.exp * 1000)
        : null;
    return { sub, expMs };
  } catch {
    return { sub: null, expMs: null };
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFileLimited(
  filePath: string,
  maxBytes: number,
): Promise<{ status: "ok"; text: string } | { status: "missing" } | { status: "too_large" }> {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    throw error;
  }
  if (!info.isFile()) return { status: "missing" };
  if (info.size > maxBytes) return { status: "too_large" };
  if (info.size === 0) return { status: "ok", text: "" };
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(info.size);
    const { bytesRead } = await handle.read(buf, 0, info.size, 0);
    return { status: "ok", text: buf.subarray(0, bytesRead).toString("utf8") };
  } finally {
    await handle.close();
  }
}

async function hasQwenBinary(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<boolean> {
  const names =
    process.platform === "win32" ? ["qwen.cmd", "qwen.exe", "qwen"] : ["qwen"];
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const dirs = [
    ...pathDirs,
    join(home, ".local", "bin"),
    join(home, ".npm-global", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      if (await pathExists(join(dir, name))) return true;
    }
  }
  return false;
}

async function readSelectedAuthType(qwenHome: string): Promise<string | null> {
  try {
    const res = await readFileLimited(
      join(qwenHome, "settings.json"),
      SETTINGS_MAX_BYTES,
    );
    if (res.status !== "ok" || res.text.trim().length === 0) return null;
    const parsed: unknown = JSON.parse(res.text);
    if (!isRecord(parsed)) return null;
    const security = isRecord(parsed.security) ? parsed.security : null;
    const auth = security && isRecord(security.auth) ? security.auth : null;
    const selected = auth?.selectedType;
    return typeof selected === "string" && selected.trim().length > 0
      ? selected.trim()
      : null;
  } catch {
    return null;
  }
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error("response too large");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class UserinfoUnauthorized extends Error {}

async function fetchQwenUserinfo(
  fetchImpl: typeof fetch,
  accessToken: string,
  signal: AbortSignal,
): Promise<QwenProfile> {
  const response = await fetchImpl(USERINFO_URL, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(USERINFO_TIMEOUT_MS)]),
  });
  if (response.status === 401) {
    await response.body?.cancel();
    throw new UserinfoUnauthorized();
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await readBoundedResponse(response, USERINFO_MAX_BYTES);
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    return { email: null, memberType: null };
  }
  const email =
    typeof parsed.email === "string" && parsed.email.trim().length > 0
      ? parsed.email.trim()
      : null;
  const memberType = normalizeMemberType(
    parsed.member_type ?? parsed.memberType ?? parsed.plan ?? parsed.tier,
  );
  return { email, memberType };
}

/** Определяет, заведомо ли файл token-usage-*.jsonl старше 8 дней. */
export function isUsageFileOlderThanCutoff(
  filename: string,
  nowMs: number,
): boolean {
  const cutoffMs = nowMs - FILE_SKIP_DAYS_MS;
  const dayMatch = /^token-usage-(\d{4})-(\d{2})-(\d{2})\.jsonl$/u.exec(filename);
  if (dayMatch) {
    const endOfDayUtc = Date.UTC(
      Number(dayMatch[1]),
      Number(dayMatch[2]) - 1,
      Number(dayMatch[3]) + 1,
    );
    return endOfDayUtc < cutoffMs;
  }
  const monthMatch = /^token-usage-(\d{4})-(\d{2})\.jsonl$/u.exec(filename);
  if (monthMatch) {
    // Конец месяца + 1 день запаса на часовые пояса.
    const endOfMonthUtc = Date.UTC(
      Number(monthMatch[1]),
      Number(monthMatch[2]),
      2,
    );
    return endOfMonthUtc < cutoffMs;
  }
  return false;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function accumulateLine(
  line: string,
  nowMs: number,
  cutoff5h: number,
  cutoff7d: number,
  stats: QwenLocalStats,
): void {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let row: unknown;
  try {
    row = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isRecord(row)) return;

  // Учитываем только строки подписки Qwen Subscription.
  // Если authType / auth_type отсутствует, null или пустая строка — это легаси-формат
  // старых версий Qwen Code, включаем такую строку в подсчёт для обратной совместимости.
  const rawAuthType =
    typeof row.authType === "string" && row.authType.trim().length > 0
      ? row.authType
      : typeof row.auth_type === "string" && row.auth_type.trim().length > 0
        ? row.auth_type
        : null;
  if (rawAuthType !== null && rawAuthType.trim() !== "qwen-subscription") {
    return;
  }

  const tsMs = parseTimestampMs(
    row.timestamp ?? row.ts ?? row.createdAt ?? row.time,
  );
  if (tsMs === null || tsMs < cutoff7d || tsMs > nowMs + 60_000) return;

  const inputTokens = nonNegInt(
    row.inputTokens ?? row.input_tokens ?? row.promptTokens ?? row.prompt_tokens,
  );
  const outputTokens = nonNegInt(
    row.outputTokens ??
      row.output_tokens ??
      row.completionTokens ??
      row.completion_tokens,
  );
  const rawTotal = row.totalTokens ?? row.total_tokens;
  const totalTokens =
    rawTotal !== undefined ? nonNegInt(rawTotal) : inputTokens + outputTokens;

  stats.last7d.requests += 1;
  stats.last7d.inputTokens += inputTokens;
  stats.last7d.outputTokens += outputTokens;
  stats.last7d.totalTokens += totalTokens;

  if (tsMs >= cutoff5h) {
    stats.last5h.requests += 1;
    stats.last5h.inputTokens += inputTokens;
    stats.last5h.outputTokens += outputTokens;
    stats.last5h.totalTokens += totalTokens;
  }
}

/** Читает локальные счётчики токенов из <qwenHome>/usage/token-usage-*.jsonl. */
export async function readQwenLocalStats(
  qwenHome: string,
  now: Date = new Date(),
): Promise<QwenLocalStats> {
  const usageDir = join(qwenHome, "usage");
  let entries: string[];
  try {
    entries = await readdir(usageDir);
  } catch {
    return emptyStats();
  }

  const nowMs = now.getTime();
  const cutoff5h = nowMs - FIVE_HOURS_MS;
  const cutoff7d = nowMs - SEVEN_DAYS_MS;

  const matching = entries
    .filter((name) => /^token-usage-.+\.jsonl$/u.test(name))
    .filter((name) => !isUsageFileOlderThanCutoff(name, nowMs))
    .sort((a, b) => b.localeCompare(a));

  const stats = emptyStats();
  if (matching.length > MAX_USAGE_FILES) {
    stats.truncated = true;
  }

  const selected = matching.slice(0, MAX_USAGE_FILES);
  let remainingBytes = MAX_USAGE_BYTES;

  for (const name of selected) {
    if (remainingBytes <= 0) {
      stats.truncated = true;
      break;
    }
    const filePath = join(usageDir, name);
    let info;
    try {
      info = await stat(filePath);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size === 0) continue;

    let text: string;
    let skipFirstLine = false;
    try {
      const handle = await open(filePath, "r");
      try {
        if (info.size <= remainingBytes) {
          const buf = Buffer.allocUnsafe(info.size);
          const { bytesRead } = await handle.read(buf, 0, info.size, 0);
          text = buf.subarray(0, bytesRead).toString("utf8");
          remainingBytes -= bytesRead;
        } else {
          // Крупный файл: читаем хвост и пропускаем первую потенциально обрезанную строку.
          const toRead = remainingBytes;
          const offset = info.size - toRead;
          const buf = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await handle.read(buf, 0, toRead, offset);
          text = buf.subarray(0, bytesRead).toString("utf8");
          skipFirstLine = true;
          stats.truncated = true;
          remainingBytes = 0;
        }
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }

    if (skipFirstLine) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    for (const line of text.split(/\r?\n/u)) {
      accumulateLine(line, nowMs, cutoff5h, cutoff7d, stats);
    }
  }

  return stats;
}

/** Полный отчёт Qwen Code для этой машины (строго read-only). */
export async function collectQwenReport(
  signal: AbortSignal,
  options: CollectQwenOptions = {},
): Promise<QwenReport> {
  const env = options.env ?? process.env;
  const home = options.homedir ?? homedir();
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;
  const profileCache = options.profileCache ?? defaultProfileCache;
  const forceProfile = options.forceProfile ?? false;

  const qwenHome = env.QWEN_HOME?.trim() || join(home, ".qwen");
  const installed =
    (await pathExists(qwenHome)) || (await hasQwenBinary(env, home));
  if (!installed) {
    return { status: "not_installed" };
  }

  const selectedAuthType = await readSelectedAuthType(qwenHome);
  if (selectedAuthType !== null && selectedAuthType !== "qwen-subscription") {
    return { status: "unauthenticated" };
  }

  let credFile;
  try {
    credFile = await readFileLimited(
      join(qwenHome, "subscription_credentials.json"),
      CREDENTIALS_MAX_BYTES,
    );
  } catch {
    return {
      status: "error",
      message: "Не удалось прочитать учётные данные Qwen Code.",
      accountKey: null,
    };
  }
  if (credFile.status === "missing") {
    return { status: "unauthenticated" };
  }
  if (credFile.status === "too_large") {
    return {
      status: "error",
      message: "Файл учётных данных Qwen Code слишком большой.",
      accountKey: null,
    };
  }

  let credentials: QwenCredentials;
  try {
    credentials = parseQwenCredentials(credFile.text);
  } catch {
    return {
      status: "error",
      message: "Не удалось прочитать учётные данные Qwen Code.",
      accountKey: null,
    };
  }

  if (credentials.accessToken === null && !credentials.hasRefreshToken) {
    return { status: "unauthenticated" };
  }

  const claims =
    credentials.accessToken !== null
      ? decodeJwtPayload(credentials.accessToken)
      : { sub: null, expMs: null };
  const accountKey =
    claims.sub !== null ? `qwen:subscription:${claims.sub}` : null;
  const effectiveExpiryMs = credentials.expiresAtMs ?? claims.expMs;

  let tokenExpired =
    credentials.accessToken === null ||
    (effectiveExpiryMs !== null &&
      now.getTime() >= effectiveExpiryMs - TOKEN_EXPIRY_SKEW_MS);

  if (tokenExpired && !credentials.hasRefreshToken) {
    return { status: "expired", accountKey };
  }

  const stats = await readQwenLocalStats(qwenHome, now);

  if (tokenExpired) {
    return {
      status: "ok",
      accountKey,
      accountEmail: null,
      memberType: null,
      tokenExpired: true,
      stats,
    };
  }

  const cacheKey = accountKey ?? "__anonymous__";
  const cached = profileCache.get(cacheKey);
  if (
    !forceProfile &&
    cached !== undefined &&
    now.getTime() - cached.fetchedAt < PROFILE_CACHE_TTL_MS
  ) {
    return {
      status: "ok",
      accountKey,
      accountEmail: cached.profile.email,
      memberType: cached.profile.memberType,
      tokenExpired: false,
      stats,
    };
  }

  try {
    const profile = await fetchQwenUserinfo(
      fetchImpl,
      credentials.accessToken as string,
      signal,
    );
    profileCache.set(cacheKey, { profile, fetchedAt: now.getTime() });
    return {
      status: "ok",
      accountKey,
      accountEmail: profile.email,
      memberType: profile.memberType,
      tokenExpired: false,
      stats,
    };
  } catch (error) {
    if (error instanceof UserinfoUnauthorized) {
      if (!credentials.hasRefreshToken) {
        return { status: "expired", accountKey };
      }
      tokenExpired = true;
      return {
        status: "ok",
        accountKey,
        accountEmail: null,
        memberType: null,
        tokenExpired: true,
        stats,
      };
    }
    // Транзиентный сбой userinfo: локальная статистика всё равно полезна,
    // профиль возьмём из кэша воркера или KV-кэша на сервере.
    return {
      status: "ok",
      accountKey,
      accountEmail: cached?.profile.email ?? null,
      memberType: cached?.profile.memberType ?? null,
      tokenExpired: false,
      stats,
    };
  }
}
