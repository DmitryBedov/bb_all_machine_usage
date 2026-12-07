// Тесты aggregate.ts: resolveCollectorProviderIds и deduplicateAndMerge.
import { describe, expect, it } from "vitest";
import {
  deduplicateAndMerge,
  DEFAULT_COLLECTOR_PROVIDER_IDS,
  resolveCollectorProviderIds,
  type ProviderCatalogEntry,
  type RawObservation,
} from "../aggregate.js";
import type { SourceUsage } from "../contract.js";

function catalogEntry(
  overrides: Partial<ProviderCatalogEntry> & { id: string },
): ProviderCatalogEntry {
  return {
    displayName: overrides.id,
    available: true,
    logoUrl: null,
    icon: null,
    strings: { iconTint: null },
    ...overrides,
  };
}

function okUsage(
  overrides: Partial<Extract<SourceUsage, { status: "ok" }>> = {},
): SourceUsage {
  return {
    status: "ok",
    plan: null,
    accountEmail: null,
    planLabel: null,
    windows: [],
    ...overrides,
  };
}

function obs(
  overrides: Partial<RawObservation> & {
    resourceId: string;
    providerId: string;
  },
): RawObservation {
  return {
    accountKey: null,
    observedAt: 1_000,
    scopeKind: "host",
    hostId: "h1",
    hostConnected: true,
    usage: okUsage(),
    ...overrides,
  };
}

describe("resolveCollectorProviderIds", () => {
  const defaults = {
    dshProviderId: DEFAULT_COLLECTOR_PROVIDER_IDS.dsh,
    antigravityProviderId: DEFAULT_COLLECTOR_PROVIDER_IDS.antigravity,
    qwenProviderId: DEFAULT_COLLECTOR_PROVIDER_IDS.qwen,
  };

  it("берёт точное совпадение, эвристику при отсутствии дефолта и уважает явный override", () => {
    const providers: ProviderCatalogEntry[] = [
      catalogEntry({ id: "deepseek-harness", displayName: "DeepSeek Harness" }),
      catalogEntry({ id: "antigravity", displayName: "Antigravity CLI" }),
      catalogEntry({ id: "qwen-cli", displayName: "Qwen Code" }),
    ];

    expect(resolveCollectorProviderIds(providers, defaults)).toEqual({
      dsh: "deepseek-harness",
      antigravity: "antigravity",
      qwen: "qwen-cli",
    });

    // Явная пользовательская настройка не перебивается эвристикой.
    expect(
      resolveCollectorProviderIds(providers, {
        ...defaults,
        dshProviderId: "custom-dsh",
      }),
    ).toMatchObject({ dsh: "custom-dsh", antigravity: "antigravity", qwen: "qwen-cli" });
  });

  it("предпочитает доступный antigravity-plus поверх legacy acp-gemini и отключённого acp-antigravity", () => {
    const providers: ProviderCatalogEntry[] = [
      catalogEntry({ id: "acp-gemini", displayName: "Antigravity", available: true }),
      catalogEntry({ id: "acp-antigravity", displayName: "Google Antigravity", available: false }),
      catalogEntry({
        id: "antigravity-plus",
        displayName: "Antigravity Provider +",
        family: "antigravity",
        available: true,
      }),
    ];

    expect(resolveCollectorProviderIds(providers, defaults).antigravity).toBe(
      "antigravity-plus",
    );

    // Явный override по-прежнему имеет приоритет.
    expect(
      resolveCollectorProviderIds(providers, {
        ...defaults,
        antigravityProviderId: "acp-gemini",
      }).antigravity,
    ).toBe("acp-gemini");
  });
});

