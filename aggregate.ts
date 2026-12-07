// Дедупликация, слияние и сортировка наблюдений использования по всем машинам.
// Чистые функции без привязки к SDK, чтобы покрывать логику модульными тестами.
import type {
  DisplayWindow,
  QwenLocalStats,
  SourceUsage,
  UsageItem,
  UsageMetric,
} from "./contract.js";
import { formatQwenMetrics } from "./usage-map.js";

export const DEFAULT_COLLECTOR_PROVIDER_IDS = {
  dsh: "acp-dsh",
  antigravity: "acp-antigravity",
  qwen: "acp-qwen-code",
} as const;

export interface CollectorSettings {
  dshProviderId: string;
  antigravityProviderId: string;
  qwenProviderId: string;
}

export interface ProviderCatalogEntry {
  id: string;
  displayName: string;
  available: boolean;
  family?: string;
  logoUrl: string | null;
  icon: { glyph: string } | null;
  strings: {
    iconTint: { light: string; dark: string } | null;
    signInHint?: string;
    expiredHint?: string;
  };
  maintenance?: {
    usage?: boolean;
  };
}

export interface ResolvedCollectorProviderIds {
  dsh: string;
  antigravity: string;
  qwen: string;
}

const ANTIGRAVITY_PROVIDER_RE = /antigravity|\bagy\b/iu;
const ANTIGRAVITY_DEDUP_NS = "antigravity";
const PREFERRED_ANTIGRAVITY_PROVIDER_IDS = ["antigravity-plus"] as const;

function isAntigravityProvider(
  providerId: string,
  catalogById: ReadonlyMap<string, ProviderCatalogEntry>,
): boolean {
  const entry = catalogById.get(providerId);
  if (entry) {
    return ANTIGRAVITY_PROVIDER_RE.test(
      `${entry.id} ${entry.family ?? ""} ${entry.displayName}`,
    );
  }
  return ANTIGRAVITY_PROVIDER_RE.test(providerId);
}

function matchProvider(
  providers: readonly ProviderCatalogEntry[],
  configured: string,
  defaultId: string,
  heuristic: RegExp,
  preferredIds: readonly string[] = [],
): string {
  // 1. Явно переопределённая пользователем настройка всегда в приоритете.
  if (configured !== defaultId) {
    return configured;
  }
  // 2. Приоритетные доступные провайдеры (например, antigravity-plus поверх legacy ACP).
  for (const preferredId of preferredIds) {
    if (providers.some((p) => p.id === preferredId && p.available)) {
      return preferredId;
    }
  }
  // 3. Точное совпадение с дефолтным id среди доступных провайдеров.
  if (providers.some((p) => p.id === configured && p.available)) {
    return configured;
  }
  // 4. Эвристический автоподхват по id, family и displayName среди доступных провайдеров.
  const availableMatch = providers.find(
    (p) =>
      p.available &&
      heuristic.test(`${p.id} ${p.family ?? ""} ${p.displayName}`),
  );
  if (availableMatch) {
    return availableMatch.id;
  }
  // 5. Fallback среди всех записей каталога (в том числе временно недоступных).
  for (const preferredId of preferredIds) {
    if (providers.some((p) => p.id === preferredId)) {
      return preferredId;
    }
  }
  if (providers.some((p) => p.id === configured)) {
    return configured;
  }
  const matched = providers.find((p) =>
    heuristic.test(`${p.id} ${p.family ?? ""} ${p.displayName}`),
  );
  return matched ? matched.id : configured;
}

/**
 * Определяет providerId для локальных сборщиков (DSH, Antigravity, Qwen)
 * из каталога провайдеров bb с уважением настроек и эвристическим fallback.
 */
