// Сервер плагина «Usage: единый список подписок».
//
// 1. Источник provider-usage.v1: ресурсы DeepSeek Harness, Antigravity CLI и
//    Qwen Code на каждой постоянной машине (с безопасным accountKey).
// 2. RPC getUsage для карточки плагина: прямой 4-уровневый сбор данных
//    (внешние источники provider-usage.v1 -> локальные сборщики -> fallback
//    system.usageLimits -> unsupported для подключённых провайдеров без данных)
//    с дедупликацией подписок и суммированием локальных счётчиков Qwen.
import {
  experimental_PluginRpcRefusal,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  deduplicateAndMerge,
  DEFAULT_COLLECTOR_PROVIDER_IDS,
  resolveCollectorProviderIds,
  type ProviderCatalogEntry,
  type RawObservation,
} from "./aggregate.js";
import {
  appContract,
  GET_RESOURCE,
  getResourceOutputSchema,
  hostContract,
  LIST_RESOURCES,
  listResourcesOutputSchema,
  sourceContract,
  type GetResourceOutput,
  type QwenLocalStats,
  type SourceUsage,
} from "./contract.js";
import {
  antigravityReportToUsage,
  dshReportToUsage,
  qwenReportToUsage,
} from "./usage-map.js";

export { appContract };

type CollectorKind = "dsh" | "antigravity" | "qwen";

const COLLECTOR_PREFIXES: Record<CollectorKind, string> = {
  dsh: "dsh:",
  antigravity: "antigravity:",
  qwen: "qwen:",
};

const COLLECTOR_LABELS: Record<CollectorKind, string> = {
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
  qwen: "Qwen Code",
};

const COLLECTOR_KINDS: readonly CollectorKind[] = ["dsh", "antigravity", "qwen"];

/** Без refresh в provider-usage.v1 отдаём наблюдение не старше минуты. */
const CACHE_MS = 60_000;
/** Для карточки плагина: старше этого обновляем при refresh="stale". */
const STALE_AFTER_MS = 4 * 60_000;
const HOST_CALL_TIMEOUT_MS = 30_000;
const EXTERNAL_CALL_TIMEOUT_MS = 25_000;
const FALLBACK_CALL_TIMEOUT_MS = 25_000;
const PROVIDER_LIST_TIMEOUT_MS = 15_000;
/** Каталог провайдеров каждой машины кэшируем на 5 минут. */
const PROVIDER_DIRECTORY_TTL_MS = 5 * 60_000;
/** Машину без установленного CLI перепроверяем не чаще раза в 30 минут. */
const NOT_INSTALLED_RECHECK_MS = 30 * 60_000;
/** Задержка схлопывания событий thread.idle / thread.failed перед realtime push. */
const STALE_DEBOUNCE_MS = 2_000;

const QWEN_PROFILE_KV_PREFIX = "qwen-profile:v1:";

const DSH_HINTS = {
  signInHint:
    "Войдите в аккаунт DeepSeek в DSH на машине (или задайте ключ API в DSH), затем обновите.",
  expiredHint:
    "Вход в аккаунт DeepSeek в DSH истёк. Войдите в DSH снова, затем обновите.",
};

const ANTIGRAVITY_HINTS = {
  signInHint: "Войдите в Antigravity CLI (agy) на машине, затем обновите.",
  expiredHint:
    "Сессия Antigravity CLI истекла. Выполните вход в agy снова, затем обновите.",
};

const QWEN_HINTS = {
  signInHint:
    "Войдите в Qwen Code (подписка Qwen Subscription) на машине, затем обновите.",
  expiredHint:
    "Сессия Qwen Subscription истекла. Войдите в Qwen Code снова, затем обновите.",
};

const PROVIDER_ID_SCHEMA = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/u, "Только a-z, 0-9 и дефис");

const qwenProfileCacheSchema = z.object({
  email: z.string().nullable(),
  memberType: z.string().nullable(),
  updatedAt: z.number(),
});
type QwenProfileCacheEntry = z.infer<typeof qwenProfileCacheSchema>;

interface LocalObservation {
  accountKey: string | null;
  observedAt: number | null;
  usage: SourceUsage;
  qwenStats?: QwenLocalStats | null;
}

interface CachedExternalObservation {
  pluginId: string;
  resourceId: string;
  providerId: string;
  scopeKind: "shared" | "host";
  hostId: string | null;
  value: GetResourceOutput;
  fetchedAt: number;
}

interface CachedFallbackObservation {
  hostId: string;
  providerId: string;
  value: SourceUsage;
  observedAt: number;
  fetchedAt: number;
}

function errorUsage(message: string): SourceUsage {
  return {
    status: "error",
    plan: null,
    accountEmail: null,
    planLabel: null,
    message,
  };
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    "status" in error &&
    (error as { status?: unknown }).status === 404
  );
}

function parseLocalResourceId(
  resourceId: string,
): { kind: CollectorKind; hostId: string } | null {
  for (const kind of COLLECTOR_KINDS) {
    const prefix = COLLECTOR_PREFIXES[kind];
    if (resourceId.startsWith(prefix)) {
      const hostId = resourceId.slice(prefix.length);
      if (hostId.length > 0) return { kind, hostId };
    }
  }
  return null;
}

function makeLocalResourceId(kind: CollectorKind, hostId: string): string {
  return `${COLLECTOR_PREFIXES[kind]}${hostId}`;
}

function composeSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

interface SdkProviderLike {
  id: string;
  displayName: string;
  available?: boolean;
  family?: string;
  logoUrl?: string | null;
  icon?: { glyph: string } | null;
  strings?: {
    iconTint?: { light: string; dark: string } | null;
    signInHint?: string;
    expiredHint?: string;
  };
  maintenance?: {
    usage?: boolean;
  };
}

function mapSdkProvider(p: SdkProviderLike): ProviderCatalogEntry {
  return {
    id: p.id,
    displayName: p.displayName,
    available: typeof p.available === "boolean" ? p.available : true,
    family: p.family,
    logoUrl: p.logoUrl ?? null,
    icon: p.icon ?? null,
    strings: {
      iconTint: p.strings?.iconTint ?? null,
      signInHint: p.strings?.signInHint,
      expiredHint: p.strings?.expiredHint,
    },
    maintenance: p.maintenance ? { usage: p.maintenance.usage } : undefined,
  };
}

function mergeProviderCatalogs(
  catalogs: Iterable<{
    connected: boolean;
    entries: readonly ProviderCatalogEntry[];
  }>,
): ProviderCatalogEntry[] {
  const merged = new Map<string, ProviderCatalogEntry>();
  for (const { connected, entries } of catalogs) {
    for (const entry of entries) {
      const effectiveAvailable = connected ? entry.available : false;
      const existing = merged.get(entry.id);
      if (!existing) {
        merged.set(entry.id, {
          ...entry,
          available: effectiveAvailable,
          strings: { ...entry.strings },
          maintenance:
            connected && entry.maintenance
              ? { usage: entry.maintenance.usage }
              : undefined,
        });
        continue;
      }
      existing.available = existing.available || effectiveAvailable;
      existing.logoUrl = existing.logoUrl ?? entry.logoUrl;
      existing.icon = existing.icon ?? entry.icon;
      existing.family = existing.family ?? entry.family;
      existing.strings.iconTint =
        existing.strings.iconTint ?? entry.strings.iconTint;
      existing.strings.signInHint =
        existing.strings.signInHint ?? entry.strings.signInHint;
      existing.strings.expiredHint =
        existing.strings.expiredHint ?? entry.strings.expiredHint;
      if (connected && entry.maintenance?.usage === true) {
        existing.maintenance = { ...existing.maintenance, usage: true };
      }
    }
  }
  return [...merged.values()];
}