describe("deduplicateAndMerge", () => {
  it("дедуплицирует подписку по accountKey и дообогащает email/planLabel", () => {
    const providers = [
      catalogEntry({ id: "acp-antigravity", displayName: "Antigravity" }),
    ];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "antigravity:h1",
          providerId: "acp-antigravity",
          accountKey: "antigravity:email:alice@example.com",
          hostId: "h1",
          observedAt: 2_000,
          usage: okUsage({
            accountEmail: null,
            planLabel: null,
            windows: [
              {
                kind: "five-hour",
                id: "g-5h",
                label: "Gemini · 5ч",
                usedPercent: 25,
                resetsAt: null,
                model: null,
                cost: null,
              },
            ],
          }),
        }),
        obs({
          resourceId: "antigravity:h2",
          providerId: "acp-antigravity",
          accountKey: "antigravity:email:alice@example.com",
          hostId: "h2",
          observedAt: 1_000,
          usage: okUsage({
            accountEmail: "alice@example.com",
            planLabel: "Pro",
          }),
        }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0].usage).toMatchObject({
      status: "ok",
      accountEmail: "alice@example.com",
      planLabel: "Pro",
      windows: [{ label: "Gemini · 5ч", usedPercent: 25 }],
    });
  });

  it("дедуплицирует по normalizedEmail (без учёта регистра) и выбирает connected над disconnected", () => {
    const providers = [catalogEntry({ id: "claude", displayName: "Claude" })];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "sys:h1:claude",
          providerId: "claude",
          hostId: "h1",
          hostConnected: false,
          observedAt: 5_000,
          usage: okUsage({ accountEmail: "User@Test.com", planLabel: "Max" }),
        }),
        obs({
          resourceId: "sys:h2:claude",
          providerId: "claude",
          hostId: "h2",
          hostConnected: true,
          observedAt: 3_000,
          usage: okUsage({ accountEmail: "user@test.com", planLabel: "Max" }),
        }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0].observedAt).toBe(3_000);
  });

  it("анонимные ok разделяются по resourceId, а анонимные проблемы подавляются при наличии ok или схлопываются в одну", () => {
    const providers = [
      catalogEntry({ id: "p-ok", displayName: "P OK" }),
      catalogEntry({ id: "p-err", displayName: "P Err" }),
    ];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({ resourceId: "dsh:h1", providerId: "p-ok", hostId: "h1", usage: okUsage({ planLabel: "$5.00" }) }),
        obs({ resourceId: "dsh:h2", providerId: "p-ok", hostId: "h2", usage: okUsage({ planLabel: "$10.00" }) }),
        obs({
          resourceId: "dsh:h3",
          providerId: "p-ok",
          hostId: "h3",
          usage: { status: "unauthenticated", plan: null, accountEmail: null, planLabel: null },
        }),
        obs({
          resourceId: "err:h1",
          providerId: "p-err",
          hostId: "h1",
          usage: { status: "error", plan: null, accountEmail: null, planLabel: null, message: "boom" },
        }),
        obs({
          resourceId: "err:h2",
          providerId: "p-err",
          hostId: "h2",
          usage: { status: "expired", plan: null, accountEmail: null, planLabel: null },
        }),
      ],
    });
    expect(items.filter((i) => i.providerId === "p-ok")).toHaveLength(2);
    const errItems = items.filter((i) => i.providerId === "p-err");
    expect(errItems).toHaveLength(1);
    // expired (4) побеждает error (2).
    expect(errItems[0].usage.status).toBe("expired");
  });

  it("суммирует QwenLocalStats по уникальным hostId внутри одной подписки", () => {
    const providers = [catalogEntry({ id: "acp-qwen-code", displayName: "Qwen Code" })];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "qwen:h1",
          providerId: "acp-qwen-code",
          accountKey: "qwen:subscription:sub-1",
          hostId: "h1",
          usage: okUsage({ accountEmail: "u@q.test", planLabel: "Plus" }),
          qwenStats: {
            last5h: { requests: 2, totalTokens: 1000, inputTokens: 800, outputTokens: 200 },
            last7d: { requests: 10, totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000 },
            truncated: false,
          },
        }),
        obs({
          resourceId: "qwen:h2",
          providerId: "acp-qwen-code",
          accountKey: "qwen:subscription:sub-1",
          hostId: "h2",
          usage: okUsage({ accountEmail: null, planLabel: null }),
          qwenStats: {
            last5h: { requests: 3, totalTokens: 2000, inputTokens: 1500, outputTokens: 500 },
            last7d: { requests: 20, totalTokens: 100_000, inputTokens: 80_000, outputTokens: 20_000 },
            truncated: true,
          },
        }),
        // Дубль с того же h1 (старее) не должен удваивать счётчик!
        obs({
          resourceId: "qwen:h1-old",
          providerId: "acp-qwen-code",
          accountKey: "qwen:subscription:sub-1",
          hostId: "h1",
          observedAt: 500,
          usage: okUsage(),
          qwenStats: {
            last5h: { requests: 99, totalTokens: 999_999, inputTokens: 999_000, outputTokens: 999 },
            last7d: { requests: 99, totalTokens: 999_999, inputTokens: 999_000, outputTokens: 999 },
            truncated: false,
          },
        }),
      ],
    });
    expect(items).toHaveLength(1);
    const usage = items[0].usage;
    if (usage.status !== "ok") throw new Error("expected ok");
    expect(usage.metrics.map((m) => [m.label, m.value])).toEqual([
      ["5ч", "≥5 запр. · 3K ток."],
      ["7д", "≥30 запр. · 150K ток."],
    ]);
  });

  it("добавляет unsupported для available провайдеров без данных и сортирует ok -> проблемы -> unsupported с учётом providerOrder", () => {
    const providers = [
      catalogEntry({ id: "p-unsup-1", displayName: "Unsup 1", available: true }),
      catalogEntry({ id: "p-disabled", displayName: "Disabled", available: false }),
      catalogEntry({ id: "p-ok-b", displayName: "OK B", available: true }),
      catalogEntry({ id: "p-ok-a", displayName: "OK A", available: true }),
      catalogEntry({ id: "p-prob", displayName: "Problem", available: true }),
    ];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: ["p-ok-a", "p-ok-b"],
      observations: [
        obs({
          resourceId: "r-not-inst",
          providerId: "p-unsup-1",
          usage: { status: "not_installed", plan: null, accountEmail: null, planLabel: null },
        }),
        obs({ resourceId: "r-b", providerId: "p-ok-b", usage: okUsage() }),
        obs({ resourceId: "r-a", providerId: "p-ok-a", usage: okUsage() }),
        obs({
          resourceId: "r-p",
          providerId: "p-prob",
          usage: { status: "unauthenticated", plan: null, accountEmail: null, planLabel: null },
        }),
      ],
    });
    expect(items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["p-ok-a", "ok"],
      ["p-ok-b", "ok"],
      ["p-prob", "unauthenticated"],
      ["p-unsup-1", "unsupported"],
    ]);
  });

  it("две РАЗНЫЕ подписки одного провайдера на разных машинах остаются 2 отдельными элементами", () => {
    const providers = [
      catalogEntry({ id: "codex", displayName: "Codex" }),
      catalogEntry({ id: "acp-dsh", displayName: "DeepSeek Harness" }),
      catalogEntry({ id: "acp-antigravity", displayName: "Antigravity" }),
      catalogEntry({ id: "acp-qwen-code", displayName: "Qwen Code" }),
    ];

    const items = deduplicateAndMerge({
      providers,
      providerOrder: ["codex", "acp-dsh", "acp-antigravity", "acp-qwen-code"],
      observations: [
        // Codex: два разных email -> 2 элемента
        obs({
          resourceId: "codex:h1",
          providerId: "codex",
          hostId: "h1",
          usage: okUsage({ accountEmail: "work@example.com", planLabel: "Pro" }),
        }),
        obs({
          resourceId: "codex:h2",
          providerId: "codex",
          hostId: "h2",
          usage: okUsage({ accountEmail: "personal@example.com", planLabel: "Plus" }),
        }),
        // DSH: два разных accountKey -> 2 элемента
        obs({
          resourceId: "dsh:h1",
          providerId: "acp-dsh",
          accountKey: "dsh:apikey:1111",
          hostId: "h1",
          usage: okUsage({ planLabel: "$10.00" }),
        }),
        obs({
          resourceId: "dsh:h2",
          providerId: "acp-dsh",
          accountKey: "dsh:apikey:2222",
          hostId: "h2",
          usage: okUsage({ planLabel: "$25.00" }),
        }),
        // Antigravity: два разных accountKey -> 2 элемента
        obs({
          resourceId: "antigravity:h1",
          providerId: "acp-antigravity",
          accountKey: "antigravity:email:a@example.com",
          hostId: "h1",
          usage: okUsage({ accountEmail: "a@example.com" }),
        }),
        obs({
          resourceId: "antigravity:h2",
          providerId: "acp-antigravity",
          accountKey: "antigravity:email:b@example.com",
          hostId: "h2",
          usage: okUsage({ accountEmail: "b@example.com" }),
        }),
        // Qwen: два разных sub -> 2 элемента, локальная статистика НЕ смешивается!
        obs({
          resourceId: "qwen:h1",
          providerId: "acp-qwen-code",
          accountKey: "qwen:subscription:sub-a",
          hostId: "h1",
          usage: okUsage({ accountEmail: "a@qwen.test", planLabel: "Plus" }),
          qwenStats: {
            last5h: { requests: 2, totalTokens: 1000, inputTokens: 800, outputTokens: 200 },
            last7d: { requests: 5, totalTokens: 5000, inputTokens: 4000, outputTokens: 1000 },
            truncated: false,
          },
        }),
        obs({
          resourceId: "qwen:h2",
          providerId: "acp-qwen-code",
          accountKey: "qwen:subscription:sub-b",
          hostId: "h2",
          usage: okUsage({ accountEmail: "b@qwen.test", planLabel: "Pro" }),
          qwenStats: {
            last5h: { requests: 4, totalTokens: 2000, inputTokens: 1500, outputTokens: 500 },
            last7d: { requests: 10, totalTokens: 10_000, inputTokens: 8000, outputTokens: 2000 },
            truncated: false,
          },
        }),
      ],
    });

    expect(items.filter((i) => i.providerId === "codex")).toHaveLength(2);
    expect(items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(2);
    expect(items.filter((i) => i.providerId === "acp-antigravity")).toHaveLength(2);

    const qwenItems = items.filter((i) => i.providerId === "acp-qwen-code");
    expect(qwenItems).toHaveLength(2);
    const qwenA = qwenItems.find(
      (i) => i.usage.status === "ok" && i.usage.accountEmail === "a@qwen.test",
    );
    const qwenB = qwenItems.find(
      (i) => i.usage.status === "ok" && i.usage.accountEmail === "b@qwen.test",
    );
    expect(qwenA?.usage).toMatchObject({
      status: "ok",
      metrics: [
        { label: "5ч", value: "2 запр. · 1K ток." },
        { label: "7д", value: "5 запр. · 5K ток." },
      ],
    });
    expect(qwenB?.usage).toMatchObject({
      status: "ok",
      metrics: [
        { label: "5ч", value: "4 запр. · 2K ток." },
        { label: "7д", value: "10 запр. · 10K ток." },
      ],
    });
  });

  it("объединяет наблюдение с accountKey и наблюдение без accountKey по общему normalizedEmail", () => {
    const providers = [catalogEntry({ id: "codex", displayName: "Codex" })];
    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "ext:codex:h1",
          providerId: "codex",
          accountKey: "codex:acct-1",
          hostId: "h1",
          observedAt: 1_000,
          usage: okUsage({ accountEmail: "Dev@Example.com", planLabel: "Plus" }),
        }),
        obs({
          resourceId: "system:h2:codex",
          providerId: "codex",
          accountKey: null,
          hostId: "h2",
          observedAt: 2_000,
          usage: okUsage({ accountEmail: "dev@example.com", planLabel: "Plus" }),
        }),
      ],
    });
    expect(items).toHaveLength(1);
    expect(items[0].observedAt).toBe(2_000);
  });

  it("дедуплицирует анонимные наблюдения antigravity-plus с локальным сборщиком по хостам и между legacy acp-gemini и antigravity-plus", () => {
    const providers = [
      catalogEntry({ id: "acp-gemini", displayName: "Antigravity", available: true }),
      catalogEntry({
        id: "antigravity-plus",
        displayName: "Antigravity Provider +",
        family: "antigravity",
        available: true,
      }),
    ];

    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        // Локальный сборщик на двух машинах с одним аккаунтом (даже если под legacy acp-gemini)
        obs({
          resourceId: "antigravity:h1",
          providerId: "acp-gemini",
          accountKey: "antigravity:email:max@example.com",
          hostId: "h1",
          observedAt: 1_000,
          usage: okUsage({
            accountEmail: "max@example.com",
            windows: [
              {
                kind: "five-hour",
                id: "g-5h",
                label: "Gemini · 5ч",
                usedPercent: 31.7,
                resetsAt: "2026-12-06T23:47:29Z",
                model: null,
                cost: null,
              },
            ],
          }),
        }),
        obs({
          resourceId: "antigravity:h2",
          providerId: "acp-gemini",
          accountKey: "antigravity:email:max@example.com",
          hostId: "h2",
          observedAt: 1_100,
          usage: okUsage({
            accountEmail: "max@example.com",
            windows: [
              {
                kind: "five-hour",
                id: "g-5h",
                label: "Gemini · 5ч",
                usedPercent: 31.8,
                resetsAt: "2026-12-06T23:47:29Z",
                model: null,
                cost: null,
              },
            ],
          }),
        }),
        // Внешний источник antigravity-plus на тех же двух машинах без accountKey/email
        obs({
          resourceId: 'antigravity-plus:["h1","antigravity-plus"]',
          providerId: "antigravity-plus",
          accountKey: null,
          hostId: "h1",
          observedAt: 1_500,
          usage: okUsage({
            accountEmail: null,
            windows: [
              {
                kind: "five-hour",
                id: "g-5h",
                label: "Gemini 5h",
                usedPercent: 31,
                resetsAt: "2026-12-06T23:47:29.000Z",
                model: null,
                cost: null,
              },
            ],
          }),
        }),
        obs({
          resourceId: 'antigravity-plus:["h2","antigravity-plus"]',
          providerId: "antigravity-plus",
          accountKey: null,
          hostId: "h2",
          observedAt: 2_000,
          usage: okUsage({
            accountEmail: null,
            windows: [
              {
                kind: "five-hour",
                id: "g-5h",
                label: "Gemini 5h",
                usedPercent: 32,
                resetsAt: "2026-12-06T23:47:29.000Z",
                model: null,
                cost: null,
              },
            ],
          }),
        }),
      ],
    });

    // Все 4 наблюдения схлопываются в 1 элемент, и acp-gemini не даёт лишний unsupported.
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "key:antigravity-plus\0antigravity:email:max@example.com",
      providerId: "antigravity-plus",
      displayName: "Antigravity Provider +",
      usage: {
        status: "ok",
        accountEmail: "max@example.com",
      },
    });
  });

  it("сохраняет два разных аккаунта Antigravity на разных машинах при анонимных наблюдениях antigravity-plus", () => {
    const providers = [
      catalogEntry({
        id: "antigravity-plus",
        displayName: "Antigravity Provider +",
        family: "antigravity",
        available: true,
      }),
    ];

    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "antigravity:h1",
          providerId: "antigravity-plus",
          accountKey: "antigravity:email:alice@example.com",
          hostId: "h1",
          observedAt: 1_000,
          usage: okUsage({ accountEmail: "alice@example.com" }),
        }),
        obs({
          resourceId: 'antigravity-plus:["h1","antigravity-plus"]',
          providerId: "antigravity-plus",
          accountKey: null,
          hostId: "h1",
          observedAt: 1_500,
          usage: okUsage({ accountEmail: null }),
        }),
        obs({
          resourceId: "antigravity:h2",
          providerId: "antigravity-plus",
          accountKey: "antigravity:email:bob@example.com",
          hostId: "h2",
          observedAt: 1_000,
          usage: okUsage({ accountEmail: "bob@example.com" }),
        }),
        obs({
          resourceId: 'antigravity-plus:["h2","antigravity-plus"]',
          providerId: "antigravity-plus",
          accountKey: null,
          hostId: "h2",
          observedAt: 1_500,
          usage: okUsage({ accountEmail: null }),
        }),
      ],
    });

    expect(items).toHaveLength(2);
    expect(
      items.map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)).sort(),
    ).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("не добавляет unsupported для legacy acp-gemini, если antigravity-plus уже покрывает Antigravity", () => {
    const providers = [
      catalogEntry({ id: "acp-gemini", displayName: "Antigravity", available: true }),
      catalogEntry({
        id: "antigravity-plus",
        displayName: "Antigravity Provider +",
        family: "antigravity",
        available: true,
      }),
    ];

    const items = deduplicateAndMerge({
      providers,
      providerOrder: [],
      observations: [
        obs({
          resourceId: "antigravity:h1",
          providerId: "antigravity-plus",
          accountKey: "antigravity:email:max@example.com",
          hostId: "h1",
          usage: okUsage({ accountEmail: "max@example.com" }),
        }),
      ],
    });

    expect(items).toHaveLength(1);
    expect(items[0].providerId).toBe("antigravity-plus");
  });
});
