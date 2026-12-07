// Сбор квоты Antigravity CLI (agy) на машине, где он установлен.
// Работает внутри host entry: токены не читаются и не покидают машину,
// наружу уходят только оставшиеся доли квоты, время сброса и безопасный accountKey.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import type { AntigravityReport } from "./contract.js";

const AGY_TIMEOUT_MS = 15_000;
const AGY_MAX_BUFFER = 1_000_000;
const OAUTH_TOKEN_MAX_BYTES = 256 * 1024;
const USER_SCOPE_MAX_BYTES = 64 * 1024;

const EMAIL_LOCAL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?$/u;
const EMAIL_DOMAIN_LABEL_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
const EMAIL_TLD_RE = /^[A-Za-z]{2,63}$/u;
const UNAUTHENTICATED_RE =
  /not logged in|not authenticated|unauthenticated|sign in|login required|no credentials|missing credentials|please log in/iu;
const EXPIRED_RE =
  /token expired|session expired|auth(?:entication)? expired|re-?authenticate|invalid_grant|unauthorized|\b401\b/iu;

export interface AntigravityIdentity {
  accountEmail: string | null;
  accountKey: string | null;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  options: {
    timeout: number;
    maxBuffer: number;
    signal: AbortSignal;
    shell: false;
  },
) => Promise<ExecFileResult>;

export type ReadFileLimitedImpl = (
  path: string,
  maxBytes: number,
) => Promise<string | null>;

export interface CollectAntigravityOptions {
  execFileImpl?: ExecFileImpl;
  readFileImpl?: ReadFileLimitedImpl;
  findBinaryImpl?: () => Promise<string | null>;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: {
    timeout: number;
    maxBuffer: number;
    signal: AbortSignal;
    shell: false;
  },
): Promise<ExecFileResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        signal: options.signal,
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as Error & { stdout?: string; stderr?: string };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function readFileLimited(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return null;
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.allocUnsafe(info.size);
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Ищет исполняемый бинарник agy в AGY_BIN, PATH и стандартных директориях. */
export async function findAgyBinary(
  options: {
    env?: NodeJS.ProcessEnv;
    homedir?: string;
    isExecutableImpl?: (filePath: string) => Promise<boolean>;
    platform?: NodeJS.Platform;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const home = options.homedir ?? homedir();
  const check = options.isExecutableImpl ?? isExecutable;
  const platform = options.platform ?? process.platform;

  const explicit = env.AGY_BIN?.trim();
  if (explicit) {
    if (await check(explicit)) return explicit;
  }

  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const candidates: string[] = [];
  for (const dir of pathDirs) {
    for (const name of names) {
      candidates.push(join(dir, name));
    }
  }
  candidates.push(
    join(home, ".local", "bin", "agy"),
    join(home, "bin", "agy"),
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await check(candidate)) return candidate;
  }
  return null;
}

/**
 * Строго проверяет, что значение — безопасный email-адрес, а не токен/секрет.
 * Отбрасывает JWT, OAuth-токены, строки с пробелами/управляющими символами,
 * слишком длинные строки и домены без валидного TLD.
 */
export function parseSafeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 254) return null;

  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@")) return null;

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  if (local.length < 1 || local.length > 64 || local.includes("..")) return null;
  if (!EMAIL_LOCAL_RE.test(local)) return null;

  if (domain.length < 4 || domain.length > 253) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!EMAIL_DOMAIN_LABEL_RE.test(label)) return null;
  }
  const tld = labels[labels.length - 1];
  if (!EMAIL_TLD_RE.test(tld)) return null;

  return trimmed;
}

/** Читает только безопасный идентификатор аккаунта (email или хэш scope). */
export async function readAntigravityIdentity(
  options: {
    homedir?: string;
    readFileImpl?: ReadFileLimitedImpl;
  } = {},
): Promise<AntigravityIdentity> {
  const home = options.homedir ?? homedir();
  const readLimited = options.readFileImpl ?? readFileLimited;

  const oauthRaw = await readLimited(
    join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    OAUTH_TOKEN_MAX_BYTES,
  );
  if (oauthRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(oauthRaw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "id_token_email" in parsed
      ) {
        const email = parseSafeEmail(
          (parsed as { id_token_email?: unknown }).id_token_email,
        );
        if (email !== null) {
          return {
            accountEmail: email,
            accountKey: `antigravity:email:${email.toLowerCase()}`,
          };
        }
      }
    } catch {
      // Битый или не JSON — пробуем fallback ниже.
    }
  }

  const scopeRaw = await readLimited(
    join(home, ".config", "antigravity", "credential-user-scope"),
    USER_SCOPE_MAX_BYTES,
  );
  if (scopeRaw !== null) {
    const trimmed = scopeRaw.trim();
    if (trimmed.length > 0) {
      const email = parseSafeEmail(trimmed);
      if (email !== null) {
        return {
          accountEmail: email,
          accountKey: `antigravity:email:${email.toLowerCase()}`,
        };
      }
      return {
        accountEmail: null,
        accountKey: `antigravity:scope:${sha256Hex(`bb-usage:antigravity:scope:v1:${trimmed}`)}`,
      };
    }
  }

  return { accountEmail: null, accountKey: null };
}