function isLocalCollectorAllowedOnHost(
  providerId: string,
  hostCatalog: ReadonlyMap<string, ProviderCatalogEntry> | undefined,
  mergedCatalogById: ReadonlyMap<string, ProviderCatalogEntry>,
): boolean {
  // Если каталог хоста недоступен или пуст — безопасный fallback: опрашиваем сборщик.
  if (!hostCatalog || hostCatalog.size === 0) return true;
  const onHost = hostCatalog.get(providerId);
  if (onHost !== undefined) {
    return onHost.available;
  }
  // Если провайдер присутствует в каталоге других машин, но отсутствует на этом хосте —
  // на этом хосте он недоступен.
  if (mergedCatalogById.has(providerId)) {
    return false;
  }
  // Провайдер не зарегистрирован в каталоге ни на одном хосте (например, CLI без ACP-провайдера).
  return true;
}

function systemUsageEntryToSourceUsage(entry: unknown): SourceUsage | null {
  if (typeof entry !== "object" || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const status = record.status;
  if (status === "not_installed" || status === "unauthenticated" || status === "expired") {
    return {
      status,
      plan: null,
      accountEmail:
        typeof record.accountEmail === "string" ? record.accountEmail : null,
      planLabel: typeof record.planLabel === "string" ? record.planLabel : null,
    };
  }
  if (status === "error") {
    return {
      status: "error",
      plan: null,
      accountEmail:
        typeof record.accountEmail === "string" ? record.accountEmail : null,
      planLabel: typeof record.planLabel === "string" ? record.planLabel : null,
      message:
        typeof record.message === "string" && record.message.length > 0
          ? record.message
          : "Провайдер вернул ошибку.",
    };
  }
  if (status === "ok") {
    const rawWindows = Array.isArray(record.windows) ? record.windows : [];
    const windows: Extract<SourceUsage, { status: "ok" }>["windows"] = [];
    for (let i = 0; i < rawWindows.length; i += 1) {
      const w = rawWindows[i];
      if (typeof w !== "object" || w === null) continue;
      const wr = w as Record<string, unknown>;
      const label =
        typeof wr.label === "string" && wr.label.length > 0
          ? wr.label
          : `window-${i + 1}`;
      const usedPercent =
        typeof wr.usedPercent === "number" && Number.isFinite(wr.usedPercent)
          ? Math.max(0, wr.usedPercent)
          : 0;
      const resetsAt = typeof wr.resetsAt === "string" ? wr.resetsAt : null;
      let cost: { usedUsdCents: number; limitUsdCents: number } | null = null;
      if (typeof wr.cost === "object" && wr.cost !== null) {
        const c = wr.cost as Record<string, unknown>;
        if (
          typeof c.usedUsdCents === "number" &&
          Number.isFinite(c.usedUsdCents) &&
          typeof c.limitUsdCents === "number" &&
          Number.isFinite(c.limitUsdCents) &&
          c.limitUsdCents > 0
        ) {
          cost = {
            usedUsdCents: Math.max(0, c.usedUsdCents),
            limitUsdCents: c.limitUsdCents,
          };
        }
      }
      windows.push({
        kind: "custom",
        id:
          typeof wr.id === "string" && wr.id.length > 0
            ? wr.id
            : `sys-${i}-${label}`,
        label,
        usedPercent,
        resetsAt,
        model: typeof wr.model === "string" ? wr.model : null,
        cost,
      });
    }
    return {
      status: "ok",
      plan: null,
      accountEmail:
        typeof record.accountEmail === "string" ? record.accountEmail : null,
      planLabel: typeof record.planLabel === "string" ? record.planLabel : null,
      windows,
    };
  }
  return null;
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    dshProviderId: {
      type: "string",
      label: "ID провайдера DeepSeek Harness",
      description:
        "Под этим id данные DSH попадают в панель Usage (как в `bb provider list`).",
      experimental_schema: PROVIDER_ID_SCHEMA,
      default: DEFAULT_COLLECTOR_PROVIDER_IDS.dsh,
    },
    antigravityProviderId: {
      type: "string",
      label: "ID провайдера Antigravity",
      description:
        "Под этим id данные Antigravity CLI (agy) попадают в панель Usage.",
      experimental_schema: PROVIDER_ID_SCHEMA,
      default: DEFAULT_COLLECTOR_PROVIDER_IDS.antigravity,
    },
    qwenProviderId: {
      type: "string",
      label: "ID провайдера Qwen Code",
      description:
        "Под этим id данные Qwen Code (подписка Qwen Subscription) попадают в панель Usage.",
      experimental_schema: PROVIDER_ID_SCHEMA,
      default: DEFAULT_COLLECTOR_PROVIDER_IDS.qwen,
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });

  /** Только успешные наблюдения локальных сборщиков. */
  const localCache = new Map<
    string,
    { value: LocalObservation; fetchedAt: number }
  >();
  /** Последний статус по ресурсу (в том числе not_installed) для listResources и getUsage. */
  const lastStatus = new Map<
    string,
    { status: SourceUsage["status"]; at: number }
  >();
  const inflight = new Map<
    string,
    { epoch: number; promise: Promise<LocalObservation> }
  >();

  /** Кэш наблюдений от внешних плагинов-источников provider-usage.v1. */
  const externalCache = new Map<string, CachedExternalObservation>();
  /** Кэш fallback-наблюдений от bb.sdk.system.usageLimits. */
  const fallbackCache = new Map<string, CachedFallbackObservation>();
  /** Зеркало персистентного KV-кэша профилей Qwen. */
  const qwenProfileMemory = new Map<string, QwenProfileCacheEntry>();
  /** Поколение (эпоха) каждого хоста: растёт при удалении, отсекая запоздавшие in-flight ответы. */
  const hostEpoch = new Map<string, number>();
  /** Постоянные хосты, известные по последнему успешному hosts.list(). */
  const knownPersistentHosts = new Set<string>();
  /** Монотонный номер запроса hosts.list() для защиты от устаревших списков. */
  let hostsListSeq = 0;
  let latestAppliedHostsListSeq = 0;

  function getHostEpoch(hostId: string): number {
    return hostEpoch.get(hostId) ?? 0;
  }

  function bumpHostEpoch(hostId: string): void {
    hostEpoch.set(hostId, getHostEpoch(hostId) + 1);
  }

  function isHostEpochCurrent(hostId: string, startedEpoch: number): boolean {
    return getHostEpoch(hostId) === startedEpoch;
  }

  let hasCollectedOnce = false;

  // -------------------------------------------------------------------------
  // Персистентный кэш профиля Qwen в bb.storage.kv с защитой от сбоев KV.

  async function readQwenProfile(
    accountKey: string,
  ): Promise<QwenProfileCacheEntry | null> {
    const inMem = qwenProfileMemory.get(accountKey);
    if (inMem) return inMem;
    try {
      const raw = await bb.storage.kv.get<unknown>(
        `${QWEN_PROFILE_KV_PREFIX}${accountKey}`,
      );
      if (raw === undefined) return null;
      const parsed = qwenProfileCacheSchema.safeParse(raw);
      if (!parsed.success) return null;
      qwenProfileMemory.set(accountKey, parsed.data);
      return parsed.data;
    } catch (error) {
      bb.log.warn(
        `Qwen profile KV read failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async function writeQwenProfile(
    accountKey: string,
    email: string | null,
    memberType: string | null,
  ): Promise<void> {
    const prev = qwenProfileMemory.get(accountKey);
    const entry: QwenProfileCacheEntry = {
      email: email ?? prev?.email ?? null,
      memberType: memberType ?? prev?.memberType ?? null,
      updatedAt: Date.now(),
    };
    qwenProfileMemory.set(accountKey, entry);
    try {
      await bb.storage.kv.set(`${QWEN_PROFILE_KV_PREFIX}${accountKey}`, entry);
    } catch (error) {
      bb.log.warn(
        `Qwen profile KV write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Каталоги провайдеров bb по каждой подключённой постоянной машине.

  const hostProvidersCache = new Map<
    string,
    { at: number; connected: boolean; entries: ProviderCatalogEntry[] }
  >();

  interface LoadedProviderCatalogs {
    providers: ProviderCatalogEntry[];
    byHost: Map<string, Map<string, ProviderCatalogEntry>>;
    catalogByHost: Map<
      string,
      { connected: boolean; entries: readonly ProviderCatalogEntry[] }
    >;
    succeededHostIds: Set<string>;
    failedCount: number;
  }

  async function loadProviderCatalogs(
    persistentHosts: readonly { id: string; name: string; status: string }[],
    options: {
      force?: boolean;
      allowFetch?: boolean;
      useCachedHosts?: boolean;
      startedEpochs?: ReadonlyMap<string, number>;
      signal?: AbortSignal;
    } = {},
  ): Promise<LoadedProviderCatalogs> {
    const force = options.force ?? false;
    const allowFetch = options.allowFetch ?? true;
    const useCachedHosts = options.useCachedHosts ?? false;
    const startedEpochs = options.startedEpochs ?? new Map(hostEpoch);
    const expectedEpoch = (hostId: string): number =>
      startedEpochs.get(hostId) ?? 0;
    const now = Date.now();
    const succeededHostIds = new Set<string>();
    let failedCount = 0;

    if (allowFetch && !useCachedHosts) {
      const hostsToFetch = persistentHosts.filter((machine) => {
        if (machine.status !== "connected") return false;
        if (!isHostEpochCurrent(machine.id, expectedEpoch(machine.id))) {
          return false;
        }
        if (force) return true;
        const cached = hostProvidersCache.get(machine.id);
        return !cached || now - cached.at >= PROVIDER_DIRECTORY_TTL_MS;
      });

      await Promise.allSettled(
        hostsToFetch.map(async (machine) => {
          const epoch = expectedEpoch(machine.id);
          try {
            const list = await bb.sdk.providers.list({
              hostId: machine.id,
              signal: composeSignal(options.signal, PROVIDER_LIST_TIMEOUT_MS),
            });
            if (!isHostEpochCurrent(machine.id, epoch)) return;
            const entries = list.map(mapSdkProvider);
            hostProvidersCache.set(machine.id, {
              at: Date.now(),
              connected: true,
              entries,
            });
            succeededHostIds.add(machine.id);
          } catch (error) {
            if (!isHostEpochCurrent(machine.id, epoch)) return;
            failedCount += 1;
            bb.log.warn(
              `providers.list(${machine.name}) failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }),
      );
    }

    const byHost = new Map<string, Map<string, ProviderCatalogEntry>>();
    const catalogByHost = new Map<
      string,
      { connected: boolean; entries: readonly ProviderCatalogEntry[] }
    >();
    const catalogInputs: {
      connected: boolean;
      entries: readonly ProviderCatalogEntry[];
    }[] = [];

    if (useCachedHosts) {
      for (const [hostId, cached] of hostProvidersCache) {
        if (!isHostEpochCurrent(hostId, expectedEpoch(hostId))) continue;
        const hostMap = new Map<string, ProviderCatalogEntry>();
        for (const entry of cached.entries) {
          hostMap.set(entry.id, entry);
        }
        byHost.set(hostId, hostMap);
        const input = {
          connected: cached.connected,
          entries: cached.entries,
        };
        catalogByHost.set(hostId, input);
        catalogInputs.push(input);
      }
    } else {
      for (const machine of persistentHosts) {
        if (!isHostEpochCurrent(machine.id, expectedEpoch(machine.id))) {
          continue;
        }
        const cached = hostProvidersCache.get(machine.id);
        if (!cached) continue;
        const connected = machine.status === "connected";
        cached.connected = connected;
        const hostMap = new Map<string, ProviderCatalogEntry>();
        for (const entry of cached.entries) {
          hostMap.set(entry.id, entry);
        }
        byHost.set(machine.id, hostMap);
        const input = {
          connected,
          entries: cached.entries,
        };
        catalogByHost.set(machine.id, input);
        catalogInputs.push(input);
      }
    }

    return {
      providers: mergeProviderCatalogs(catalogInputs),
      byHost,
      catalogByHost,
      succeededHostIds,
      failedCount,
    };
  }

  function pruneDeletedHosts(
    rawPersistentHosts: readonly { id: string }[],
    startedEpochs: ReadonlyMap<string, number>,
  ): void {
    const validHostIds = new Set(rawPersistentHosts.map((machine) => machine.id));
    const removedHostIds = new Set<string>();
    const isUnchangedEpoch = (hostId: string): boolean =>
      isHostEpochCurrent(hostId, startedEpochs.get(hostId) ?? 0);
    const canPruneHost = (hostId: string): boolean =>
      !validHostIds.has(hostId) && isUnchangedEpoch(hostId);

    for (const hostId of knownPersistentHosts) {
      if (canPruneHost(hostId)) {
        removedHostIds.add(hostId);
        knownPersistentHosts.delete(hostId);
      }
    }
    for (const hostId of validHostIds) {
      if (isUnchangedEpoch(hostId)) {
        knownPersistentHosts.add(hostId);
      }
    }

    for (const key of localCache.keys()) {
      const parsed = parseLocalResourceId(key);
      if (!parsed) {
        localCache.delete(key);
      } else if (canPruneHost(parsed.hostId)) {
        localCache.delete(key);
        removedHostIds.add(parsed.hostId);
      }
    }
    for (const key of lastStatus.keys()) {
      const parsed = parseLocalResourceId(key);
      if (!parsed) {
        lastStatus.delete(key);
      } else if (canPruneHost(parsed.hostId)) {
        lastStatus.delete(key);
        removedHostIds.add(parsed.hostId);
      }
    }
    for (const key of inflight.keys()) {
      const parsed = parseLocalResourceId(key);
      if (!parsed) {
        inflight.delete(key);
      } else if (canPruneHost(parsed.hostId)) {
        inflight.delete(key);
        removedHostIds.add(parsed.hostId);
      }
    }
    for (const [key, entry] of externalCache) {
      if (entry.scopeKind !== "host") continue;
      if (entry.hostId === null) {
        externalCache.delete(key);
      } else if (canPruneHost(entry.hostId)) {
        externalCache.delete(key);
        removedHostIds.add(entry.hostId);
      }
    }
    for (const [key, entry] of fallbackCache) {
      if (canPruneHost(entry.hostId)) {
        fallbackCache.delete(key);
        removedHostIds.add(entry.hostId);
      }
    }
    for (const hostId of hostProvidersCache.keys()) {
      if (canPruneHost(hostId)) {
        hostProvidersCache.delete(hostId);
        removedHostIds.add(hostId);
      }
    }
    for (const hostId of removedHostIds) {
      bumpHostEpoch(hostId);
    }
  }

  // -------------------------------------------------------------------------
  // Сбор локального ресурса (dsh / antigravity / qwen) на одной машине.

  async function collectLocal(
    resourceId: string,
    options: {
      forceProfile?: boolean;
      signal?: AbortSignal;
      expectedEpoch?: number;
    } = {},
  ): Promise<LocalObservation> {
    const parsed = parseLocalResourceId(resourceId);
    if (parsed === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: "Неизвестный ресурс.",
      });
    }
    const { kind, hostId } = parsed;
    const startedEpoch = options.expectedEpoch ?? getHostEpoch(hostId);
    const ensureHostStillAlive = (): void => {
      if (!isHostEpochCurrent(hostId, startedEpoch)) {
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: "Машина больше не зарегистрирована в bb.",
        });
      }
    };
    ensureHostStillAlive();

    const previous = localCache.get(resourceId)?.value;
    const unavailable = (message: string): LocalObservation => ({
      accountKey: previous?.accountKey ?? null,
      observedAt: previous?.observedAt ?? null,
      usage: errorUsage(message),
    });

    let machine;
    try {
      machine = await bb.sdk.hosts.get({ hostId });
    } catch (error) {
      ensureHostStillAlive();
      if (isNotFound(error)) {
        localCache.delete(resourceId);
        lastStatus.delete(resourceId);
        bumpHostEpoch(hostId);
        throw new experimental_PluginRpcRefusal({
          code: "not_found",
          message: "Машина больше не зарегистрирована в bb.",
        });
      }
      throw error;
    }
    ensureHostStillAlive();
    if (machine.status === "disconnected") {
      return unavailable("Машина отключена.");
    }

    const callSignal = composeSignal(options.signal, HOST_CALL_TIMEOUT_MS);
    let value: LocalObservation;
    try {
      if (kind === "dsh") {
        const report = await host.call(
          "readDsh",
          {},
          { hostId, signal: callSignal },
        );
        ensureHostStillAlive();
        const accountKey =
          report.status === "ok" ||
          report.status === "expired" ||
          report.status === "error"
            ? report.accountKey
            : null;
        value = {
          accountKey,
          observedAt:
            report.status === "ok" ? Date.now() : (previous?.observedAt ?? null),
          usage: dshReportToUsage(report),
        };
        if (report.status === "error") {
          bb.log.warn(`DSH usage on ${machine.name}: ${report.message}`);
        }
      } else if (kind === "antigravity") {
        const report = await host.call(
          "readAntigravity",
          {},
          { hostId, signal: callSignal },
        );
        ensureHostStillAlive();
        const accountKey =
          report.status === "ok" || report.status === "error"
            ? report.accountKey
            : null;
        value = {
          accountKey,
          observedAt:
            report.status === "ok" ? Date.now() : (previous?.observedAt ?? null),
          usage: antigravityReportToUsage(report),
        };
        if (report.status === "error") {
          bb.log.warn(`Antigravity usage on ${machine.name}: ${report.message}`);
        }
      } else {
        const report = await host.call(
          "readQwen",
          { forceProfile: options.forceProfile ?? false },
          { hostId, signal: callSignal },
        );
        ensureHostStillAlive();
        const accountKey =
          report.status === "ok" ||
          report.status === "expired" ||
          report.status === "error"
            ? report.accountKey
            : null;
        let enrichedReport = report;
        if (report.status === "ok" && accountKey !== null) {
          if (report.accountEmail !== null || report.memberType !== null) {
            await writeQwenProfile(
              accountKey,
              report.accountEmail,
              report.memberType,
            );
            ensureHostStillAlive();
          }
          if (report.accountEmail === null || report.memberType === null) {
            const cachedProfile = await readQwenProfile(accountKey);
            ensureHostStillAlive();
            if (cachedProfile !== null) {
              enrichedReport = {
                ...report,
                accountEmail: report.accountEmail ?? cachedProfile.email,
                memberType: report.memberType ?? cachedProfile.memberType,
              };
            }
          }
        }
        value = {
          accountKey,
          observedAt:
            enrichedReport.status === "ok"
              ? Date.now()
              : (previous?.observedAt ?? null),
          usage: qwenReportToUsage(enrichedReport),
          qwenStats:
            enrichedReport.status === "ok" ? enrichedReport.stats : null,
        };
        if (enrichedReport.status === "error") {
          bb.log.warn(
            `Qwen usage on ${machine.name}: ${enrichedReport.message}`,
          );
        }
      }
    } catch (error) {
      if (error instanceof experimental_PluginRpcRefusal) {
        throw error;
      }
      ensureHostStillAlive();
      const label = COLLECTOR_LABELS[kind];
      bb.log.warn(
        `${label} usage on ${machine.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return unavailable(
        `Не удалось получить данные ${kind === "dsh" ? "DSH" : label} с машины.`,
      );
    }

    ensureHostStillAlive();
    lastStatus.set(resourceId, { status: value.usage.status, at: Date.now() });
    if (value.usage.status === "ok") {
      localCache.set(resourceId, { value, fetchedAt: Date.now() });
    } else if (
      value.usage.status === "not_installed" ||
      value.usage.status === "unauthenticated" ||
      value.usage.status === "expired"
    ) {
      localCache.delete(resourceId);
    }
    return value;
  }

  async function getLocalObservation(
    resourceId: string,
    options: {
      refresh: boolean;
      maxAgeMs?: number;
      forceProfile?: boolean;
      expectedEpoch?: number;
      signal?: AbortSignal;
    },
  ): Promise<LocalObservation> {
    const parsed = parseLocalResourceId(resourceId);
    if (parsed === null) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: "Неизвестный ресурс.",
      });
    }
    const startedEpoch = options.expectedEpoch ?? getHostEpoch(parsed.hostId);
    if (!isHostEpochCurrent(parsed.hostId, startedEpoch)) {
      throw new experimental_PluginRpcRefusal({
        code: "not_found",
        message: "Машина больше не зарегистрирована в bb.",
      });
    }
    const maxAge = options.maxAgeMs ?? CACHE_MS;
    const cached = localCache.get(resourceId);
    if (!options.refresh && cached && Date.now() - cached.fetchedAt < maxAge) {
      return cached.value;
    }
    const running = inflight.get(resourceId);
    if (running && running.epoch === startedEpoch) return running.promise;
    const promise = collectLocal(resourceId, {
      forceProfile: options.forceProfile ?? options.refresh,
      expectedEpoch: startedEpoch,
      signal: options.signal,
    }).finally(() => {
      if (inflight.get(resourceId)?.promise === promise) {
        inflight.delete(resourceId);
      }
    });
    inflight.set(resourceId, { epoch: startedEpoch, promise });
    return promise;
  }

  // -------------------------------------------------------------------------
  // Источник provider-usage.v1 (DSH + Antigravity + Qwen).

  bb.rpc.register(
    sourceContract,
    {
      async [LIST_RESOURCES]() {
        const startedEpochs = new Map(hostEpoch);
        const listSeq = ++hostsListSeq;
        const [rawSettings, allHosts] = await Promise.all([
          settings.get(),
          bb.sdk.hosts.list(),
        ]);
        const rawPersistentHosts = allHosts.filter(
          (machine) => machine.type !== "ephemeral",
        );
        if (listSeq >= latestAppliedHostsListSeq) {
          latestAppliedHostsListSeq = listSeq;
          pruneDeletedHosts(rawPersistentHosts, startedEpochs);
        }
        const hosts = rawPersistentHosts.filter((machine) =>
          isHostEpochCurrent(machine.id, startedEpochs.get(machine.id) ?? 0),
        );

        const { providers, byHost } = await loadProviderCatalogs(hosts, {
          force: false,
          allowFetch: true,
          startedEpochs,
        });
        const collectorIds = resolveCollectorProviderIds(providers, rawSettings);
        const mergedCatalogById = new Map(providers.map((p) => [p.id, p]));

        const now = Date.now();
        const resources: z.infer<typeof listResourcesOutputSchema>["resources"] =
          [];

        for (const machine of hosts) {
          if (
            !isHostEpochCurrent(machine.id, startedEpochs.get(machine.id) ?? 0)
          ) {
            continue;
          }
          const hostCatalog = byHost.get(machine.id);
          for (const kind of COLLECTOR_KINDS) {
            const id = makeLocalResourceId(kind, machine.id);
            const last = lastStatus.get(id);
            if (
              last?.status === "not_installed" &&
              now - last.at < NOT_INSTALLED_RECHECK_MS
            ) {
              continue;
            }
            if (machine.status !== "connected" && !localCache.has(id)) {
              continue;
            }
            if (
              machine.status === "connected" &&
              !isLocalCollectorAllowedOnHost(
                collectorIds[kind],
                hostCatalog,
                mergedCatalogById,
              )
            ) {
              continue;
            }
            resources.push({
              accountKey: localCache.get(id)?.value.accountKey ?? null,
              id,
              providerId: collectorIds[kind],
              label: COLLECTOR_LABELS[kind],
              scope: {
                kind: "host",
                hostId: machine.id,
                hostName: machine.name,
              },
            });
          }
        }
        return { resources };
      },
      async [GET_RESOURCE]({ resourceId, refresh }) {
        const obs = await getLocalObservation(resourceId, {
          refresh,
          maxAgeMs: CACHE_MS,
          forceProfile: refresh,
        });
        return {
          accountKey: obs.accountKey,
          observedAt: obs.observedAt,
          usage: obs.usage,
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Источник provider-usage.v1: DeepSeek Harness, Antigravity и Qwen Code на каждой машине.",
    },
  );

  // -------------------------------------------------------------------------
  // События bb и realtime-инвалидация usage-stale.

  const pendingStaleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleUsageStale(providerId: string | null): void {
    const key = providerId ?? "__all__";
    const existing = pendingStaleTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      pendingStaleTimers.delete(key);
      try {
        bb.realtime.publish("usage-stale", { providerId });
      } catch {
        // Нет подключённых клиентов или плагин выгружается.
      }
    }, STALE_DEBOUNCE_MS);
    pendingStaleTimers.set(key, timer);
  }

  async function markProviderStale(providerId: string): Promise<void> {
    const rawSettings = await settings.get().catch(() => null);
    const providers = mergeProviderCatalogs(
      [...hostProvidersCache.values()].map((entry) => ({
        connected: true,
        entries: entry.entries,
      })),
    );
    const collectorIds = rawSettings
      ? resolveCollectorProviderIds(providers, rawSettings)
      : DEFAULT_COLLECTOR_PROVIDER_IDS;

    for (const kind of COLLECTOR_KINDS) {
      if (collectorIds[kind] !== providerId) continue;
      const prefix = COLLECTOR_PREFIXES[kind];
      for (const [key, entry] of localCache) {
        if (key.startsWith(prefix)) {
          entry.fetchedAt = 0;
        }
      }
    }
    for (const entry of externalCache.values()) {
      if (entry.providerId === providerId) {
        entry.fetchedAt = 0;
      }
    }
    for (const entry of fallbackCache.values()) {
      if (entry.providerId === providerId) {
        entry.fetchedAt = 0;
      }
    }
    scheduleUsageStale(providerId);
  }

  function cleanupHost(hostId: string): void {
    knownPersistentHosts.delete(hostId);
    bumpHostEpoch(hostId);
    for (const kind of COLLECTOR_KINDS) {
      const resourceId = makeLocalResourceId(kind, hostId);
      localCache.delete(resourceId);
      lastStatus.delete(resourceId);
      inflight.delete(resourceId);
    }
    for (const [key, entry] of externalCache) {
      if (entry.scopeKind === "host" && entry.hostId === hostId) {
        externalCache.delete(key);
      }
    }
    for (const [key, entry] of fallbackCache) {
      if (entry.hostId === hostId) {
        fallbackCache.delete(key);
      }
    }
    hostProvidersCache.delete(hostId);
    scheduleUsageStale(null);
  }

  bb.events.on("thread.idle", ({ thread }) => {
    void markProviderStale(thread.providerId);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    void markProviderStale(thread.providerId);
  });
  bb.events.on("experimental_host.deleted", ({ host: deleted }) => {
    cleanupHost(deleted.id);
  });

  bb.onDispose(() => {
    for (const timer of pendingStaleTimers.values()) {
      clearTimeout(timer);
    }
    pendingStaleTimers.clear();
  });

  // -------------------------------------------------------------------------
  // RPC карточки плагина: прямой 4-уровневый сбор + дедупликация.

  bb.rpc.register(appContract, {
    async getUsage({ refresh }, { experimental_signal: signal }) {
      // Холодный старт в режиме cached: пока ни одного живого сбора не было
      // и кэши пусты, отдаём пустой список без сетевых запросов, чтобы UI показал «Загрузка…».
      if (
        refresh === "cached" &&
        !hasCollectedOnce &&
        localCache.size === 0 &&
        externalCache.size === 0 &&
        fallbackCache.size === 0
      ) {
        return { items: [], warning: null };
      }

      const startedEpochs = new Map(hostEpoch);
      const startedEpochOf = (hostId: string): number =>
        startedEpochs.get(hostId) ?? 0;
      const isHostCurrent = (hostId: string): boolean =>
        isHostEpochCurrent(hostId, startedEpochOf(hostId));
      const listSeq = ++hostsListSeq;

      let hostsListedOk = false;
      const [rawSettings, allHosts, config] = await Promise.all([
        settings.get(),
        bb.sdk.hosts
          .list()
          .then((list) => {
            hostsListedOk = true;
            return list;
          })
          .catch((error) => {
            bb.log.warn(
              `hosts.list() failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return [];
          }),
        bb.sdk.system.config().catch(() => null),
      ]);

      const rawPersistentHosts = allHosts.filter((h) => h.type !== "ephemeral");
      const isFreshHostsList =
        hostsListedOk && listSeq >= latestAppliedHostsListSeq;
      if (isFreshHostsList) {
        latestAppliedHostsListSeq = listSeq;
        pruneDeletedHosts(rawPersistentHosts, startedEpochs);
      }
      const persistentHosts = rawPersistentHosts.filter((h) =>
        isHostCurrent(h.id),
      );

      const catalogResult = await loadProviderCatalogs(persistentHosts, {
        force: refresh === "force",
        allowFetch: refresh !== "cached" && hostsListedOk,
        useCachedHosts: !hostsListedOk,
        startedEpochs,
        signal,
      });
      const { providers, byHost, succeededHostIds } = catalogResult;

      const collectorIds = resolveCollectorProviderIds(providers, rawSettings);
      const mergedCatalogById = new Map(providers.map((p) => [p.id, p]));
      const hostsById = new Map(persistentHosts.map((h) => [h.id, h]));
      const providerOrder = config?.generalSettings?.providerOrder ?? [];
      const hintsByProviderId: Record<
        string,
        { signInHint: string; expiredHint: string }
      > = {
        [collectorIds.dsh]: DSH_HINTS,
        [collectorIds.antigravity]: ANTIGRAVITY_HINTS,
        [collectorIds.qwen]: QWEN_HINTS,
      };

      if (refresh === "cached") {
        const observations: RawObservation[] = [];
        for (const entry of externalCache.values()) {
          if (
            hostsListedOk &&
            entry.scopeKind === "host" &&
            (entry.hostId === null || !hostsById.has(entry.hostId))
          ) {
            continue;
          }
          const hostConnected =
            entry.scopeKind === "shared" ||
            (entry.hostId !== null &&
              hostsById.get(entry.hostId)?.status === "connected");
          observations.push({
            resourceId: `${entry.pluginId}:${entry.resourceId}`,
            providerId: entry.providerId,
            accountKey: entry.value.accountKey,
            observedAt: entry.value.observedAt,
            scopeKind: entry.scopeKind,
            hostId: entry.hostId,
            hostConnected,
            usage: entry.value.usage,
          });
        }
        for (const [resourceId, cached] of localCache) {
          const parsed = parseLocalResourceId(resourceId);
          if (!parsed) continue;
          const machine = hostsById.get(parsed.hostId);
          if (hostsListedOk && !machine) continue;
          observations.push({
            resourceId,
            providerId: collectorIds[parsed.kind],
            accountKey: cached.value.accountKey,
            observedAt: cached.value.observedAt,
            scopeKind: "host",
            hostId: parsed.hostId,
            hostConnected: machine?.status === "connected",
            usage: cached.value.usage,
            qwenStats: cached.value.qwenStats ?? null,
          });
        }
        for (const entry of fallbackCache.values()) {
          const machine = hostsById.get(entry.hostId);
          if (hostsListedOk && !machine) continue;
          observations.push({
            resourceId: `system:${entry.hostId}:${entry.providerId}`,
            providerId: entry.providerId,
            accountKey: null,
            observedAt: entry.observedAt,
            scopeKind: "host",
            hostId: entry.hostId,
            hostConnected: machine?.status === "connected",
            usage: entry.value,
          });
        }
        return {
          items: deduplicateAndMerge({
            observations,
            providers,
            providerOrder,
            hintsByProviderId,
          }),
          warning: null,
        };
      }

      const maxAgeMs = refresh === "force" ? 0 : STALE_AFTER_MS;
      const now = Date.now();
      let partialFailures = (hostsListedOk ? 0 : 1) + catalogResult.failedCount;
      let usedStaleCache = false;

      if (refresh === "force") {
        for (const [id, last] of lastStatus) {
          const parsed = parseLocalResourceId(id);
          if (parsed && !isHostCurrent(parsed.hostId)) continue;
          if (last.status === "not_installed") lastStatus.delete(id);
        }
      }

      const observations: RawObservation[] = [];
      const coveredHostProviders = new Set<string>();
      const coveredSharedProviders = new Set<string>();

      // -------------------------------------------------------------------
      // Уровень 1: внешние источники provider-usage.v1 (строго pluginId !== bb.pluginId).
      const externalPromise = (async () => {
        let discovered: Awaited<
          ReturnType<typeof bb.sdk.plugins.experimental_discoverRpc>
        > = [];
        try {
          discovered = await bb.sdk.plugins.experimental_discoverRpc({
            method: LIST_RESOURCES,
          });
        } catch (error) {
          bb.log.warn(
            `discoverRpc(${LIST_RESOURCES}) failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          partialFailures += 1;
          // При временном сбое discoverRpc не удаляем кэш, а возвращаем последние известные данные.
          for (const cached of externalCache.values()) {
            if (
              cached.scopeKind === "host" &&
              cached.hostId !== null &&
              !isHostCurrent(cached.hostId)
            ) {
              continue;
            }
            const hostConnected =
              cached.scopeKind === "shared" ||
              (cached.hostId !== null &&
                hostsById.get(cached.hostId)?.status === "connected");
            observations.push({
              resourceId: `${cached.pluginId}:${cached.resourceId}`,
              providerId: cached.providerId,
              accountKey: cached.value.accountKey,
              observedAt: cached.value.observedAt,
              scopeKind: cached.scopeKind,
              hostId: cached.hostId,
              hostConnected,
              usage: cached.value.usage,
            });
            usedStaleCache = true;
            if (cached.scopeKind === "shared") {
              coveredSharedProviders.add(cached.providerId);
            } else if (cached.hostId) {
              coveredHostProviders.add(`${cached.hostId}\0${cached.providerId}`);
            }
          }
          return;
        }
        const externalPluginIds = [
          ...new Set(
            discovered
              .map((entry) => entry.pluginId)
              .filter((id) => id !== bb.pluginId),
          ),
        ];

        // При успешном discoverRpc очищаем кэш выключенных/исчезнувших плагинов.
        const discoveredSet = new Set(externalPluginIds);
        for (const [key, entry] of externalCache) {
          if (
            entry.scopeKind === "host" &&
            entry.hostId !== null &&
            !isHostCurrent(entry.hostId)
          ) {
            continue;
          }
          if (!discoveredSet.has(entry.pluginId)) {
            externalCache.delete(key);
          }
        }

        await Promise.allSettled(
          externalPluginIds.map(async (pluginId) => {
            let listed;
            try {
              listed = await bb.sdk.plugins.callRpc({
                pluginId,
                method: LIST_RESOURCES,
                input: {},
                outputSchema: listResourcesOutputSchema,
                signal: composeSignal(signal, EXTERNAL_CALL_TIMEOUT_MS),
              });
            } catch (error) {
              bb.log.warn(
                `External source ${pluginId} listResources failed: ${error instanceof Error ? error.message : String(error)}`,
              );
              partialFailures += 1;
              // Возвращаем кэш этого плагина, если он есть.
              for (const cached of externalCache.values()) {
                if (cached.pluginId !== pluginId) continue;
                if (
                  cached.scopeKind === "host" &&
                  cached.hostId !== null &&
                  !isHostCurrent(cached.hostId)
                ) {
                  continue;
                }
                const hostConnected =
                  cached.scopeKind === "shared" ||
                  (cached.hostId !== null &&
                    hostsById.get(cached.hostId)?.status === "connected");
                observations.push({
                  resourceId: `${pluginId}:${cached.resourceId}`,
                  providerId: cached.providerId,
                  accountKey: cached.value.accountKey,
                  observedAt: cached.value.observedAt,
                  scopeKind: cached.scopeKind,
                  hostId: cached.hostId,
                  hostConnected,
                  usage: cached.value.usage,
                });
                usedStaleCache = true;
                if (cached.scopeKind === "shared") {
                  coveredSharedProviders.add(cached.providerId);
                } else if (cached.hostId) {
                  coveredHostProviders.add(
                    `${cached.hostId}\0${cached.providerId}`,
                  );
                }
              }
              return;
            }

            // Если hosts.list() успешен, игнорируем host-ресурсы удалённых/неизвестных хостов,
            // чтобы внешний источник не мог заново положить их в кэш или выдачу.
            const listedKeys = new Set(
              listed.resources.map((res) => `${pluginId}\0${res.id}`),
            );
            const validResources = listed.resources.filter((res) => {
              if (res.scope.kind !== "host") return true;
              if (hostsListedOk && !hostsById.has(res.scope.hostId)) {
                return false;
              }
              return isHostCurrent(res.scope.hostId);
            });

            // При успешном listResources удаляем исчезнувшие ресурсы этого плагина,
            // не затрагивая записи хостов с обновившимся поколением или из более нового hosts.list().
            for (const [key, entry] of externalCache) {
              if (entry.pluginId !== pluginId) continue;
              if (
                entry.scopeKind === "host" &&
                entry.hostId !== null &&
                !isHostCurrent(entry.hostId)
              ) {
                continue;
              }
              const removedFromPlugin = !listedKeys.has(key);
              const removedHostInFreshList =
                isFreshHostsList &&
                entry.scopeKind === "host" &&
                (entry.hostId === null || !hostsById.has(entry.hostId));
              if (removedFromPlugin || removedHostInFreshList) {
                externalCache.delete(key);
              }
            }

            await Promise.allSettled(
              validResources.map(async (res) => {
                const scopeKind = res.scope.kind;
                const hostId =
                  res.scope.kind === "host" ? res.scope.hostId : null;
                const isStaleHost = (): boolean =>
                  scopeKind === "host" &&
                  hostId !== null &&
                  !isHostCurrent(hostId);
                if (isStaleHost()) return;

                if (scopeKind === "host" && hostId !== null) {
                  coveredHostProviders.add(`${hostId}\0${res.providerId}`);
                } else if (scopeKind === "shared") {
                  coveredSharedProviders.add(res.providerId);
                }

                const hostConnected =
                  scopeKind === "shared" ||
                  (hostId !== null &&
                    hostsById.get(hostId)?.status === "connected");
                const cacheKey = `${pluginId}\0${res.id}`;
                const cached = externalCache.get(cacheKey);

                if (!hostConnected) {
                  if (cached && !isStaleHost()) {
                    if (!hostsListedOk) {
                      usedStaleCache = true;
                    }
                    observations.push({
                      resourceId: `${pluginId}:${res.id}`,
                      providerId: res.providerId,
                      accountKey: cached.value.accountKey ?? res.accountKey,
                      observedAt: cached.value.observedAt,
                      scopeKind,
                      hostId,
                      hostConnected: false,
                      usage: cached.value.usage,
                    });
                  }
                  return;
                }

                if (
                  refresh !== "force" &&
                  cached &&
                  now - cached.fetchedAt < maxAgeMs
                ) {
                  observations.push({
                    resourceId: `${pluginId}:${res.id}`,
                    providerId: res.providerId,
                    accountKey: cached.value.accountKey ?? res.accountKey,
                    observedAt: cached.value.observedAt,
                    scopeKind,
                    hostId,
                    hostConnected: true,
                    usage: cached.value.usage,
                  });
                  return;
                }

                try {
                  const fetched = await bb.sdk.plugins.callRpc({
                    pluginId,
                    method: GET_RESOURCE,
                    input: { resourceId: res.id, refresh: refresh === "force" },
                    outputSchema: getResourceOutputSchema,
                    signal: composeSignal(signal, EXTERNAL_CALL_TIMEOUT_MS),
                  });
                  if (isStaleHost()) return;
                  const effectiveKey = fetched.accountKey ?? res.accountKey;
                  const normalized: GetResourceOutput = {
                    ...fetched,
                    accountKey: effectiveKey,
                  };
                  if (normalized.usage.status === "ok") {
                    externalCache.set(cacheKey, {
                      pluginId,
                      resourceId: res.id,
                      providerId: res.providerId,
                      scopeKind,
                      hostId,
                      value: normalized,
                      fetchedAt: Date.now(),
                    });
                  } else if (normalized.usage.status === "error") {
                    partialFailures += 1;
                    if (cached) {
                      usedStaleCache = true;
                      observations.push({
                        resourceId: `${pluginId}:${res.id}`,
                        providerId: res.providerId,
                        accountKey: cached.value.accountKey ?? res.accountKey,
                        observedAt: cached.value.observedAt,
                        scopeKind,
                        hostId,
                        hostConnected: true,
                        usage: cached.value.usage,
                      });
                      return;
                    }
                  } else {
                    externalCache.delete(cacheKey);
                  }
                  observations.push({
                    resourceId: `${pluginId}:${res.id}`,
                    providerId: res.providerId,
                    accountKey: effectiveKey,
                    observedAt: normalized.observedAt,
                    scopeKind,
                    hostId,
                    hostConnected: true,
                    usage: normalized.usage,
                  });
                } catch (error) {
                  if (isStaleHost()) return;
                  bb.log.warn(
                    `External source ${pluginId} getResource(${res.id}) failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                  partialFailures += 1;
                  if (cached) {
                    usedStaleCache = true;
                    observations.push({
                      resourceId: `${pluginId}:${res.id}`,
                      providerId: res.providerId,
                      accountKey: cached.value.accountKey ?? res.accountKey,
                      observedAt: cached.value.observedAt,
                      scopeKind,
                      hostId,
                      hostConnected: true,
                      usage: cached.value.usage,
                    });
                  }
                }
              }),
            );
          }),
        );
      })();

      // -------------------------------------------------------------------
      // Уровень 2: локальные сборщики (DSH, Antigravity, Qwen) напрямую.
      const localTasks: Promise<void>[] = [];
      if (!hostsListedOk) {
        // При временном сбое hosts.list() сохраняем последние известные локальные наблюдения.
        for (const [resourceId, cached] of localCache) {
          const parsed = parseLocalResourceId(resourceId);
          if (!parsed || !isHostCurrent(parsed.hostId)) continue;
          const providerId = collectorIds[parsed.kind];
          coveredHostProviders.add(`${parsed.hostId}\0${providerId}`);
          observations.push({
            resourceId,
            providerId,
            accountKey: cached.value.accountKey,
            observedAt: cached.value.observedAt,
            scopeKind: "host",
            hostId: parsed.hostId,
            hostConnected: false,
            usage: cached.value.usage,
            qwenStats: cached.value.qwenStats ?? null,
          });
          usedStaleCache = true;
        }
      } else {
        for (const machine of persistentHosts) {
          if (!isHostCurrent(machine.id)) continue;
          const expectedHostEpoch = startedEpochOf(machine.id);
          const hostCatalog = byHost.get(machine.id);
          for (const kind of COLLECTOR_KINDS) {
            const providerId = collectorIds[kind];
            const resourceId = makeLocalResourceId(kind, machine.id);

            if (
              machine.status === "connected" &&
              !isLocalCollectorAllowedOnHost(
                providerId,
                hostCatalog,
                mergedCatalogById,
              )
            ) {
              if (succeededHostIds.has(machine.id)) {
                localCache.delete(resourceId);
              }
              continue;
            }

            coveredHostProviders.add(`${machine.id}\0${providerId}`);

            const last = lastStatus.get(resourceId);
            if (
              refresh !== "force" &&
              last?.status === "not_installed" &&
              now - last.at < NOT_INSTALLED_RECHECK_MS
            ) {
              continue;
            }

            const cached = localCache.get(resourceId);
            if (machine.status !== "connected") {
              if (cached) {
                observations.push({
                  resourceId,
                  providerId,
                  accountKey: cached.value.accountKey,
                  observedAt: cached.value.observedAt,
                  scopeKind: "host",
                  hostId: machine.id,
                  hostConnected: false,
                  usage: cached.value.usage,
                  qwenStats: cached.value.qwenStats ?? null,
                });
              }
              continue;
            }

            if (
              refresh !== "force" &&
              cached &&
              now - cached.fetchedAt < maxAgeMs
            ) {
              observations.push({
                resourceId,
                providerId,
                accountKey: cached.value.accountKey,
                observedAt: cached.value.observedAt,
                scopeKind: "host",
                hostId: machine.id,
                hostConnected: true,
                usage: cached.value.usage,
                qwenStats: cached.value.qwenStats ?? null,
              });
              continue;
            }

            localTasks.push(
              (async () => {
                try {
                  const obs = await getLocalObservation(resourceId, {
                    refresh: refresh === "force",
                    maxAgeMs,
                    forceProfile: refresh === "force",
                    expectedEpoch: expectedHostEpoch,
                    signal,
                  });
                  if (!isHostCurrent(machine.id)) return;
                  if (obs.usage.status === "error") {
                    partialFailures += 1;
                    if (cached) {
                      usedStaleCache = true;
                      observations.push({
                        resourceId,
                        providerId,
                        accountKey: cached.value.accountKey,
                        observedAt: cached.value.observedAt,
                        scopeKind: "host",
                        hostId: machine.id,
                        hostConnected: true,
                        usage: cached.value.usage,
                        qwenStats: cached.value.qwenStats ?? null,
                      });
                      return;
                    }
                  }
                  observations.push({
                    resourceId,
                    providerId,
                    accountKey: obs.accountKey,
                    observedAt: obs.observedAt,
                    scopeKind: "host",
                    hostId: machine.id,
                    hostConnected: true,
                    usage: obs.usage,
                    qwenStats: obs.qwenStats ?? null,
                  });
                } catch (error) {
                  if (!isHostCurrent(machine.id)) return;
                  bb.log.warn(
                    `Local collector ${kind} on ${machine.name} failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                  partialFailures += 1;
                  if (cached) {
                    usedStaleCache = true;
                    observations.push({
                      resourceId,
                      providerId,
                      accountKey: cached.value.accountKey,
                      observedAt: cached.value.observedAt,
                      scopeKind: "host",
                      hostId: machine.id,
                      hostConnected: true,
                      usage: cached.value.usage,
                      qwenStats: cached.value.qwenStats ?? null,
                    });
                  }
                }
              })(),
            );
          }
        }
      }

      // Ждём уровни 1 и 2, чтобы точно знать, какие (hostId, providerId) уже покрыты.
      await Promise.allSettled([externalPromise, ...localTasks]);

      // Очищаем fallbackCache от провайдеров, которые уже покрыты источниками или
      // перестали быть доступны на хосте (только при успешном providers.list этого хоста).
      for (const [cacheKey, entry] of fallbackCache) {
        if (!isHostCurrent(entry.hostId)) continue;
        if (
          coveredSharedProviders.has(entry.providerId) ||
          coveredHostProviders.has(`${entry.hostId}\0${entry.providerId}`)
        ) {
          fallbackCache.delete(cacheKey);
          continue;
        }
        if (succeededHostIds.has(entry.hostId)) {
          const onHost = byHost.get(entry.hostId)?.get(entry.providerId);
          if (!onHost || !onHost.available || onHost.maintenance?.usage !== true) {
            fallbackCache.delete(cacheKey);
          }
        }
      }

      // -------------------------------------------------------------------
      // Уровень 3: fallback bb.sdk.system.usageLimits только для (hostId, providerId)
      // с available && maintenance.usage на конкретном хосте, не покрытых уровнями 1–2.
      const fallbackTasks: Promise<void>[] = [];

      if (!hostsListedOk) {
        // При временном сбое hosts.list() сохраняем последние известные fallback-наблюдения.
        for (const cached of fallbackCache.values()) {
          if (!isHostCurrent(cached.hostId)) continue;
          if (
            coveredSharedProviders.has(cached.providerId) ||
            coveredHostProviders.has(`${cached.hostId}\0${cached.providerId}`)
          ) {
            continue;
          }
          observations.push({
            resourceId: `system:${cached.hostId}:${cached.providerId}`,
            providerId: cached.providerId,
            accountKey: null,
            observedAt: cached.observedAt,
            scopeKind: "host",
            hostId: cached.hostId,
            hostConnected: false,
            usage: cached.value,
          });
          usedStaleCache = true;
        }
      } else {
        for (const machine of persistentHosts) {
          if (!isHostCurrent(machine.id)) continue;
          if (machine.status !== "connected") {
            for (const cached of fallbackCache.values()) {
              if (cached.hostId !== machine.id) continue;
              observations.push({
                resourceId: `system:${machine.id}:${cached.providerId}`,
                providerId: cached.providerId,
                accountKey: null,
                observedAt: cached.observedAt,
                scopeKind: "host",
                hostId: machine.id,
                hostConnected: false,
                usage: cached.value,
              });
            }
            continue;
          }

          const hostCatalog = byHost.get(machine.id);
          if (!hostCatalog) continue;

          for (const provider of hostCatalog.values()) {
            if (!provider.available || provider.maintenance?.usage !== true) {
              continue;
            }
            if (
              coveredSharedProviders.has(provider.id) ||
              coveredHostProviders.has(`${machine.id}\0${provider.id}`)
            ) {
              continue;
            }
            const cacheKey = `${machine.id}\0${provider.id}`;
            const cached = fallbackCache.get(cacheKey);

            if (
              refresh !== "force" &&
              cached &&
              now - cached.fetchedAt < maxAgeMs
            ) {
              observations.push({
                resourceId: `system:${machine.id}:${provider.id}`,
                providerId: provider.id,
                accountKey: null,
                observedAt: cached.observedAt,
                scopeKind: "host",
                hostId: machine.id,
                hostConnected: true,
                usage: cached.value,
              });
              continue;
            }

            fallbackTasks.push(
              (async () => {
                try {
                  const res = await bb.sdk.system.usageLimits({
                    hostId: machine.id,
                    providerId: provider.id,
                    refresh: refresh === "force",
                    signal: composeSignal(signal, FALLBACK_CALL_TIMEOUT_MS),
                  });
                  if (!isHostCurrent(machine.id)) return;
                  const rawEntry = res[provider.id];
                  const mapped = systemUsageEntryToSourceUsage(rawEntry);
                  if (!mapped) return;
                  const observedAt =
                    mapped.status === "ok"
                      ? Date.now()
                      : (cached?.observedAt ?? null);
                  if (mapped.status === "ok") {
                    fallbackCache.set(cacheKey, {
                      hostId: machine.id,
                      providerId: provider.id,
                      value: mapped,
                      observedAt: observedAt as number,
                      fetchedAt: Date.now(),
                    });
                  } else if (mapped.status === "error") {
                    partialFailures += 1;
                    if (cached) {
                      usedStaleCache = true;
                      observations.push({
                        resourceId: `system:${machine.id}:${provider.id}`,
                        providerId: provider.id,
                        accountKey: null,
                        observedAt: cached.observedAt,
                        scopeKind: "host",
                        hostId: machine.id,
                        hostConnected: true,
                        usage: cached.value,
                      });
                      return;
                    }
                  } else {
                    fallbackCache.delete(cacheKey);
                  }
                  observations.push({
                    resourceId: `system:${machine.id}:${provider.id}`,
                    providerId: provider.id,
                    accountKey: null,
                    observedAt,
                    scopeKind: "host",
                    hostId: machine.id,
                    hostConnected: true,
                    usage: mapped,
                  });
                } catch (error) {
                  if (!isHostCurrent(machine.id)) return;
                  bb.log.warn(
                    `system.usageLimits(${provider.id}) on ${machine.name} failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                  partialFailures += 1;
                  if (cached) {
                    usedStaleCache = true;
                    observations.push({
                      resourceId: `system:${machine.id}:${provider.id}`,
                      providerId: provider.id,
                      accountKey: null,
                      observedAt: cached.observedAt,
                      scopeKind: "host",
                      hostId: machine.id,
                      hostConnected: true,
                      usage: cached.value,
                    });
                  }
                }
              })(),
            );
          }
        }
      }

      await Promise.allSettled(fallbackTasks);
      hasCollectedOnce = true;

      const liveObservations = observations.filter(
        (obs) =>
          obs.scopeKind !== "host" ||
          obs.hostId === null ||
          isHostCurrent(obs.hostId),
      );
      const liveCatalogInputs: {
        connected: boolean;
        entries: readonly ProviderCatalogEntry[];
      }[] = [];
      for (const [hostId, entry] of catalogResult.catalogByHost) {
        if (!isHostCurrent(hostId)) continue;
        liveCatalogInputs.push(entry);
      }
      const finalProviders = mergeProviderCatalogs(liveCatalogInputs);

      const items = deduplicateAndMerge({
        observations: liveObservations,
        providers: finalProviders,
        providerOrder,
        hintsByProviderId,
      });

      const warning =
        partialFailures > 0
          ? usedStaleCache
            ? "Часть данных не удалось обновить — показаны последние известные значения."
            : "Часть данных не удалось получить — показаны доступные провайдеры."
          : null;

      return { items, warning };
    },
  });
}