export function resolveCollectorProviderIds(
  providers: readonly ProviderCatalogEntry[],
  settings: CollectorSettings,
): ResolvedCollectorProviderIds {
  return {
    dsh: matchProvider(
      providers,
      settings.dshProviderId,
      DEFAULT_COLLECTOR_PROVIDER_IDS.dsh,
      /\bdsh\b|deepseek[-_\s]?harness/iu,
    ),
    antigravity: matchProvider(
      providers,
      settings.antigravityProviderId,
      DEFAULT_COLLECTOR_PROVIDER_IDS.antigravity,
      ANTIGRAVITY_PROVIDER_RE,
      PREFERRED_ANTIGRAVITY_PROVIDER_IDS,
    ),
    qwen: matchProvider(
      providers,
      settings.qwenProviderId,
      DEFAULT_COLLECTOR_PROVIDER_IDS.qwen,
      /\bqwen\b/iu,
    ),
  };
}

export interface RawObservation {
  resourceId: string;
  providerId: string;
  accountKey: string | null;
  observedAt: number | null;
  scopeKind: "shared" | "host";
  hostId: string | null;
  hostConnected: boolean;
  usage: SourceUsage;
  qwenStats?: QwenLocalStats | null;
}

export interface DeduplicateAndMergeInput {
  observations: readonly RawObservation[];
  providers: readonly ProviderCatalogEntry[];
  providerOrder: readonly string[];
  hintsByProviderId?: Readonly<
    Record<string, { signInHint: string; expiredHint: string }>
  >;
}

const STATUS_PRIORITY: Record<SourceUsage["status"], number> = {
  ok: 5,
  expired: 4,
  unauthenticated: 3,
  error: 2,
  not_installed: 1,
};

function normalizedEmail(obs: RawObservation): string | null {
  const raw = obs.usage.accountEmail?.trim().toLowerCase();
  return raw && raw.length > 0 ? raw : null;
}

function windowsCount(obs: RawObservation): number {
  return obs.usage.status === "ok" ? obs.usage.windows.length : 0;
}

/** Возвращает < 0, если a лучше b. */
function compareObservationQuality(a: RawObservation, b: RawObservation): number {
  const statusDiff =
    STATUS_PRIORITY[b.usage.status] - STATUS_PRIORITY[a.usage.status];
  if (statusDiff !== 0) return statusDiff;

  const aLive = a.scopeKind === "shared" || a.hostConnected ? 1 : 0;
  const bLive = b.scopeKind === "shared" || b.hostConnected ? 1 : 0;
  if (bLive !== aLive) return bLive - aLive;

  const aHasWindows = windowsCount(a) > 0 ? 1 : 0;
  const bHasWindows = windowsCount(b) > 0 ? 1 : 0;
  if (bHasWindows !== aHasWindows) return bHasWindows - aHasWindows;

  const aObs = a.observedAt ?? -1;
  const bObs = b.observedAt ?? -1;
  if (bObs !== aObs) return bObs - aObs;

  const aHasEmail = normalizedEmail(a) !== null ? 1 : 0;
  const bHasEmail = normalizedEmail(b) !== null ? 1 : 0;
  if (bHasEmail !== aHasEmail) return bHasEmail - aHasEmail;

  const aHasPlan = a.usage.planLabel ? 1 : 0;
  const bHasPlan = b.usage.planLabel ? 1 : 0;
  if (bHasPlan !== aHasPlan) return bHasPlan - aHasPlan;

  return a.resourceId.localeCompare(b.resourceId);
}