export function normalizeResetTime(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "1970-01-01T00:00:00Z") return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return trimmed;
}

const agyBucketSchema = z.object({
  id: z.string().min(1),
  window: z.string().min(1),
  remaining_fraction: z.number().finite().min(0).max(1),
  reset_time: z.string().nullable().optional(),
});

const agyGroupSchema = z.object({
  name: z.string().min(1),
  buckets: z.array(agyBucketSchema),
});

const agyResponseSchema = z.object({
  status: z.string(),
  response: z.string().optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  command: z
    .object({
      name: z.string().optional(),
      data: z
        .object({
          groups: z.array(agyGroupSchema),
          plan_label: z.string().nullable().optional(),
          plan: z.string().nullable().optional(),
          tier: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});

function classifyAuthText(text: string): "unauthenticated" | "expired" | null {
  if (EXPIRED_RE.test(text)) return "expired";
  if (UNAUTHENTICATED_RE.test(text)) return "unauthenticated";
  return null;
}

/** Разбирает stdout `agy usage --json` в AntigravityReport. */
export function parseAgyUsageOutput(
  stdout: string,
  identity: AntigravityIdentity,
): AntigravityReport {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    const authIssue = classifyAuthText(stdout);
    if (authIssue !== null) return { status: authIssue };
    return {
      status: "error",
      message: "Antigravity CLI вернул не JSON.",
      accountKey: identity.accountKey,
    };
  }
  const parsed = agyResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Неожиданный формат ответа Antigravity CLI.",
      accountKey: identity.accountKey,
    };
  }
  const data = parsed.data;
  if (data.status !== "SUCCESS") {
    const combined = [data.status, data.error, data.message, data.response]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" ");
    const authIssue = classifyAuthText(combined);
    if (authIssue !== null) return { status: authIssue };
    return {
      status: "error",
      message: "Antigravity CLI вернул ошибку при запросе квоты.",
      accountKey: identity.accountKey,
    };
  }
  const commandData = data.command?.data;
  if (!commandData) {
    return {
      status: "error",
      message: "Antigravity CLI не вернул данные о квоте.",
      accountKey: identity.accountKey,
    };
  }
  const rawPlan =
    commandData.plan_label ?? commandData.plan ?? commandData.tier ?? null;
  const planLabel =
    typeof rawPlan === "string" && rawPlan.trim().length > 0
      ? rawPlan.trim()
      : null;
  return {
    status: "ok",
    accountKey: identity.accountKey,
    accountEmail: identity.accountEmail,
    planLabel,
    groups: commandData.groups.map((group) => ({
      name: group.name,
      buckets: group.buckets.map((bucket) => ({
        id: bucket.id,
        window: bucket.window,
        remainingFraction: bucket.remaining_fraction,
        resetsAt: normalizeResetTime(bucket.reset_time),
      })),
    })),
  };
}

/** Полный отчёт Antigravity CLI для этой машины. */
export async function collectAntigravityReport(
  signal: AbortSignal,
  options: CollectAntigravityOptions = {},
): Promise<AntigravityReport> {
  const findBinary =
    options.findBinaryImpl ??
    (() =>
      findAgyBinary({
        env: options.env,
        homedir: options.homedir,
      }));
  const agyPath = await findBinary();
  if (agyPath === null) {
    return { status: "not_installed" };
  }

  const identity = await readAntigravityIdentity({
    homedir: options.homedir,
    readFileImpl: options.readFileImpl,
  });

  const runExec = options.execFileImpl ?? defaultExecFile;
  try {
    const { stdout } = await runExec(agyPath, ["usage", "--json"], {
      timeout: AGY_TIMEOUT_MS,
      maxBuffer: AGY_MAX_BUFFER,
      signal,
      shell: false,
    });
    return parseAgyUsageOutput(stdout, identity);
  } catch (error) {
    const err = error as Error & {
      code?: unknown;
      killed?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    if (err?.code === "ENOENT") {
      return { status: "not_installed" };
    }
    const outputText = [
      typeof err?.stdout === "string" ? err.stdout : "",
      typeof err?.stderr === "string" ? err.stderr : "",
      typeof err?.message === "string" ? err.message : "",
    ].join("\n");
    const authIssue = classifyAuthText(outputText);
    if (authIssue !== null) {
      return { status: authIssue };
    }
    if (
      signal.aborted ||
      err?.killed === true ||
      err?.name === "AbortError" ||
      err?.name === "TimeoutError" ||
      err?.code === "ABORT_ERR"
    ) {
      return {
        status: "error",
        message: "Antigravity CLI не ответил вовремя.",
        accountKey: identity.accountKey,
      };
    }
    return {
      status: "error",
      message: "Не удалось получить квоту Antigravity CLI.",
      accountKey: identity.accountKey,
    };
  }
}