function sumQwenStats(members: readonly RawObservation[]): QwenLocalStats | null {
  const byHost = new Map<string, RawObservation>();
  for (const obs of members) {
    if (!obs.qwenStats) continue;
    const hostKey = obs.hostId ?? obs.resourceId;
    const existing = byHost.get(hostKey);
    if (!existing || compareObservationQuality(obs, existing) < 0) {
      byHost.set(hostKey, obs);
    }
  }
  if (byHost.size === 0) return null;

  const summed: QwenLocalStats = {
    last5h: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
    last7d: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
    truncated: false,
  };
  for (const obs of byHost.values()) {
    const s = obs.qwenStats as QwenLocalStats;
    summed.last5h.requests += s.last5h.requests;
    summed.last5h.totalTokens += s.last5h.totalTokens;
    summed.last5h.inputTokens += s.last5h.inputTokens;
    summed.last5h.outputTokens += s.last5h.outputTokens;
    summed.last7d.requests += s.last7d.requests;
    summed.last7d.totalTokens += s.last7d.totalTokens;
    summed.last7d.inputTokens += s.last7d.inputTokens;
    summed.last7d.outputTokens += s.last7d.outputTokens;
    if (s.truncated) summed.truncated = true;
  }
  return summed;
}

function toDisplayWindows(
  usage: Extract<SourceUsage, { status: "ok" }>,
): DisplayWindow[] {
  return usage.windows.map((w) => ({
    label: w.label,
    usedPercent: w.usedPercent,
    resetsAt: w.resetsAt,
    cost: w.cost,
  }));
}

function itemGroupRank(item: UsageItem): number {
  switch (item.usage.status) {
    case "ok":
      return 0;
    case "expired":
    case "unauthenticated":
    case "error":
      return 1;
    case "unsupported":
      return 2;
  }
}

function itemSortLabel(item: UsageItem): string {
  if (item.usage.status === "unsupported") return item.id;
  return item.usage.accountEmail ?? item.usage.planLabel ?? item.id;
}

/**
 * Дедуплицирует наблюдения по подпискам, выбирает лучшее наблюдение в группе,
 * суммирует локальные счётчики Qwen по уникальным хостам, добавляет unsupported
 * для подключённых провайдеров без данных и сортирует итоговый список.
 */
export function deduplicateAndMerge(input: DeduplicateAndMergeInput): UsageItem[] {
  const { observations, providers, providerOrder, hintsByProviderId = {} } = input;
  const catalogById = new Map<string, ProviderCatalogEntry>();
  const catalogIndex = new Map<string, number>();
  providers.forEach((p, idx) => {
    catalogById.set(p.id, p);
    catalogIndex.set(p.id, idx);
  });

  const orderIndex = new Map<string, number>();
  providerOrder.forEach((id, idx) => {
    if (!orderIndex.has(id)) orderIndex.set(id, idx);
  });

  const dedupNamespace = (providerId: string): string =>
    isAntigravityProvider(providerId, catalogById)
      ? ANTIGRAVITY_DEDUP_NS
      : providerId;

  // 1. Отбрасываем not_installed.
  const active = observations.filter(
    (obs) => obs.usage.status !== "not_installed",
  );

  // 2. Пространства провайдеров, по которым уже есть хотя бы одно ok-наблюдение.
  const namespacesWithOk = new Set<string>();
  for (const obs of active) {
    if (obs.usage.status === "ok") {
      namespacesWithOk.add(dedupNamespace(obs.providerId));
    }
  }

  // 3. Первичная группировка.
  const groups = new Map<string, RawObservation[]>();
  // Карта (dedupNamespace + normalizedEmail) -> ключ группы с accountKey,
  // чтобы объединять источники с accountKey и без него по одному email.
  const keyGroupByEmail = new Map<string, string>();
  for (const obs of active) {
    if (obs.accountKey) {
      const email = normalizedEmail(obs);
      if (email) {
        const ns = dedupNamespace(obs.providerId);
        const emailMapKey = `${ns}\0${email}`;
        if (!keyGroupByEmail.has(emailMapKey)) {
          keyGroupByEmail.set(emailMapKey, `key:${ns}\0${obs.accountKey}`);
        }
      }
    }
  }

  // Карта (dedupNamespace + hostId) -> множество идентифицированных групп на хосте.
  // Позволяет объединить анонимное наблюдение внешнего источника (например, antigravity-plus
  // без accountKey/email) с идентифицированным наблюдением того же провайдера на этом хосте.
  const identifiedGroupsByHost = new Map<string, Set<string>>();
  for (const obs of active) {
    if (obs.scopeKind !== "host" || obs.hostId === null) continue;
    const ns = dedupNamespace(obs.providerId);
    let identifiedKey: string | null = null;
    if (obs.accountKey) {
      identifiedKey = `key:${ns}\0${obs.accountKey}`;
    } else {
      const email = normalizedEmail(obs);
      if (email) {
        identifiedKey =
          keyGroupByEmail.get(`${ns}\0${email}`) ?? `email:${ns}\0${email}`;
      }
    }
    if (identifiedKey !== null) {
      const hostKey = `${ns}\0${obs.hostId}`;
      let set = identifiedGroupsByHost.get(hostKey);
      if (!set) {
        set = new Set();
        identifiedGroupsByHost.set(hostKey, set);
      }
      set.add(identifiedKey);
    }
  }

  for (const obs of active) {
    const ns = dedupNamespace(obs.providerId);
    let groupKey: string;
    if (obs.accountKey) {
      groupKey = `key:${ns}\0${obs.accountKey}`;
    } else {
      const email = normalizedEmail(obs);
      if (email) {
        const linked = keyGroupByEmail.get(`${ns}\0${email}`);
        groupKey = linked ?? `email:${ns}\0${email}`;
      } else if (obs.usage.status === "ok") {
        const hostGroups =
          obs.scopeKind === "host" && obs.hostId !== null
            ? identifiedGroupsByHost.get(`${ns}\0${obs.hostId}`)
            : undefined;
        if (hostGroups && hostGroups.size === 1) {
          groupKey = [...hostGroups][0];
        } else {
          groupKey = `anon-ok:${ns}\0${obs.resourceId}`;
        }
      } else {
        if (namespacesWithOk.has(ns)) {
          continue;
        }
        groupKey = `anon-problem:${ns}`;
      }
    }
    const list = groups.get(groupKey);
    if (list) list.push(obs);
    else groups.set(groupKey, [obs]);
  }

  // 4. Слияние каждой группы в UsageItem.
  const items: UsageItem[] = [];
  const coveredProviders = new Set<string>();
  const coveredNamespaces = new Set<string>();

  for (const [groupKey, members] of groups) {
    const sorted = [...members].sort(compareObservationQuality);
    const winner = sorted[0];
    for (const member of members) {
      coveredProviders.add(member.providerId);
      coveredNamespaces.add(dedupNamespace(member.providerId));
    }

    // Если в группе объединились наблюдения разных провайдеров одного семейства
    // (например, antigravity-plus и legacy acp-gemini), выбираем приоритетный доступный id.
    let displayProviderId = winner.providerId;
    const memberProviderIds = new Set(members.map((m) => m.providerId));
    if (memberProviderIds.size > 1) {
      const preferredAvailable = PREFERRED_ANTIGRAVITY_PROVIDER_IDS.find(
        (id) => memberProviderIds.has(id) && catalogById.get(id)?.available,
      );
      if (preferredAvailable) {
        displayProviderId = preferredAvailable;
      } else if (!catalogById.get(displayProviderId)?.available) {
        const anyAvailable = sorted.find(
          (m) => catalogById.get(m.providerId)?.available,
        );
        if (anyAvailable) {
          displayProviderId = anyAvailable.providerId;
        }
      }
    }

    const colonIdx = groupKey.indexOf(":");
    const nulIdx = groupKey.indexOf("\0");
    const itemId =
      colonIdx !== -1 && nulIdx !== -1
        ? `${groupKey.slice(0, colonIdx + 1)}${displayProviderId}${groupKey.slice(nulIdx)}`
        : colonIdx !== -1
          ? `${groupKey.slice(0, colonIdx + 1)}${displayProviderId}`
          : groupKey;

    // Дообогащаем email и planLabel из других ok/expired участников группы.
    let accountEmail = winner.usage.accountEmail;
    let planLabel = winner.usage.planLabel;
    for (const member of sorted.slice(1)) {
      if (member.usage.status !== "ok" && member.usage.status !== "expired") {
        continue;
      }
      if (!accountEmail && member.usage.accountEmail) {
        accountEmail = member.usage.accountEmail;
      }
      if (!planLabel && member.usage.planLabel) {
        planLabel = member.usage.planLabel;
      }
    }

    const catalog = catalogById.get(displayProviderId);
    const hints = hintsByProviderId[displayProviderId];
    const signInHint = hints?.signInHint ?? catalog?.strings.signInHint ?? "";
    const expiredHint =
      hints?.expiredHint ?? catalog?.strings.expiredHint ?? "";

    const base = {
      id: itemId,
      providerId: displayProviderId,
      displayName: catalog?.displayName ?? displayProviderId,
      logoUrl: catalog?.logoUrl ?? null,
      icon: catalog?.icon ?? null,
      strings: {
        iconTint: catalog?.strings.iconTint ?? null,
      },
      signInHint,
      expiredHint,
      observedAt: winner.observedAt,
    };

    switch (winner.usage.status) {
      case "ok": {
        const summedQwen = sumQwenStats(sorted);
        const metrics: UsageMetric[] =
          summedQwen !== null ? formatQwenMetrics(summedQwen) : [];
        items.push({
          ...base,
          usage: {
            status: "ok",
            accountEmail,
            planLabel,
            windows: toDisplayWindows(winner.usage),
            metrics,
          },
        });
        break;
      }
      case "expired":
        items.push({
          ...base,
          usage: {
            status: "expired",
            accountEmail,
            planLabel,
          },
        });
        break;
      case "unauthenticated":
        items.push({
          ...base,
          usage: {
            status: "unauthenticated",
            accountEmail,
            planLabel,
          },
        });
        break;
      case "error":
        items.push({
          ...base,
          usage: {
            status: "error",
            message: winner.usage.message,
            accountEmail,
            planLabel,
          },
        });
        break;
      case "not_installed":
        break;
    }
  }

  // 5. Подключённые провайдеры без наблюдений -> unsupported.
  for (const provider of providers) {
    if (
      !provider.available ||
      coveredProviders.has(provider.id) ||
      coveredNamespaces.has(dedupNamespace(provider.id))
    ) {
      continue;
    }
    const hints = hintsByProviderId[provider.id];
    items.push({
      id: `unsupported:${provider.id}`,
      providerId: provider.id,
      displayName: provider.displayName,
      logoUrl: provider.logoUrl,
      icon: provider.icon,
      strings: {
        iconTint: provider.strings.iconTint,
      },
      signInHint: hints?.signInHint ?? provider.strings.signInHint ?? "",
      expiredHint: hints?.expiredHint ?? provider.strings.expiredHint ?? "",
      observedAt: null,
      usage: { status: "unsupported" },
    });
  }

  // 6. Сортировка: ok -> проблемы -> unsupported;
  //    внутри по providerOrder -> порядку в каталоге -> accountEmail ?? planLabel ?? id.
  items.sort((a, b) => {
    const rankDiff = itemGroupRank(a) - itemGroupRank(b);
    if (rankDiff !== 0) return rankDiff;

    const aOrder = orderIndex.get(a.providerId) ?? Number.POSITIVE_INFINITY;
    const bOrder = orderIndex.get(b.providerId) ?? Number.POSITIVE_INFINITY;
    if (aOrder !== bOrder) return aOrder - bOrder;

    const aCat = catalogIndex.get(a.providerId) ?? Number.POSITIVE_INFINITY;
    const bCat = catalogIndex.get(b.providerId) ?? Number.POSITIVE_INFINITY;
    if (aCat !== bCat) return aCat - bCat;

    return itemSortLabel(a).localeCompare(itemSortLabel(b));
  });

  return items;
}
