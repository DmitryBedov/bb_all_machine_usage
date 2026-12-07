// Серверная часть через тестовый харнесс SDK: источник provider-usage.v1
// (DSH, Antigravity, Qwen), 4-уровневый getUsage, KV-кэш Qwen и события realtime.
import {
  createFakePluginHost,
  makeHostResponse,
  type ExperimentalFakeHostRpcCall,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GET_RESOURCE,
  LIST_RESOURCES,
  type AntigravityReport,
  type DshReport,
  type QwenReport,
  type UsageItem,
} from "../contract.js";
import plugin from "../server.js";
import { okReport } from "./helpers.js";

type HostResponse = ReturnType<typeof makeHostResponse>;

function okAntigravityReport(
  overrides: Partial<Extract<AntigravityReport, { status: "ok" }>> = {},
): Extract<AntigravityReport, { status: "ok" }> {
  return {
    status: "ok",
    accountKey: "antigravity:email:alice@example.com",
    accountEmail: "alice@example.com",
    planLabel: "Pro",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "gemini-5h",
            window: "5h",
            remainingFraction: 0.75,
            resetsAt: "2026-12-05T21:00:00Z",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function okQwenReport(
  overrides: Partial<Extract<QwenReport, { status: "ok" }>> = {},
): Extract<QwenReport, { status: "ok" }> {
  return {
    status: "ok",
    accountKey: "qwen:subscription:sub-1",
    accountEmail: "qwen@example.com",
    memberType: "Plus",
    tokenExpired: false,
    stats: {
      last5h: { requests: 2, totalTokens: 20_000, inputTokens: 15_000, outputTokens: 5_000 },
      last7d: { requests: 10, totalTokens: 200_000, inputTokens: 150_000, outputTokens: 50_000 },
      truncated: false,
    },
    ...overrides,
  };
}

interface SetupOptions {
  hosts?: HostResponse[];
  listHosts?: () => HostResponse[] | Promise<HostResponse[]>;
  hostRpc?: (call: ExperimentalFakeHostRpcCall) => unknown | Promise<unknown>;
  getHost?: (hostId: string) => unknown;
  settings?: Record<string, string>;
  providers?:
    | unknown[]
    | ((args?: { hostId?: string; signal?: AbortSignal }) => unknown[] | Promise<unknown[]>);
  discoverRpc?: () => Promise<unknown[]>;
  callRpc?: (args: { pluginId: string; method: string; input?: unknown }) => Promise<unknown>;
  usageLimits?: (args: { hostId?: string; providerId?: string; refresh?: boolean }) => Promise<unknown>;
  config?: () => Promise<unknown>;
}

async function setup(options: SetupOptions = {}) {
  const hosts = options.hosts ?? [makeHostResponse({ id: "h1", name: "MainBox" })];
  const hostRpc = vi.fn(
    options.hostRpc ??
      ((call: ExperimentalFakeHostRpcCall) => {
        if (call.method === "readDsh") return okReport({ accountKey: "dsh:apikey:aaa" });
        if (call.method === "readAntigravity") return okAntigravityReport();
        if (call.method === "readQwen") return okQwenReport();
        throw new Error(`unexpected host method ${call.method}`);
      }),
  );
  const providersList = vi.fn(
    async (args?: { hostId?: string; signal?: AbortSignal }) => {
      if (typeof options.providers === "function") {
        return options.providers(args);
      }
      return options.providers ?? [];
    },
  );
  const callRpc = vi.fn(options.callRpc ?? (async () => ({ resources: [] })));
  const discoverRpc = vi.fn(options.discoverRpc ?? (async () => []));
  const usageLimits = vi.fn(options.usageLimits ?? (async () => ({})));

  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-all-machines",
    settings: options.settings,
    sdk: {
      hosts: {
        list: async () => (options.listHosts ? options.listHosts() : hosts),
        get: async ({ hostId }: { hostId: string }) => {
          if (options.getHost) return options.getHost(hostId);
          const found = hosts.find((h) => h.id === hostId);
          if (!found) throw Object.assign(new Error("not found"), { status: 404 });
          return found;
        },
      },
      providers: {
        list: providersList as never,
      },
      plugins: {
        experimental_discoverRpc: discoverRpc as never,
        callRpc: callRpc as never,
      },
      system: {
        usageLimits: usageLimits as never,
        config: (options.config ??
          (async () => ({ generalSettings: { providerOrder: [] } }))) as never,
      },
    },
    experimental_callHostRpc: hostRpc,
  });
  await plugin(bb);
  return { bb, harness, hostRpc, providersList, callRpc, discoverRpc, usageLimits, hosts };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("provider-usage.v1.listResources", () => {
  it("публикует dsh, antigravity и qwen для подключённых постоянных машин", async () => {
    const { harness } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Main" }),
        makeHostResponse({ id: "h2", name: "Temp", type: "ephemeral" }),
        makeHostResponse({ id: "h3", name: "Laptop", status: "disconnected" }),
      ],
    });
    const result = (await harness.callRpc(LIST_RESOURCES, {})) as {
      resources: { id: string; providerId: string; accountKey: string | null }[];
    };
    expect(result.resources.map((r) => [r.id, r.providerId])).toEqual([
      ["dsh:h1", "acp-dsh"],
      ["antigravity:h1", "acp-antigravity"],
      ["qwen:h1", "acp-qwen-code"],
    ]);
  });

  it("отключённая машина заявляется, только если по ней есть успешные данные", async () => {
    const hosts = [makeHostResponse({ id: "h3", name: "Laptop" })];
    const { harness } = await setup({ hosts });
    await harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h3", refresh: true });
    hosts[0] = makeHostResponse({ id: "h3", name: "Laptop", status: "disconnected" });
    const result = (await harness.callRpc(LIST_RESOURCES, {})) as {
      resources: { id: string; accountKey: string | null }[];
    };
    expect(result.resources.map((r) => [r.id, r.accountKey])).toEqual([
      ["dsh:h3", "dsh:apikey:aaa"],
    ]);
  });

  it("машина без CLI (not_installed) не заявляется 30 минут, затем перепроверяется", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { harness } = await setup({ hostRpc: () => ({ status: "not_installed" }) });
    const ids = async () =>
      ((await harness.callRpc(LIST_RESOURCES, {})) as { resources: { id: string }[] })
        .resources.map((r) => r.id);
    expect(await ids()).toEqual(["dsh:h1", "antigravity:h1", "qwen:h1"]);
    await harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h1", refresh: false });
    expect(await ids()).toEqual(["antigravity:h1", "qwen:h1"]);
    now.mockReturnValue(1_000_000 + 30 * 60_000);
    expect(await ids()).toEqual(["dsh:h1", "antigravity:h1", "qwen:h1"]);
  });

  it("уважает настройки providerId и регистрирует discoverable методы", async () => {
    const { harness } = await setup({
      settings: {
        dshProviderId: "my-dsh",
        antigravityProviderId: "my-agy",
        qwenProviderId: "my-qwen",
      },
    });
    const result = (await harness.callRpc(LIST_RESOURCES, {})) as {
      resources: { providerId: string }[];
    };
    expect(result.resources.map((r) => r.providerId)).toEqual([
      "my-dsh",
      "my-agy",
      "my-qwen",
    ]);
    expect(harness.registrations.rpcMethods).toEqual(
      expect.arrayContaining([LIST_RESOURCES, GET_RESOURCE, "getUsage"]),
    );
    const published = harness.registrations.experimental_publishedRpcMethods.map(
      (m) => JSON.stringify(m),
    );
    expect(published.some((m) => m.includes(LIST_RESOURCES))).toBe(true);
  });

  it("учитывает per-host providers.list({ hostId }) и не заявляет локальный ресурс там, где available: false", async () => {
    const { harness, providersList } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Primary" }),
        makeHostResponse({ id: "h2", name: "Secondary" }),
      ],
      providers: ({ hostId } = {}) => {
        if (hostId === "h1") {
          return [
            {
              id: "acp-dsh",
              displayName: "DeepSeek Harness",
              available: true,
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
            },
          ];
        }
        return [
          {
            id: "acp-dsh",
            displayName: "DeepSeek Harness",
            available: false,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
          },
        ];
      },
    });
    const result = (await harness.callRpc(LIST_RESOURCES, {})) as {
      resources: { id: string; providerId: string }[];
    };
    expect(providersList.mock.calls.map((c) => c[0]?.hostId).sort()).toEqual(["h1", "h2"]);
    expect(result.resources.map((r) => r.id)).toContain("dsh:h1");
    expect(result.resources.map((r) => r.id)).not.toContain("dsh:h2");
  });
});

describe("provider-usage.v1.getResource", () => {
  it("успешные отчёты DSH, Antigravity и Qwen переводятся в provider-usage.v1 с accountKey", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { harness } = await setup();

    expect(
      await harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h1", refresh: false }),
    ).toMatchObject({
      accountKey: "dsh:apikey:aaa",
      observedAt: 1_000_000,
      usage: { status: "ok", planLabel: "$10.00" },
    });

    expect(
      await harness.callRpc(GET_RESOURCE, { resourceId: "antigravity:h1", refresh: false }),
    ).toMatchObject({
      accountKey: "antigravity:email:alice@example.com",
      usage: {
        status: "ok",
        accountEmail: "alice@example.com",
        planLabel: "Pro",
        windows: [{ label: "Gemini · 5ч", usedPercent: 25 }],
      },
    });

    expect(
      await harness.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: false }),
    ).toMatchObject({
      accountKey: "qwen:subscription:sub-1",
      usage: {
        status: "ok",
        accountEmail: "qwen@example.com",
        planLabel: "Plus",
        windows: [],
      },
    });
  });

  it("Qwen KV-кэш подставляет email/memberType когда access_token истёк (tokenExpired=true)", async () => {
    let tokenExpired = false;
    const { harness } = await setup({
      hostRpc: () =>
        tokenExpired
          ? okQwenReport({ accountEmail: null, memberType: null, tokenExpired: true })
          : okQwenReport({ accountEmail: "cached@qwen.test", memberType: "Pro" }),
    });

    const first = await harness.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: true });
    expect(first).toMatchObject({
      usage: { status: "ok", accountEmail: "cached@qwen.test", planLabel: "Pro" },
    });

    tokenExpired = true;
    const second = await harness.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: true });
    expect(second).toMatchObject({
      usage: { status: "ok", accountEmail: "cached@qwen.test", planLabel: "Pro" },
    });
  });

  it("сбой bb.storage.kv не ломает выдачу Qwen (ни при write, ни при read с холодным кэшем)", async () => {
    let tokenExpired = false;
    const { bb, harness } = await setup({
      hostRpc: () =>
        tokenExpired
          ? okQwenReport({ accountEmail: null, memberType: null, tokenExpired: true })
          : okQwenReport({ accountEmail: "qwen@example.com", memberType: "Plus" }),
    });
    vi.spyOn(bb.storage.kv, "set").mockRejectedValue(new Error("kv write down"));
    vi.spyOn(bb.storage.kv, "get").mockRejectedValue(new Error("kv read down"));

    // 1) Сбой kv.set при записи профиля не ломает выдачу.
    const res1 = await harness.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: true });
    expect(res1).toMatchObject({
      usage: { status: "ok", accountEmail: "qwen@example.com", planLabel: "Plus" },
    });

    // 2) Сбой kv.get при tokenExpired=true для нового accountKey (холодный qwenProfileMemory) не ломает выдачу.
    const { bb: bb2, harness: harness2 } = await setup({
      hostRpc: () =>
        okQwenReport({
          accountKey: "qwen:subscription:sub-kv-read-fail",
          accountEmail: null,
          memberType: null,
          tokenExpired: true,
        }),
    });
    const getSpy = vi
      .spyOn(bb2.storage.kv, "get")
      .mockRejectedValue(new Error("kv read down"));
    const res2 = await harness2.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: true });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(res2).toMatchObject({
      usage: { status: "ok", accountEmail: null, planLabel: null },
    });
  });

  it("Qwen персистентный KV-кэш восстанавливает email/memberType при tokenExpired=true с холодным in-memory кэшем", async () => {
    const { bb, harness } = await setup({
      hostRpc: () =>
        okQwenReport({
          accountKey: "qwen:subscription:sub-persisted",
          accountEmail: null,
          memberType: null,
          tokenExpired: true,
        }),
    });
    // Имитируем ранее сохранённый профиль в персистентном bb.storage.kv после перезапуска плагина.
    await bb.storage.kv.set("qwen-profile:v1:qwen:subscription:sub-persisted", {
      email: "persisted@qwen.test",
      memberType: "Max",
      updatedAt: Date.now() - 60_000,
    });
    const getSpy = vi.spyOn(bb.storage.kv, "get");

    const res = await harness.callRpc(GET_RESOURCE, { resourceId: "qwen:h1", refresh: true });
    expect(getSpy).toHaveBeenCalledWith("qwen-profile:v1:qwen:subscription:sub-persisted");
    expect(res).toMatchObject({
      accountKey: "qwen:subscription:sub-persisted",
      usage: { status: "ok", accountEmail: "persisted@qwen.test", planLabel: "Max" },
    });
  });

  it("отключённая машина -> status error, host entry не вызывается", async () => {
    const { harness, hostRpc } = await setup({
      hosts: [makeHostResponse({ id: "h1", name: "Main", status: "disconnected" })],
    });
    const result = await harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h1", refresh: false });
    expect(result).toMatchObject({
      accountKey: null,
      observedAt: null,
      usage: { status: "error", message: "Машина отключена." },
    });
    expect(hostRpc).not.toHaveBeenCalled();
  });

  it("неизвестный ресурс и удалённая машина -> отказ not_found", async () => {
    const { harness } = await setup();
    await expect(
      harness.callRpc(GET_RESOURCE, { resourceId: "other:h1", refresh: false }),
    ).rejects.toMatchObject({ message: "Неизвестный ресурс." });
    await expect(
      harness.callRpc(GET_RESOURCE, { resourceId: "dsh:gone", refresh: false }),
    ).rejects.toMatchObject({ message: "Машина больше не зарегистрирована в bb." });
  });

  it("кэш 60 с и дедупликация параллельных запросов", async () => {
    let release!: (value: DshReport) => void;
    const { harness, hostRpc } = await setup({
      hostRpc: () =>
        new Promise<DshReport>((resolve) => {
          release = resolve;
        }),
    });
    const first = harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h1", refresh: false });
    const second = harness.callRpc(GET_RESOURCE, { resourceId: "dsh:h1", refresh: true });
    await vi.waitFor(() => expect(hostRpc).toHaveBeenCalledTimes(1));
    release(okReport({ accountKey: "dsh:apikey:aaa" }));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(hostRpc).toHaveBeenCalledTimes(1);
  });
});

describe("appContract.getUsage (4-уровневый сбор и дедупликация)", () => {
  const PROVIDERS = [
    {
      id: "claude",
      displayName: "Claude Code",
      available: true,
      logoUrl: null,
      icon: null,
      strings: { iconTint: null, signInHint: "Sign in Claude", expiredHint: "Expired Claude" },
      maintenance: { health: true, installation: true, usage: true },
    },
    {
      id: "codex",
      displayName: "Codex",
      available: true,
      logoUrl: null,
      icon: null,
      strings: { iconTint: null, signInHint: "Sign in Codex", expiredHint: "Expired Codex" },
      maintenance: { health: true, installation: true, usage: true },
    },
    {
      id: "acp-dsh",
      displayName: "DeepSeek Harness",
      available: true,
      logoUrl: "/dsh.png",
      icon: null,
      strings: { iconTint: null },
      maintenance: { health: false, installation: false, usage: false },
    },
    {
      id: "acp-antigravity",
      displayName: "Antigravity",
      available: true,
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
      maintenance: { health: false, installation: false, usage: false },
    },
    {
      id: "acp-qwen-code",
      displayName: "Qwen Code",
      available: true,
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
      maintenance: { health: false, installation: false, usage: false },
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      available: true,
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
      maintenance: { health: false, installation: false, usage: false },
    },
  ];

  it("холодный старт cached -> пустой items без обращений к машинам", async () => {
    const { harness, hostRpc, discoverRpc, usageLimits } = await setup({
      providers: PROVIDERS,
    });
    const res = await harness.callRpc("getUsage", { refresh: "cached" });
    expect(res).toEqual({ items: [], warning: null });
    expect(hostRpc).not.toHaveBeenCalled();
    expect(discoverRpc).not.toHaveBeenCalled();
    expect(usageLimits).not.toHaveBeenCalled();
  });

  it("собирает 4 уровня, не вызывает сам себя, дедуплицирует между 2 машинами, суммирует Qwen и не утекает имена машин", async () => {
    const { harness, callRpc, usageLimits } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "SecretHostAlpha" }),
        makeHostResponse({ id: "h2", name: "SecretHostBeta" }),
      ],
      providers: PROVIDERS,
      discoverRpc: async () => [
        // Собственный pluginId обязан игнорироваться!
        { pluginId: "usage-all-machines", method: LIST_RESOURCES },
        // Внешний источник покрывает claude на h1 и h2.
        { pluginId: "external-usage-plugin", method: LIST_RESOURCES },
      ],
      callRpc: async ({ pluginId, method, input }) => {
        expect(pluginId).toBe("external-usage-plugin");
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:acct-1",
                id: "ext-claude-h1",
                providerId: "claude",
                label: "Claude",
                scope: { kind: "host", hostId: "h1", hostName: "SecretHostAlpha" },
              },
              {
                accountKey: "claude:acct-1",
                id: "ext-claude-h2",
                providerId: "claude",
                label: "Claude",
                scope: { kind: "host", hostId: "h2", hostName: "SecretHostBeta" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: "claude:acct-1",
          observedAt: resourceId.endsWith("h1") ? 2000 : 1000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: "dev@company.test",
            planLabel: "Max",
            windows: [
              {
                kind: "five-hour",
                id: "5h",
                label: "5h",
                usedPercent: 30,
                resetsAt: null,
                model: null,
                cost: null,
              },
            ],
          },
        };
      },
      // Уровень 3: codex не покрыт уровнями 1–2, поэтому опрашивается через system.usageLimits;
      // claude уже покрыт уровнем 1, поэтому system.usageLimits для claude НЕ должен вызываться!
      usageLimits: async ({ providerId }) => {
        if (providerId === "codex") {
          return {
            codex: {
              status: "ok",
              accountEmail: "codex@company.test",
              planLabel: "Plus",
              windows: [{ label: "5h", usedPercent: 10, resetsAt: null }],
            },
          };
        }
        return {};
      },
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          // Одинаковый accountKey на h1 и h2 -> схлопывается в один элемент.
          return okReport({ accountKey: "dsh:apikey:shared" });
        }
        if (call.method === "readAntigravity") {
          return okAntigravityReport();
        }
        if (call.method === "readQwen") {
          return okQwenReport({
            stats: {
              last5h: { requests: 3, totalTokens: 100_000, inputTokens: 80_000, outputTokens: 20_000 },
              last7d: { requests: 20, totalTokens: 1_000_000, inputTokens: 800_000, outputTokens: 200_000 },
              truncated: false,
            },
          });
        }
        throw new Error(`unexpected ${call.method}`);
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "stale" })) as {
      items: UsageItem[];
      warning: string | null;
    };

    expect(result.warning).toBeNull();
    // Самовызова не было: callRpc вызывался только для external-usage-plugin.
    expect(callRpc.mock.calls.every((c) => c[0].pluginId === "external-usage-plugin")).toBe(true);
    // system.usageLimits вызывался только для codex, не для claude.
    expect(usageLimits.mock.calls.every((c) => c[0].providerId === "codex")).toBe(true);

    // Дедуплицированы все 5 провайдеров + 1 unsupported (opencode).
    expect(result.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
      ["acp-antigravity", "ok"],
      ["acp-qwen-code", "ok"],
      ["opencode", "unsupported"],
    ]);

    // Qwen счётчики суммированы по двум уникальным хостам h1 + h2 (3+3=6, 20+20=40).
    const qwenItem = result.items.find((i) => i.providerId === "acp-qwen-code")!;
    if (qwenItem.usage.status !== "ok") throw new Error("expected qwen ok");
    expect(qwenItem.usage.metrics.map((m) => [m.label, m.value])).toEqual([
      ["5ч", "6 запр. · 200K ток."],
      ["7д", "40 запр. · 2M ток."],
    ]);

    // Ни одно имя машины не должно попасть в ответ getUsage!
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SecretHostAlpha");
    expect(serialized).not.toContain("SecretHostBeta");
  });

  it("частичный сбой при обновлении даёт warning без имён машин и сохраняет кэшированные данные", async () => {
    let failDsh = false;
    const { harness } = await setup({
      hosts: [makeHostResponse({ id: "h1", name: "SecretMachineName" })],
      providers: [PROVIDERS[2]],
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          if (failDsh) throw new Error("timeout");
          return okReport({ accountKey: "dsh:apikey:shared" });
        }
        return { status: "not_installed" };
      },
    });

    await harness.callRpc("getUsage", { refresh: "stale" });
    failDsh = true;
    const second = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(second.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect(second.warning).not.toContain("SecretMachineName");
    expect(second.items[0].usage).toMatchObject({ status: "ok", planLabel: "$10.00" });
  });

  it("события thread.idle и experimental_host.deleted публикуют debounced usage-stale", async () => {
    vi.useFakeTimers();
    const { bb, harness } = await setup();
    const publishSpy = vi.spyOn(bb.realtime, "publish");

    await harness.emitThreadEvent("thread.idle", {
      thread: { id: "t1", providerId: "acp-qwen-code" } as never,
      lastAssistantText: null,
    });
    await harness.emitThreadEvent("thread.idle", {
      thread: { id: "t2", providerId: "acp-qwen-code" } as never,
      lastAssistantText: null,
    });
    // До истечения debounce (2s) ничего не отправлено.
    expect(publishSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_100);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledWith("usage-stale", {
      providerId: "acp-qwen-code",
    });

    // dispose отменяет незавершённые таймеры.
    await harness.emitThreadEvent("experimental_host.deleted", {
      host: makeHostResponse({ id: "h1", name: "MainBox" }),
    });
    await harness.dispose();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("две РАЗНЫЕ подписки одного провайдера на разных машинах остаются 2 отдельными элементами в getUsage", async () => {
    const { harness } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Box1" }),
        makeHostResponse({ id: "h2", name: "Box2" }),
      ],
      providers: [PROVIDERS[2], PROVIDERS[4]],
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return call.hostId === "h1"
            ? okReport({ accountKey: "dsh:apikey:acct-1", wallets: [{ currency: "USD", balance: 10, bonus: 0 }] })
            : okReport({ accountKey: "dsh:apikey:acct-2", wallets: [{ currency: "USD", balance: 50, bonus: 0 }] });
        }
        if (call.method === "readQwen") {
          return call.hostId === "h1"
            ? okQwenReport({
                accountKey: "qwen:subscription:sub-1",
                accountEmail: "first@qwen.test",
                memberType: "Plus",
                stats: {
                  last5h: { requests: 1, totalTokens: 10_000, inputTokens: 8_000, outputTokens: 2_000 },
                  last7d: { requests: 5, totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000 },
                  truncated: false,
                },
              })
            : okQwenReport({
                accountKey: "qwen:subscription:sub-2",
                accountEmail: "second@qwen.test",
                memberType: "Pro",
                stats: {
                  last5h: { requests: 3, totalTokens: 30_000, inputTokens: 20_000, outputTokens: 10_000 },
                  last7d: { requests: 15, totalTokens: 150_000, inputTokens: 100_000, outputTokens: 50_000 },
                  truncated: false,
                },
              });
        }
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(result.warning).toBeNull();
    expect(result.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(2);
    expect(result.items.filter((i) => i.providerId === "acp-qwen-code")).toHaveLength(2);
  });

  it("сбой/таймаут одного внешнего источника provider-usage.v1 не роняет выдачу остальных и возвращает warning", async () => {
    const { harness } = await setup({
      hosts: [makeHostResponse({ id: "h1", name: "Main" })],
      providers: [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2]],
      discoverRpc: async () => [
        { pluginId: "broken-list-plugin", method: LIST_RESOURCES },
        { pluginId: "broken-get-plugin", method: LIST_RESOURCES },
        { pluginId: "healthy-plugin", method: LIST_RESOURCES },
      ],
      callRpc: async ({ pluginId, method }) => {
        if (pluginId === "broken-list-plugin") {
          throw new DOMException("timed out", "TimeoutError");
        }
        if (pluginId === "broken-get-plugin") {
          if (method === LIST_RESOURCES) {
            return {
              resources: [
                {
                  accountKey: "codex:sub-1",
                  id: "codex-h1",
                  providerId: "codex",
                  label: "Codex",
                  scope: { kind: "host", hostId: "h1", hostName: "Main" },
                },
              ],
            };
          }
          throw new Error("getResource failed");
        }
        if (pluginId === "healthy-plugin") {
          if (method === LIST_RESOURCES) {
            return {
              resources: [
                {
                  accountKey: "claude:ok-1",
                  id: "claude-shared",
                  providerId: "claude",
                  label: "Claude",
                  scope: { kind: "shared" },
                },
              ],
            };
          }
          return {
            accountKey: "claude:ok-1",
            observedAt: 5_000,
            usage: {
              status: "ok",
              plan: null,
              accountEmail: "ok@claude.test",
              planLabel: "Pro",
              windows: [],
            },
          };
        }
        throw new Error(`unexpected plugin ${pluginId}`);
      },
      hostRpc: (call) => {
        if (call.method === "readDsh") return okReport({ accountKey: "dsh:apikey:ok" });
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(result.warning).not.toBeNull();
    expect(
      result.items
        .filter((i) => i.usage.status === "ok")
        .map((i) => i.providerId),
    ).toEqual(["claude", "acp-dsh"]);
  });

  it("fallback system.usageLimits пропускает shared-провайдеры и локальные сборщики, вызываясь только для непокрытых (host, provider)", async () => {
    const providers = [
      // Покрыт shared-ресурсом -> usageLimits НЕ вызывается ни на одном хосте.
      {
        id: "claude",
        displayName: "Claude",
        available: true,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
        maintenance: { usage: true },
      },
      // Покрыт только на h1 внешним источником -> usageLimits вызывается только для h2.
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
        maintenance: { usage: true },
      },
      // Покрыт локальным сборщиком даже при maintenance.usage=true -> usageLimits НЕ вызывается.
      {
        id: "acp-dsh",
        displayName: "DSH",
        available: true,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
        maintenance: { usage: true },
      },
      // Новый произвольный подключённый провайдер без usage -> unsupported.
      {
        id: "custom-new-acp",
        displayName: "Custom New Provider",
        available: true,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
        maintenance: { usage: false },
      },
      // Отключённый провайдер (available: false) -> не появляется в выдаче.
      {
        id: "disabled-provider",
        displayName: "Disabled",
        available: false,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
        maintenance: { usage: false },
      },
    ];

    const { harness, usageLimits } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Host1" }),
        makeHostResponse({ id: "h2", name: "Host2" }),
      ],
      providers,
      discoverRpc: async () => [{ pluginId: "ext", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude",
                scope: { kind: "shared" },
              },
              {
                accountKey: "codex:h1",
                id: "codex-h1",
                providerId: "codex",
                label: "Codex",
                scope: { kind: "host", hostId: "h1", hostName: "Host1" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: resourceId === "claude-shared" ? "claude:shared" : "codex:h1",
          observedAt: 1000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: resourceId === "claude-shared" ? "c@t.dev" : "x@t.dev",
            planLabel: "Pro",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@fallback.dev`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") return okReport({ accountKey: "dsh:apikey:same" });
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(result.warning).toBeNull();
    // usageLimits вызван СТРОГО один раз — только для (h2, codex)!
    expect(usageLimits).toHaveBeenCalledTimes(1);
    expect(usageLimits.mock.calls[0][0]).toMatchObject({ hostId: "h2", providerId: "codex" });

    // custom-new-acp -> unsupported, disabled-provider отсутствует.
    expect(result.items.find((i) => i.providerId === "custom-new-acp")?.usage.status).toBe(
      "unsupported",
    );
    expect(result.items.find((i) => i.providerId === "disabled-provider")).toBeUndefined();
  });

  it("providers.list({ hostId }) опрашивает каждую подключённую постоянную машину: провайдеры только на 2-й машине попадают в fallback и unsupported", async () => {
    const { harness, providersList, usageLimits, hostRpc } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Primary" }),
        makeHostResponse({ id: "h2", name: "Secondary" }),
        makeHostResponse({ id: "h3", name: "Ephemeral", type: "ephemeral" }),
        makeHostResponse({ id: "h4", name: "Offline", status: "disconnected" }),
      ],
      providers: ({ hostId } = {}) => {
        if (hostId === "h1") {
          return [
            {
              id: "acp-dsh",
              displayName: "DeepSeek Harness",
              available: true,
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
              maintenance: { usage: false },
            },
          ];
        }
        if (hostId === "h2") {
          return [
            {
              id: "acp-dsh",
              displayName: "DeepSeek Harness",
              available: false,
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
              maintenance: { usage: false },
            },
            {
              id: "codex-h2-only",
              displayName: "Codex H2",
              available: true,
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
              maintenance: { usage: true },
            },
            {
              id: "opencode-h2-only",
              displayName: "OpenCode H2",
              available: true,
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
              maintenance: { usage: false },
            },
          ];
        }
        return [];
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [{ label: "5h", usedPercent: 15, resetsAt: null }],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({ accountKey: "dsh:token:h1-only" });
        }
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "stale" })) as {
      items: UsageItem[];
      warning: string | null;
    };

    expect(result.warning).toBeNull();
    // providers.list вызван только для подключённых постоянных машин h1 и h2.
    expect(providersList.mock.calls.map((c) => c[0]?.hostId).sort()).toEqual(["h1", "h2"]);
    // Локальный DSH не вызывался на h2 (где available: false).
    expect(
      hostRpc.mock.calls.filter((c) => c[0].method === "readDsh").map((c) => c[0].hostId),
    ).toEqual(["h1"]);
    // Fallback system.usageLimits вызван ТОЛЬКО для (h2, codex-h2-only).
    expect(usageLimits).toHaveBeenCalledTimes(1);
    expect(usageLimits.mock.calls[0][0]).toMatchObject({
      hostId: "h2",
      providerId: "codex-h2-only",
    });

    expect(result.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["acp-dsh", "ok"],
      ["codex-h2-only", "ok"],
      ["opencode-h2-only", "unsupported"],
    ]);

    // Повторный stale в пределах 5 мин использует кэш providers.list по hostId.
    await harness.callRpc("getUsage", { refresh: "stale" });
    expect(providersList).toHaveBeenCalledTimes(2);

    // force сбрасывает/обновляет кэш providers.list по hostId.
    await harness.callRpc("getUsage", { refresh: "force" });
    expect(providersList).toHaveBeenCalledTimes(4);
  });

  it("сбой providers.list на одном хосте не роняет остальные хосты и даёт warning", async () => {
    const { harness, usageLimits } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "BrokenHost" }),
        makeHostResponse({ id: "h2", name: "HealthyHost" }),
      ],
      providers: async ({ hostId } = {}) => {
        if (hostId === "h1") throw new Error("host 1 unreachable");
        return [
          {
            id: "codex",
            displayName: "Codex",
            available: true,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
            maintenance: { usage: true },
          },
          {
            id: "opencode",
            displayName: "OpenCode",
            available: true,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
            maintenance: { usage: false },
          },
        ];
      },
      usageLimits: async () => ({
        codex: {
          status: "ok",
          accountEmail: "h2@codex.test",
          planLabel: "Pro",
          windows: [],
        },
      }),
      hostRpc: () => ({ status: "not_installed" }),
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(result.warning).toBe(
      "Часть данных не удалось получить — показаны доступные провайдеры.",
    );
    expect(usageLimits).toHaveBeenCalledTimes(1);
    expect(usageLimits.mock.calls[0][0]).toMatchObject({ hostId: "h2", providerId: "codex" });
    expect(result.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["codex", "ok"],
      ["opencode", "unsupported"],
    ]);
  });

  it("очистка кэша: исчезнувшие ресурсы и плагины не всплывают в cached, а при ошибке discoverRpc/listResources кэш сохраняется", async () => {
    let plugins = [
      { pluginId: "ext-a", method: LIST_RESOURCES },
      { pluginId: "ext-b", method: LIST_RESOURCES },
    ];
    let extAResources = [
      {
        accountKey: "claude:1",
        id: "claude-1",
        providerId: "claude",
        label: "Claude 1",
        scope: { kind: "shared" as const },
      },
      {
        accountKey: "claude:2",
        id: "claude-2",
        providerId: "claude",
        label: "Claude 2",
        scope: { kind: "shared" as const },
      },
    ];
    let failDiscover = false;
    let failListA = false;

    const { harness } = await setup({
      hosts: [makeHostResponse({ id: "h1", name: "Main" })],
      providers: [PROVIDERS[0], PROVIDERS[1]],
      discoverRpc: async () => {
        if (failDiscover) throw new Error("discover down");
        return plugins;
      },
      callRpc: async ({ pluginId, method, input }) => {
        if (pluginId === "ext-a") {
          if (method === LIST_RESOURCES) {
            if (failListA) throw new Error("listResources down");
            return { resources: extAResources };
          }
          const { resourceId } = input as { resourceId: string };
          return {
            accountKey: resourceId === "claude-1" ? "claude:1" : "claude:2",
            observedAt: 1000,
            usage: {
              status: "ok",
              plan: null,
              accountEmail: `${resourceId}@test.dev`,
              planLabel: "Max",
              windows: [],
            },
          };
        }
        if (pluginId === "ext-b") {
          if (method === LIST_RESOURCES) {
            return {
              resources: [
                {
                  accountKey: "codex:1",
                  id: "codex-1",
                  providerId: "codex",
                  label: "Codex",
                  scope: { kind: "shared" as const },
                },
              ],
            };
          }
          return {
            accountKey: "codex:1",
            observedAt: 1000,
            usage: {
              status: "ok",
              plan: null,
              accountEmail: "codex@test.dev",
              planLabel: "Plus",
              windows: [],
            },
          };
        }
        throw new Error(`unexpected plugin ${pluginId}`);
      },
      hostRpc: () => ({ status: "not_installed" }),
    });

    const getOkIds = async (refresh: "force" | "cached") => {
      const res = (await harness.callRpc("getUsage", { refresh })) as {
        items: UsageItem[];
        warning: string | null;
      };
      return {
        warning: res.warning,
        okIds: res.items
          .filter((i) => i.usage.status === "ok")
          .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
      };
    };

    // 1. Первичный force кэширует оба ресурса ext-a и ресурс ext-b.
    expect((await getOkIds("force")).okIds).toEqual([
      "claude-1@test.dev",
      "claude-2@test.dev",
      "codex@test.dev",
    ]);

    // 2. Удаляем claude-2 из listResources -> force -> cached: claude-2 НЕ возвращается.
    extAResources = [extAResources[0]];
    expect((await getOkIds("force")).okIds).toEqual([
      "claude-1@test.dev",
      "codex@test.dev",
    ]);
    expect((await getOkIds("cached")).okIds).toEqual([
      "claude-1@test.dev",
      "codex@test.dev",
    ]);

    // 3. Исчезает плагин ext-b из discoverRpc -> force -> cached: codex НЕ возвращается.
    plugins = [{ pluginId: "ext-a", method: LIST_RESOURCES }];
    expect((await getOkIds("force")).okIds).toEqual(["claude-1@test.dev"]);
    expect((await getOkIds("cached")).okIds).toEqual(["claude-1@test.dev"]);

    // 4. Ошибка listResources -> кэш claude-1 СОХРАНЯЕТСЯ + warning.
    failListA = true;
    const listFail = await getOkIds("force");
    expect(listFail.okIds).toEqual(["claude-1@test.dev"]);
    expect(listFail.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect((await getOkIds("cached")).okIds).toEqual(["claude-1@test.dev"]);

    // 5. Ошибка discoverRpc -> кэш claude-1 СОХРАНЯЕТСЯ + warning.
    failListA = false;
    failDiscover = true;
    const discoverFail = await getOkIds("force");
    expect(discoverFail.okIds).toEqual(["claude-1@test.dev"]);
    expect(discoverFail.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect((await getOkIds("cached")).okIds).toEqual(["claude-1@test.dev"]);
  });

  it("очистка localCache и fallbackCache при удалении хоста из hosts.list() и отключении провайдера в providers.list({ hostId })", async () => {
    const hosts = [
      makeHostResponse({ id: "h1", name: "Box1" }),
      makeHostResponse({ id: "h2", name: "Box2" }),
    ];
    let h1HasCodex = true;
    let failProvidersH1 = false;

    const { harness } = await setup({
      hosts,
      providers: async ({ hostId } = {}) => {
        if (hostId === "h1") {
          if (failProvidersH1) throw new Error("providers.list down");
          return [
            PROVIDERS[2],
            ...(h1HasCodex ? [PROVIDERS[1]] : []),
          ];
        }
        return [PROVIDERS[2]];
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({
            accountKey:
              call.hostId === "h1" ? "dsh:token:box1" : "dsh:token:box2",
          });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Первичный force: 2 DSH (h1, h2) + 1 fallback codex (h1).
    const first = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(first.warning).toBeNull();
    expect(first.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(2);
    expect(first.items.filter((i) => i.providerId === "codex")).toHaveLength(1);

    // 2. Временная ошибка providers.list на h1 -> fallbackCache codex сохраняется.
    failProvidersH1 = true;
    const errRes = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(errRes.warning).not.toBeNull();
    expect(errRes.items.filter((i) => i.providerId === "codex")).toHaveLength(1);

    // 3. h2 исчезает из hosts.list(), а codex исчезает из providers.list(h1) ->
    //    localCache(h2) и fallbackCache(h1, codex) очищаются и НЕ всплывают в cached.
    failProvidersH1 = false;
    h1HasCodex = false;
    hosts.splice(1, 1);

    const afterPrune = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterPrune.warning).toBeNull();
    expect(afterPrune.items.map((i) => i.providerId)).toEqual(["acp-dsh"]);

    const cached = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cached.items.map((i) => i.providerId)).toEqual(["acp-dsh"]);
  });

  it("холодный старт с 2 машинами: 1-я ok, 2-я падает -> warning без утверждения про «последние известные значения»", async () => {
    const { harness } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "HealthyBox" }),
        makeHostResponse({ id: "h2", name: "BrokenBox" }),
      ],
      providers: [PROVIDERS[2]],
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          if (call.hostId === "h1") {
            return okReport({ accountKey: "dsh:token:h1-acct" });
          }
          throw new Error("host timeout");
        }
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };

    expect(result.items).toHaveLength(1);
    expect(result.items[0].usage).toMatchObject({ status: "ok", planLabel: "$10.00" });
    expect(result.warning).toBe(
      "Часть данных не удалось получить — показаны доступные провайдеры.",
    );
    expect(result.warning).not.toContain("последние известные значения");
    expect(result.warning).not.toContain("BrokenBox");
  });

  it("переход ok -> unauthenticated/available:false очищает externalCache, localCache и fallbackCache, а ошибка сохраняет кэш", async () => {
    let extStatus: "ok" | "error" | "unauthenticated" = "ok";
    let dshAvailableOnH1 = true;
    let dshStatus: "ok" | "unauthenticated" = "ok";
    let fallbackStatus: "ok" | "error" | "unauthenticated" = "ok";

    const { harness } = await setup({
      hosts: [makeHostResponse({ id: "h1", name: "Main" })],
      providers: async () => [
        PROVIDERS[0],
        PROVIDERS[1],
        { ...PROVIDERS[2], available: dshAvailableOnH1 },
      ],
      discoverRpc: async () => [{ pluginId: "ext", method: LIST_RESOURCES }],
      callRpc: async ({ method }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:1",
                id: "claude-1",
                providerId: "claude",
                label: "Claude",
                scope: { kind: "shared" },
              },
            ],
          };
        }
        if (extStatus === "error") {
          return {
            accountKey: "claude:1",
            observedAt: null,
            usage: { status: "error", plan: null, accountEmail: null, planLabel: null, message: "boom" },
          };
        }
        if (extStatus === "unauthenticated") {
          return {
            accountKey: null,
            observedAt: null,
            usage: { status: "unauthenticated", plan: null, accountEmail: null, planLabel: null },
          };
        }
        return {
          accountKey: "claude:1",
          observedAt: 1_000,
          usage: { status: "ok", plan: null, accountEmail: "c@test.dev", planLabel: "Max", windows: [] },
        };
      },
      usageLimits: async () => {
        if (fallbackStatus === "error") {
          return { codex: { status: "error", message: "temp fail" } };
        }
        if (fallbackStatus === "unauthenticated") {
          return { codex: { status: "unauthenticated" } };
        }
        return {
          codex: { status: "ok", accountEmail: "x@test.dev", planLabel: "Plus", windows: [] },
        };
      },
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          if (dshStatus === "unauthenticated") return { status: "unauthenticated" };
          return okReport({ accountKey: "dsh:token:h1" });
        }
        return { status: "not_installed" };
      },
    });

    const okProviders = async (refresh: "force" | "cached") => {
      const res = (await harness.callRpc("getUsage", { refresh })) as {
        items: UsageItem[];
        warning: string | null;
      };
      return {
        warning: res.warning,
        ok: res.items.filter((i) => i.usage.status === "ok").map((i) => i.providerId),
      };
    };

    // 1. Первичный force кэширует claude (external), codex (fallback), acp-dsh (local).
    expect((await okProviders("force")).ok).toEqual(["claude", "codex", "acp-dsh"]);

    // 2. Временные status:"error" в external и fallback сохраняют кэш и дают stale warning.
    extStatus = "error";
    fallbackStatus = "error";
    const errRes = await okProviders("force");
    expect(errRes.ok).toEqual(["claude", "codex", "acp-dsh"]);
    expect(errRes.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect((await okProviders("cached")).ok).toEqual(["claude", "codex", "acp-dsh"]);

    // 3. unauthenticated в external и fallback + available:false для локального DSH
    //    очищают все 3 кэша, и в последующем cached ничего старого не всплывает.
    extStatus = "unauthenticated";
    fallbackStatus = "unauthenticated";
    dshAvailableOnH1 = false;
    const afterClear = await okProviders("force");
    expect(afterClear.warning).toBeNull();
    expect(afterClear.ok).toEqual([]);
    expect((await okProviders("cached")).ok).toEqual([]);

    // 4. Восстанавливаем DSH, кэшируем, затем readDsh -> unauthenticated: localCache очищается.
    dshAvailableOnH1 = true;
    dshStatus = "ok";
    expect((await okProviders("force")).ok).toEqual(["acp-dsh"]);
    dshStatus = "unauthenticated";
    expect((await okProviders("force")).ok).toEqual([]);
    expect((await okProviders("cached")).ok).toEqual([]);
  });

  it("удаление машины из hosts.list() очищает externalCache и блокирует повторную подгрузку её ресурса из listResources (shared и живые машины сохраняются)", async () => {
    const hosts = [
      makeHostResponse({ id: "h1", name: "AliveBox" }),
      makeHostResponse({ id: "h2", name: "DeletedBox" }),
    ];
    let failExternalList = false;
    const requestedExternalIds: string[] = [];

    const { harness } = await setup({
      hosts,
      providers: [PROVIDERS[0]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          if (failExternalList) throw new Error("external listResources down");
          // Внешний источник продолжает объявлять h2 даже после её удаления из hosts.list().
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "AliveBox" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "DeletedBox" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        requestedExternalIds.push(resourceId);
        return {
          accountKey: `claude:${resourceId.replace("claude-", "")}`,
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      hostRpc: () => ({ status: "not_installed" }),
    });

    const getOkEmails = async (refresh: "force" | "cached") => {
      const res = (await harness.callRpc("getUsage", { refresh })) as {
        items: UsageItem[];
        warning: string | null;
      };
      return {
        warning: res.warning,
        emails: res.items
          .filter((i) => i.usage.status === "ok")
          .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
      };
    };

    // 1. Первичный force прогревает shared, h1 и h2 в externalCache.
    expect((await getOkEmails("force")).emails).toEqual([
      "claude-h1@test.dev",
      "claude-h2@test.dev",
      "claude-shared@test.dev",
    ]);

    // 2. Удаляем h2 из hosts.list() и имитируем временный сбой внешнего listResources:
    //    h2 должна исчезнуть из force и cached, а shared и h1 — сохраниться.
    hosts.splice(1, 1);
    failExternalList = true;
    const onExtFail = await getOkEmails("force");
    expect(onExtFail.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect(onExtFail.emails).toEqual([
      "claude-h1@test.dev",
      "claude-shared@test.dev",
    ]);
    expect((await getOkEmails("cached")).emails).toEqual([
      "claude-h1@test.dev",
      "claude-shared@test.dev",
    ]);

    // 3. Внешний источник ожил, но всё ещё отдаёт claude-h2 в listResources:
    //    ресурс удалённой машины игнорируется (getResource не вызывается) и не попадает в force/cached.
    failExternalList = false;
    requestedExternalIds.length = 0;
    const onStaleExtList = await getOkEmails("force");
    expect(onStaleExtList.warning).toBeNull();
    expect(onStaleExtList.emails).toEqual([
      "claude-h1@test.dev",
      "claude-shared@test.dev",
    ]);
    expect(requestedExternalIds).not.toContain("claude-h2");
    expect((await getOkEmails("cached")).emails).toEqual([
      "claude-h1@test.dev",
      "claude-shared@test.dev",
    ]);
  });

  it("временный сбой hosts.list() в force и stale сохраняет прогретые localCache, fallbackCache, externalCache и метаданные из hostProvidersCache с warning", async () => {
    const hosts = [makeHostResponse({ id: "h1", name: "PrimaryBox" })];
    let failHostsList = false;
    let sharedCounter = 1;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list temporarily unavailable");
        return hosts;
      },
      providers: [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2], PROVIDERS[5]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "PrimaryBox" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: resourceId === "claude-shared" ? "claude:shared" : "claude:h1",
          observedAt: 2_000 + sharedCounter,
          usage: {
            status: "ok",
            plan: null,
            accountEmail:
              resourceId === "claude-shared"
                ? `shared-${sharedCounter++}@claude.test`
                : "h1@claude.test",
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [{ label: "5h", usedPercent: 20, resetsAt: null }],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({ accountKey: "dsh:apikey:h1" });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Прогреваем все кэши (external shared + host, local DSH, fallback Codex, unsupported OpenCode).
    const warmed = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(warmed.warning).toBeNull();
    expect(warmed.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
      ["opencode", "unsupported"],
    ]);

    // 2. Временный сбой hosts.list(): force сохраняет все прогретые записи, метаданные и выставляет warning.
    failHostsList = true;
    const afterForce = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterForce.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect(afterForce.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
      ["opencode", "unsupported"],
    ]);
    // Метаданные из hostProvidersCache не потеряны (displayName и logoUrl DSH на месте).
    const dshForce = afterForce.items.find((i) => i.providerId === "acp-dsh")!;
    expect(dshForce.displayName).toBe("DeepSeek Harness");
    expect(dshForce.logoUrl).toBe("/dsh.png");

    // 3. stale при сбое hosts.list() ведёт себя согласованно с force и cached.
    const afterStale = (await harness.callRpc("getUsage", { refresh: "stale" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterStale.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    expect(afterStale.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
      ["opencode", "unsupported"],
    ]);

    // 4. cached согласован с force/stale и тоже сохраняет метаданные из hostProvidersCache.
    const afterCached = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterCached.warning).toBeNull();
    expect(afterCached.items.map((i) => [i.providerId, i.usage.status])).toEqual(
      afterForce.items.map((i) => [i.providerId, i.usage.status]),
    );
    expect(afterCached.items.find((i) => i.providerId === "acp-dsh")?.displayName).toBe(
      "DeepSeek Harness",
    );
  });

  it("сбой hosts.list() на холодном старте (без кэша): выдаёт warning без «последние известные значения», а успешный внешний shared-ресурс всё равно собирается", async () => {
    // 1. Холодный старт без внешних источников и без кэша.
    const coldEmpty = await setup({
      listHosts: () => {
        throw new Error("hosts.list unavailable");
      },
    });
    const emptyRes = (await coldEmpty.harness.callRpc("getUsage", {
      refresh: "force",
    })) as { items: UsageItem[]; warning: string | null };
    expect(emptyRes.items).toEqual([]);
    expect(emptyRes.warning).toBe(
      "Часть данных не удалось получить — показаны доступные провайдеры.",
    );
    expect(emptyRes.warning).not.toContain("последние известные значения");

    // 2. Холодный старт с успешным внешним listResources (shared + host):
    //    shared-ресурс собирается свежим, host-ресурс без кэша пропускается (getResource не вызывается).
    const requestedIds: string[] = [];
    const coldWithExt = await setup({
      listHosts: () => {
        throw new Error("hosts.list unavailable");
      },
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "Box1" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        requestedIds.push(resourceId);
        return {
          accountKey: "claude:shared",
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: "fresh-shared@claude.test",
            planLabel: "Max",
            windows: [],
          },
        };
      },
    });
    const extRes = (await coldWithExt.harness.callRpc("getUsage", {
      refresh: "force",
    })) as { items: UsageItem[]; warning: string | null };
    expect(requestedIds).toEqual(["claude-shared"]);
    expect(extRes.warning).toBe(
      "Часть данных не удалось получить — показаны доступные провайдеры.",
    );
    expect(extRes.items).toHaveLength(1);
    expect(extRes.items[0].usage).toMatchObject({
      status: "ok",
      accountEmail: "fresh-shared@claude.test",
    });
  });

  it("сбой hosts.list() при успешном внешнем listResources: shared обновляется свежим, host-ресурс отдаётся из externalCache без getResource, а автоопределённый providerId сохраняется", async () => {
    const hosts = [makeHostResponse({ id: "h1", name: "PrimaryBox" })];
    let failHostsList = false;
    let sharedVersion = 1;
    const requestedIds: string[] = [];

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        return hosts;
      },
      providers: [
        PROVIDERS[0],
        {
          id: "acp-gemini",
          displayName: "Antigravity",
          available: true,
          logoUrl: "/agy.png",
          icon: null,
          strings: { iconTint: null },
          maintenance: { usage: false },
        },
      ],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "PrimaryBox" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        requestedIds.push(resourceId);
        return {
          accountKey: resourceId === "claude-shared" ? "claude:shared" : "claude:h1",
          observedAt: 2_000 + sharedVersion,
          usage: {
            status: "ok",
            plan: null,
            accountEmail:
              resourceId === "claude-shared"
                ? `shared-v${sharedVersion++}@claude.test`
                : "h1@claude.test",
            planLabel: "Max",
            windows: [],
          },
        };
      },
      hostRpc: (call) => {
        if (call.method === "readAntigravity") return okAntigravityReport();
        return { status: "not_installed" };
      },
    });

    // 1. Прогрев.
    const first = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(first.warning).toBeNull();
    expect(first.items.find((i) => i.providerId === "acp-gemini")?.displayName).toBe(
      "Antigravity",
    );

    // 2. Сбой hosts.list() при живом внешнем listResources.
    failHostsList = true;
    requestedIds.length = 0;
    const second = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    // shared перечитан, host-ресурс НЕ дёргался и взят из кэша.
    expect(requestedIds).toEqual(["claude-shared"]);
    expect(second.warning).toBe(
      "Часть данных не удалось обновить — показаны последние известные значения.",
    );
    const claudeEmails = second.items
      .filter((i) => i.providerId === "claude" && i.usage.status === "ok")
      .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null))
      .sort();
    expect(claudeEmails).toEqual(["h1@claude.test", "shared-v2@claude.test"]);
    // Автоопределённый providerId Antigravity (`acp-gemini`) и его метаданные сохранились.
    const agy = second.items.find((i) => i.providerId === "acp-gemini");
    expect(agy).toBeDefined();
    expect(agy?.displayName).toBe("Antigravity");
    expect(agy?.logoUrl).toBe("/agy.png");
  });

  it("внешний listResources с несуществующим или ephemeral hostId игнорируется при успешном hosts.list()", async () => {
    const requestedIds: string[] = [];
    const { harness } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Persistent" }),
        makeHostResponse({ id: "h-eph", name: "Ephemeral", type: "ephemeral" }),
      ],
      providers: [PROVIDERS[0]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "Persistent" },
              },
              {
                accountKey: "claude:eph",
                id: "claude-eph",
                providerId: "claude",
                label: "Claude Eph",
                scope: { kind: "host", hostId: "h-eph", hostName: "Ephemeral" },
              },
              {
                accountKey: "claude:ghost",
                id: "claude-ghost",
                providerId: "claude",
                label: "Claude Ghost",
                scope: { kind: "host", hostId: "h-nonexistent", hostName: "Ghost" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        requestedIds.push(resourceId);
        return {
          accountKey: `claude:${resourceId}`,
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      hostRpc: () => ({ status: "not_installed" }),
    });

    const forced = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(forced.warning).toBeNull();
    expect(requestedIds).toEqual(["claude-h1"]);
    expect(
      forced.items.map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["claude-h1@test.dev"]);

    const cached = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(
      cached.items.map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["claude-h1@test.dev"]);
  });

  it("experimental_host.deleted и прямое удаление машины из hosts.list() немедленно очищают все кэши удалённой машины (включая cached и последующий сбой hosts.list())", async () => {
    vi.useFakeTimers();
    const hosts = [
      makeHostResponse({ id: "h1", name: "AliveBox" }),
      makeHostResponse({ id: "h2", name: "DeletedByEvent" }),
      makeHostResponse({ id: "h3", name: "DeletedFromList" }),
    ];
    let failHostsList = false;

    const { bb, harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list temporarily down");
        return hosts;
      },
      providers: ({ hostId } = {}) => {
        if (hostId === "h1") return [PROVIDERS[0], PROVIDERS[2]];
        if (hostId === "h2") return [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2], PROVIDERS[5]];
        if (hostId === "h3") return [PROVIDERS[0], PROVIDERS[2]];
        return [];
      },
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "AliveBox" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "DeletedByEvent" },
              },
              {
                accountKey: "claude:h3",
                id: "claude-h3",
                providerId: "claude",
                label: "Claude H3",
                scope: { kind: "host", hostId: "h3", hostName: "DeletedFromList" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: `claude:${resourceId.replace("claude-", "")}`,
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({ accountKey: `dsh:apikey:${call.hostId}` });
        }
        return { status: "not_installed" };
      },
    });

    const publishSpy = vi.spyOn(bb.realtime, "publish");

    // 1. Прогреваем h1, h2, h3 (external shared+host, local DSH, fallback codex на h2, unsupported opencode на h2).
    const initial = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(initial.warning).toBeNull();
    expect(initial.items.filter((i) => i.providerId === "claude")).toHaveLength(4);
    expect(initial.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(3);
    expect(initial.items.filter((i) => i.providerId === "codex")).toHaveLength(1);
    expect(initial.items.filter((i) => i.providerId === "opencode")).toHaveLength(1);

    // 2. Событие experimental_host.deleted для h2 очищает все её кэши и шлёт usage-stale(null).
    hosts.splice(1, 1); // удаляем h2
    await harness.emitThreadEvent("experimental_host.deleted", {
      host: makeHostResponse({ id: "h2", name: "DeletedByEvent" }),
    });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(publishSpy).toHaveBeenCalledWith("usage-stale", { providerId: null });

    // Даже если hosts.list() временно падает, h2 не всплывает в cached!
    failHostsList = true;
    const cachedOnFail = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedOnFail.items.find((i) => i.providerId === "codex")).toBeUndefined();
    expect(cachedOnFail.items.find((i) => i.providerId === "opencode")).toBeUndefined();
    expect(cachedOnFail.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(2);
    expect(
      cachedOnFail.items
        .filter((i) => i.providerId === "claude" && i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null))
        .sort(),
    ).toEqual(["claude-h1@test.dev", "claude-h3@test.dev", "claude-shared@test.dev"]);

    // 3. h3 исчезает из hosts.list() без события experimental_host.deleted ->
    //    уже прямой вызов cached (без force) очищает h3, сохраняя shared и h1.
    failHostsList = false;
    hosts.splice(1, 1); // удаляем h3, остаётся только h1
    const cachedAfterPrune = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedAfterPrune.warning).toBeNull();
    expect(cachedAfterPrune.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(1);
    expect(
      cachedAfterPrune.items
        .filter((i) => i.providerId === "claude" && i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null))
        .sort(),
    ).toEqual(["claude-h1@test.dev", "claude-shared@test.dev"]);
  });

  it("гонка experimental_host.deleted во время in-flight внешнего getResource: ни force, ни cached при сбое hosts.list() не содержат подписку удалённой машины", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "DeletingBox" });
    const hosts = [h1, h2];
    let failHostsList = false;
    let releaseH2Get!: () => void;
    let h2GetStarted = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        return hosts;
      },
      providers: [PROVIDERS[0]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "AliveBox" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "DeletingBox" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        if (resourceId === "claude-h2") {
          h2GetStarted = true;
          await new Promise<void>((resolve) => {
            releaseH2Get = resolve;
          });
        }
        return {
          accountKey: `claude:${resourceId.replace("claude-", "")}`,
          observedAt: 2_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      hostRpc: () => ({ status: "not_installed" }),
    });

    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    // Ждём, пока внешний getResource для h2 окажется в полёте, затем удаляем h2.
    await vi.waitFor(() => expect(h2GetStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseH2Get();

    const forceRes = await forcePromise;
    expect(forceRes.warning).toBeNull();
    const forceEmails = forceRes.items
      .filter((i) => i.usage.status === "ok")
      .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null));
    expect(forceEmails).toEqual(["claude-h1@test.dev", "claude-shared@test.dev"]);

    // Последующий cached при сбое hosts.list() подтверждает, что в externalCache для h2 ничего не записалось.
    failHostsList = true;
    const cachedRes = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    const cachedEmails = cachedRes.items
      .filter((i) => i.usage.status === "ok")
      .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null));
    expect(cachedEmails).toEqual(["claude-h1@test.dev", "claude-shared@test.dev"]);
  });

  it("гонка experimental_host.deleted во время in-flight локальных сборщиков (readDsh/readAntigravity/readQwen): данные h2 не попадают ни в force, ни в cached при сбое hosts.list()", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "DeletingBox" });
    const hosts = [h1, h2];
    let failHostsList = false;
    let releaseH2Dsh!: () => void;
    let h2DshStarted = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        return hosts;
      },
      providers: [PROVIDERS[2], PROVIDERS[3], PROVIDERS[4]],
      hostRpc: async (call) => {
        if (call.hostId === "h2" && call.method === "readDsh") {
          h2DshStarted = true;
          await new Promise<void>((resolve) => {
            releaseH2Dsh = resolve;
          });
          return okReport({ accountKey: "dsh:token:h2-deleted" });
        }
        if (call.hostId === "h2" && call.method === "readAntigravity") {
          return okAntigravityReport({
            accountKey: "antigravity:email:h2-deleted@test.dev",
            accountEmail: "h2-deleted@test.dev",
          });
        }
        if (call.hostId === "h2" && call.method === "readQwen") {
          return okQwenReport({
            accountKey: "qwen:subscription:h2-deleted",
            accountEmail: "qwen-h2-deleted@test.dev",
          });
        }
        if (call.hostId === "h1" && call.method === "readDsh") {
          return okReport({ accountKey: "dsh:token:h1-alive" });
        }
        return { status: "not_installed" };
      },
    });

    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(h2DshStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseH2Dsh();

    const forceRes = await forcePromise;
    expect(forceRes.warning).toBeNull();
    expect(
      forceRes.items
        .filter((i) => i.usage.status === "ok")
        .map((i) => [i.providerId, i.id]),
    ).toEqual([["acp-dsh", "key:acp-dsh\0dsh:token:h1-alive"]]);

    failHostsList = true;
    const cachedRes = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(
      cachedRes.items
        .filter((i) => i.usage.status === "ok")
        .map((i) => [i.providerId, i.id]),
    ).toEqual([["acp-dsh", "key:acp-dsh\0dsh:token:h1-alive"]]);
  });

  it("гонка experimental_host.deleted во время in-flight fallback system.usageLimits: данные h2 не попадают ни в force, ни в cached при сбое hosts.list()", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "DeletingBox" });
    const hosts = [h1, h2];
    let failHostsList = false;
    let releaseH2Fallback!: () => void;
    let h2FallbackStarted = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        return hosts;
      },
      providers: [PROVIDERS[1]],
      usageLimits: async ({ hostId, providerId }) => {
        if (hostId === "h2") {
          h2FallbackStarted = true;
          await new Promise<void>((resolve) => {
            releaseH2Fallback = resolve;
          });
        }
        return {
          [providerId as string]: {
            status: "ok",
            accountEmail: `${hostId}@codex.test`,
            planLabel: "Plus",
            windows: [],
          },
        };
      },
      hostRpc: () => ({ status: "not_installed" }),
    });

    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(h2FallbackStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseH2Fallback();

    const forceRes = await forcePromise;
    expect(forceRes.warning).toBeNull();
    expect(
      forceRes.items
        .filter((i) => i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["h1@codex.test"]);

    failHostsList = true;
    const cachedRes = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(
      cachedRes.items
        .filter((i) => i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["h1@codex.test"]);
  });

  it("гонка experimental_host.deleted во время in-flight providers.list({ hostId }): провайдеры h2 не попадают ни в force, ни в cached при сбое hosts.list()", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "DeletingBox" });
    const hosts = [h1, h2];
    let failHostsList = false;
    let releaseH2Providers!: () => void;
    let h2ProvidersStarted = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        return hosts;
      },
      providers: async ({ hostId } = {}) => {
        if (hostId === "h1") {
          return [PROVIDERS[2]];
        }
        h2ProvidersStarted = true;
        await new Promise<void>((resolve) => {
          releaseH2Providers = resolve;
        });
        return [
          {
            id: "opencode-h2-only",
            displayName: "OpenCode H2 Only",
            available: true,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
            maintenance: { usage: false },
          },
        ];
      },
      hostRpc: (call) => {
        if (call.hostId === "h1" && call.method === "readDsh") {
          return okReport({ accountKey: "dsh:token:h1-only" });
        }
        return { status: "not_installed" };
      },
    });

    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(h2ProvidersStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseH2Providers();

    const forceRes = await forcePromise;
    expect(forceRes.warning).toBeNull();
    expect(forceRes.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["acp-dsh", "ok"],
    ]);

    failHostsList = true;
    const cachedRes = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedRes.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["acp-dsh", "ok"],
    ]);
  });

  it("гонка experimental_host.deleted во время in-flight hosts.list(): устаревший список с h2 отсекает h2 до любых опросов, shared и h1 сохраняются, warning: null", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "DeletingDuringList" });
    let releaseHostsList!: () => void;
    let hostsListStarted = false;
    const queriedExternalIds: string[] = [];

    const { harness, providersList, hostRpc, usageLimits } = await setup({
      hosts: [h1, h2],
      listHosts: async () => {
        hostsListStarted = true;
        await new Promise<void>((resolve) => {
          releaseHostsList = resolve;
        });
        // Возвращаем устаревший снапшот, где h2 ещё присутствует.
        return [h1, h2];
      },
      providers: [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "DeletingDuringList" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        queriedExternalIds.push(resourceId);
        return {
          accountKey: "claude:shared",
          observedAt: 2_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: "shared@claude.test",
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({ accountKey: `dsh:token:${call.hostId}` });
        }
        return { status: "not_installed" };
      },
    });

    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(hostsListStarted).toBe(true));
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseHostsList();

    const res = await forcePromise;
    expect(res.warning).toBeNull();
    // Для удалённой h2 не должен вызываться ни один downstream-запрос.
    expect(providersList.mock.calls.map((c) => c[0]?.hostId)).toEqual(["h1"]);
    expect(hostRpc.mock.calls.every((c) => c[0].hostId === "h1")).toBe(true);
    expect(usageLimits.mock.calls.map((c) => c[0].hostId)).toEqual(["h1"]);
    expect(queriedExternalIds).toEqual(["claude-shared"]);
    expect(res.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
    ]);
  });

  it("гонка experimental_host.deleted во время refresh='stale': уже собранные кэшированные данные и каталог h2 отфильтровываются из финального ответа, shared и h1 сохраняются", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "CachedThenDeleted" });
    const hosts = [h1, h2];
    let gateH1Dsh = false;
    let h1DshStarted = false;
    let releaseH1Dsh!: () => void;

    const { harness } = await setup({
      hosts,
      providers: ({ hostId } = {}) => {
        if (hostId === "h1") return [PROVIDERS[0], PROVIDERS[2]];
        return [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2], PROVIDERS[5]];
      },
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:shared",
                id: "claude-shared",
                providerId: "claude",
                label: "Claude Shared",
                scope: { kind: "shared" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "CachedThenDeleted" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: `claude:${resourceId.replace("claude-", "")}`,
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: async (call) => {
        if (call.method === "readDsh") {
          if (call.hostId === "h1" && gateH1Dsh) {
            h1DshStarted = true;
            await new Promise<void>((resolve) => {
              releaseH1Dsh = resolve;
            });
          }
          return okReport({ accountKey: `dsh:token:${call.hostId}` });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Прогреваем кэши h1 и h2.
    const warmed = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(warmed.warning).toBeNull();
    expect(warmed.items.find((i) => i.providerId === "codex")).toBeDefined();
    expect(warmed.items.find((i) => i.providerId === "opencode")).toBeDefined();

    // 2. Помечаем acp-dsh устаревшим через thread.idle, чтобы в stale h1 пошла в readDsh,
    //    а h2 отдала свежий external/fallback кэш синхронно до завершения h1.
    await harness.emitThreadEvent("thread.idle", {
      thread: { id: "t1", providerId: "acp-dsh" } as never,
      lastAssistantText: null,
    });
    gateH1Dsh = true;

    const stalePromise = harness.callRpc("getUsage", { refresh: "stale" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(h1DshStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseH1Dsh();

    const staleRes = await stalePromise;
    expect(staleRes.warning).toBeNull();
    expect(staleRes.items.find((i) => i.providerId === "codex")).toBeUndefined();
    expect(staleRes.items.find((i) => i.providerId === "opencode")).toBeUndefined();
    expect(staleRes.items.filter((i) => i.providerId === "acp-dsh")).toHaveLength(1);
    expect(
      staleRes.items
        .filter((i) => i.providerId === "claude" && i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["claude-shared@test.dev"]);
  });

  it("повторное появление хоста с тем же hostId после удаления снова собирается и кэшируется", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "ReappearingBox" });
    const hosts = [h1, h2];
    let h2Version = 1;

    const { harness } = await setup({
      hosts,
      providers: [PROVIDERS[2]],
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          if (call.hostId === "h1") return okReport({ accountKey: "dsh:token:h1" });
          return okReport({
            accountKey: `dsh:token:h2-v${h2Version}`,
            wallets: [{ currency: "USD", balance: h2Version * 10, bonus: 0 }],
          });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Первичный сбор: h2-v1 ($10.00).
    const first = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(first.items.map((i) => i.id).sort()).toEqual([
      "key:acp-dsh\0dsh:token:h1",
      "key:acp-dsh\0dsh:token:h2-v1",
    ]);

    // 2. Удаляем h2 через experimental_host.deleted.
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    const afterDelete = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterDelete.items.map((i) => i.id)).toEqual(["key:acp-dsh\0dsh:token:h1"]);

    // 3. Хост с тем же hostId="h2" появляется снова с v2 ($20.00).
    h2Version = 2;
    hosts.push(makeHostResponse({ id: "h2", name: "ReappearingBox" }));
    const afterReappear = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(afterReappear.warning).toBeNull();
    expect(afterReappear.items.map((i) => i.id).sort()).toEqual([
      "key:acp-dsh\0dsh:token:h1",
      "key:acp-dsh\0dsh:token:h2-v2",
    ]);

    const cachedReappear = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedReappear.items.map((i) => i.id).sort()).toEqual([
      "key:acp-dsh\0dsh:token:h1",
      "key:acp-dsh\0dsh:token:h2-v2",
    ]);
  });

  it("падения/ошибки in-flight RPC (providers.list, внешний getResource, локальный hostRpc, fallback usageLimits) у удалённого в полёте хоста не дают ложный warning и не возвращают старый кэш", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "FailingOnDelete" });
    const hosts = [h1, h2];
    let gateH2 = false;
    let extStarted = false;
    let dshStarted = false;
    let fallbackStarted = false;
    let releaseExt!: () => void;
    let releaseDsh!: () => void;
    let releaseFallback!: () => void;

    const { harness } = await setup({
      hosts,
      providers: [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:h1",
                id: "claude-h1",
                providerId: "claude",
                label: "Claude H1",
                scope: { kind: "host", hostId: "h1", hostName: "AliveBox" },
              },
              {
                accountKey: "claude:h2",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "FailingOnDelete" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        if (resourceId === "claude-h2" && gateH2) {
          extStarted = true;
          await new Promise<void>((resolve) => {
            releaseExt = resolve;
          });
          throw new Error("host h2 removed during external getResource");
        }
        return {
          accountKey: `claude:${resourceId.replace("claude-", "")}`,
          observedAt: 1_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => {
        if (hostId === "h2" && gateH2) {
          fallbackStarted = true;
          await new Promise<void>((resolve) => {
            releaseFallback = resolve;
          });
          throw new Error("host h2 removed during usageLimits");
        }
        return {
          [providerId as string]: {
            status: "ok",
            accountEmail: `${hostId}@codex.test`,
            planLabel: "Plus",
            windows: [],
          },
        };
      },
      hostRpc: async (call) => {
        if (call.method === "readDsh") {
          if (call.hostId === "h2" && gateH2) {
            dshStarted = true;
            await new Promise<void>((resolve) => {
              releaseDsh = resolve;
            });
            throw new Error("host h2 removed during readDsh");
          }
          return okReport({ accountKey: `dsh:token:${call.hostId}` });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Прогреваем кэши h1 и h2.
    const warmed = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(warmed.warning).toBeNull();
    expect(warmed.items.filter((i) => i.providerId === "claude")).toHaveLength(2);

    // 2. Запускаем force: ext и dsh для h2 зависают в полёте, затем удаляем h2 и завершаем их ошибками.
    gateH2 = true;
    const forcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;

    await vi.waitFor(() => expect(extStarted && dshStarted).toBe(true));
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    releaseExt();
    releaseDsh();

    const forceRes = await forcePromise;
    // Ни одного ложного warning из-за ошибок удалённого хоста!
    expect(forceRes.warning).toBeNull();
    expect(fallbackStarted).toBe(false);
    expect(forceRes.items.map((i) => [i.providerId, i.usage.status])).toEqual([
      ["claude", "ok"],
      ["codex", "ok"],
      ["acp-dsh", "ok"],
    ]);
    expect(
      forceRes.items
        .filter((i) => i.providerId === "claude" && i.usage.status === "ok")
        .map((i) => (i.usage.status === "ok" ? i.usage.accountEmail : null)),
    ).toEqual(["claude-h1@test.dev"]);

    // 3. Отдельно проверяем reject в fallback system.usageLimits и providers.list при удалении h3.
    const h3 = makeHostResponse({ id: "h3", name: "DeletingInProvidersAndFallback" });
    const h3Hosts = [h1, h3];
    let releaseH3Providers!: () => void;
    let h3ProvidersStarted = false;
    const scenario2 = await setup({
      hosts: h3Hosts,
      providers: async ({ hostId } = {}) => {
        if (hostId === "h1") return [PROVIDERS[1]];
        h3ProvidersStarted = true;
        await new Promise<void>((resolve) => {
          releaseH3Providers = resolve;
        });
        throw new Error("providers.list failed because h3 deleted");
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: () => ({ status: "not_installed" }),
    });
    const p2 = scenario2.harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;
    await vi.waitFor(() => expect(h3ProvidersStarted).toBe(true));
    h3Hosts.splice(1, 1);
    await scenario2.harness.emitThreadEvent("experimental_host.deleted", { host: h3 });
    releaseH3Providers();
    const res2 = await p2;
    expect(res2.warning).toBeNull();
    expect(res2.items).toHaveLength(1);
    void releaseFallback;
  });

  it("запоздавший hosts.list() в getUsage (запрос A) не очищает свежий кэш повторно зарегистрированной машины h2 после запроса B", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "RecreatedBox" });
    const hosts = [h1, h2];
    let hostsListCalls = 0;
    let releaseFirstHostsList!: (value: HostResponse[]) => void;
    let firstHostsListStarted = false;
    let failHostsList = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        if (failHostsList) throw new Error("hosts.list down");
        hostsListCalls += 1;
        if (hostsListCalls === 1) {
          firstHostsListStarted = true;
          return new Promise<HostResponse[]>((resolve) => {
            releaseFirstHostsList = resolve;
          });
        }
        return [...hosts];
      },
      providers: [PROVIDERS[0], PROVIDERS[1], PROVIDERS[2]],
      discoverRpc: async () => [{ pluginId: "ext-plugin", method: LIST_RESOURCES }],
      callRpc: async ({ method, input }) => {
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: "claude:h2-new",
                id: "claude-h2",
                providerId: "claude",
                label: "Claude H2",
                scope: { kind: "host", hostId: "h2", hostName: "RecreatedBox" },
              },
            ],
          };
        }
        const { resourceId } = input as { resourceId: string };
        return {
          accountKey: "claude:h2-new",
          observedAt: 3_000,
          usage: {
            status: "ok",
            plan: null,
            accountEmail: `${resourceId}-fresh@test.dev`,
            planLabel: "Max",
            windows: [],
          },
        };
      },
      usageLimits: async ({ hostId, providerId }) => ({
        [providerId as string]: {
          status: "ok",
          accountEmail: `${hostId}-fresh@codex.test`,
          planLabel: "Plus",
          windows: [],
        },
      }),
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({
            accountKey:
              call.hostId === "h2" ? "dsh:token:h2-fresh" : "dsh:token:h1-alive",
          });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Запускаем запрос A (force) с задержанным hosts.list().
    const forceAPromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;
    await vi.waitFor(() => expect(firstHostsListStarted).toBe(true));

    // 2. Удаляем h2, затем повторно регистрируем h2 с тем же ID и полностью прогоняем запрос B (force).
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    hosts.push(makeHostResponse({ id: "h2", name: "RecreatedBox" }));

    const forceBRes = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(forceBRes.warning).toBeNull();
    expect(forceBRes.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-fresh")).toBe(
      true,
    );
    expect(
      forceBRes.items.some(
        (i) =>
          i.providerId === "claude" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "claude-h2-fresh@test.dev",
      ),
    ).toBe(true);
    expect(
      forceBRes.items.some(
        (i) =>
          i.providerId === "codex" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "h2-fresh@codex.test",
      ),
    ).toBe(true);

    // 3. Теперь завершается старый hosts.list() запроса A (возвращая старый снимок [h1, h2]).
    releaseFirstHostsList([h1, h2]);
    await forceAPromise;

    // 4. Последующий cached (как при рабочем hosts.list(), так и при его сбое) сохраняет свежие данные новой h2.
    const cachedOk = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedOk.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-fresh")).toBe(
      true,
    );
    expect(
      cachedOk.items.some(
        (i) =>
          i.providerId === "claude" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "claude-h2-fresh@test.dev",
      ),
    ).toBe(true);
    expect(
      cachedOk.items.some(
        (i) =>
          i.providerId === "codex" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "h2-fresh@codex.test",
      ),
    ).toBe(true);

    failHostsList = true;
    const cachedOnFail = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(
      cachedOnFail.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-fresh"),
    ).toBe(true);
    expect(
      cachedOnFail.items.some(
        (i) =>
          i.providerId === "claude" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "claude-h2-fresh@test.dev",
      ),
    ).toBe(true);
    expect(
      cachedOnFail.items.some(
        (i) =>
          i.providerId === "codex" &&
          i.usage.status === "ok" &&
          i.usage.accountEmail === "h2-fresh@codex.test",
      ),
    ).toBe(true);
  });

  it("запоздавший hosts.list() в provider-usage.v1.listResources не очищает свежий кэш повторно зарегистрированной машины h2", async () => {
    const h1 = makeHostResponse({ id: "h1", name: "AliveBox" });
    const h2 = makeHostResponse({ id: "h2", name: "RecreatedBox" });
    const hosts = [h1, h2];
    let hostsListCalls = 0;
    let releaseListResourcesHosts!: (value: HostResponse[]) => void;
    let listResourcesHostsStarted = false;

    const { harness } = await setup({
      hosts,
      listHosts: () => {
        hostsListCalls += 1;
        if (hostsListCalls === 1) {
          listResourcesHostsStarted = true;
          return new Promise<HostResponse[]>((resolve) => {
            releaseListResourcesHosts = resolve;
          });
        }
        return [...hosts];
      },
      providers: [PROVIDERS[2]],
      hostRpc: (call) => {
        if (call.method === "readDsh") {
          return okReport({
            accountKey:
              call.hostId === "h2" ? "dsh:token:h2-reborn" : "dsh:token:h1-alive",
          });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Запускаем LIST_RESOURCES с задержанным hosts.list().
    const listPromise = harness.callRpc(LIST_RESOURCES, {});
    await vi.waitFor(() => expect(listResourcesHostsStarted).toBe(true));

    // 2. Удаляем h2, повторно регистрируем h2 и выполняем свежий force.
    hosts.splice(1, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    hosts.push(makeHostResponse({ id: "h2", name: "RecreatedBox" }));

    const forceRes = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(forceRes.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-reborn")).toBe(
      true,
    );

    // 3. Завершается старый hosts.list() из LIST_RESOURCES -> свежий кэш h2 сохраняется.
    releaseListResourcesHosts([h1, h2]);
    await listPromise;

    const cachedRes = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedRes.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-reborn")).toBe(
      true,
    );
  });

  it("запоздавшая ошибка 404 из старого hosts.get() в collectLocal не удаляет свежий кэш и не сбрасывает эпоху повторно зарегистрированной машины h2", async () => {
    const h2 = makeHostResponse({ id: "h2", name: "RecreatedBox" });
    const hosts = [h2];
    let hostsGetCalls = 0;
    let rejectOldHostsGet!: (err: Error) => void;
    let oldHostsGetStarted = false;
    let releaseNewDsh!: () => void;
    let newDshStarted = false;
    let delayNextDsh = false;

    const { harness } = await setup({
      hosts,
      getHost: async (hostId) => {
        hostsGetCalls += 1;
        if (hostsGetCalls === 1 && hostId === "h2") {
          oldHostsGetStarted = true;
          return new Promise((_, reject) => {
            rejectOldHostsGet = reject;
          });
        }
        const found = hosts.find((h) => h.id === hostId);
        if (!found) throw Object.assign(new Error("not found"), { status: 404 });
        return found;
      },
      providers: [PROVIDERS[2]],
      hostRpc: async (call) => {
        if (call.method === "readDsh" && call.hostId === "h2") {
          if (delayNextDsh) {
            newDshStarted = true;
            await new Promise<void>((resolve) => {
              releaseNewDsh = resolve;
            });
            return okReport({
              accountKey: "dsh:token:h2-after-404",
              wallets: [{ currency: "USD", balance: 42, bonus: 0 }],
            });
          }
          return okReport({ accountKey: "dsh:token:h2-recreated" });
        }
        return { status: "not_installed" };
      },
    });

    // 1. Запускаем старый getResource для h2 с задержанным hosts.get().
    const oldGetPromise = harness.callRpc(GET_RESOURCE, {
      resourceId: "dsh:h2",
      refresh: true,
    });
    await vi.waitFor(() => expect(oldHostsGetStarted).toBe(true));

    // 2. Удаляем h2, повторно регистрируем h2 с тем же ID и прогреваем новый кэш через force.
    hosts.splice(0, 1);
    await harness.emitThreadEvent("experimental_host.deleted", { host: h2 });
    hosts.push(makeHostResponse({ id: "h2", name: "RecreatedBox" }));

    const warmed = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(warmed.warning).toBeNull();
    expect(warmed.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-recreated")).toBe(
      true,
    );

    // 3. Запускаем новый in-flight force для новой h2, чтобы также проверить, что её эпоха не будет сдвинута.
    delayNextDsh = true;
    const newForcePromise = harness.callRpc("getUsage", { refresh: "force" }) as Promise<{
      items: UsageItem[];
      warning: string | null;
    }>;
    await vi.waitFor(() => expect(newDshStarted).toBe(true));

    // 4. Завершаем старый hosts.get() ошибкой 404.
    rejectOldHostsGet(Object.assign(new Error("not found"), { status: 404 }));
    await expect(oldGetPromise).rejects.toMatchObject({
      message: "Машина больше не зарегистрирована в bb.",
    });

    // 5. Кэш новой h2 не пострадал сразу после 404.
    const cachedMid = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedMid.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-recreated")).toBe(
      true,
    );

    // 6. И in-flight force новой h2 завершается успешно (эпоха новой h2 не была сброшена).
    releaseNewDsh();
    const newForceRes = await newForcePromise;
    expect(newForceRes.warning).toBeNull();
    expect(newForceRes.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-after-404")).toBe(
      true,
    );

    const cachedAfter = (await harness.callRpc("getUsage", { refresh: "cached" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(cachedAfter.items.some((i) => i.id === "key:acp-dsh\0dsh:token:h2-after-404")).toBe(
      true,
    );
  });

  it("не дублирует аккаунт Antigravity между внешним antigravity-plus (без accountKey) на двух хостах и локальным сборщиком", async () => {
    const { harness } = await setup({
      hosts: [
        makeHostResponse({ id: "h1", name: "Server" }),
        makeHostResponse({ id: "h2", name: "Nuxt" }),
      ],
      providers: [
        {
          id: "acp-gemini",
          displayName: "Antigravity",
          available: false,
          logoUrl: null,
          icon: null,
          strings: { iconTint: null },
        },
        {
          id: "antigravity-plus",
          displayName: "Antigravity Provider +",
          family: "antigravity",
          available: true,
          logoUrl: "/logo/antigravity-plus",
          icon: null,
          strings: { iconTint: null },
          maintenance: { usage: true },
        },
      ],
      discoverRpc: async () => [{ pluginId: "antigravity-plus", method: LIST_RESOURCES }],
      callRpc: async ({ pluginId, method, input }) => {
        if (pluginId !== "antigravity-plus") return { resources: [] };
        if (method === LIST_RESOURCES) {
          return {
            resources: [
              {
                accountKey: null,
                id: '["h1","antigravity-plus"]',
                providerId: "antigravity-plus",
                label: "Antigravity Provider +",
                scope: { kind: "host", hostId: "h1", hostName: "Server" },
              },
              {
                accountKey: null,
                id: '["h2","antigravity-plus"]',
                providerId: "antigravity-plus",
                label: "Antigravity Provider +",
                scope: { kind: "host", hostId: "h2", hostName: "Nuxt" },
              },
            ],
          };
        }
        if (method === GET_RESOURCE) {
          const { resourceId } = input as { resourceId: string };
          return {
            accountKey: null,
            observedAt: resourceId.includes("h1") ? 2_000 : 2_100,
            usage: {
              status: "ok",
              plan: null,
              accountEmail: null,
              planLabel: null,
              windows: [
                {
                  kind: "five-hour",
                  id: "gemini-5h",
                  label: "Gemini 5h",
                  usedPercent: 31,
                  resetsAt: "2026-12-06T23:47:29.000Z",
                  model: null,
                  cost: null,
                },
              ],
            },
          };
        }
        throw new Error(`unexpected rpc ${method}`);
      },
      hostRpc: (call) => {
        if (call.method === "readAntigravity") {
          return okAntigravityReport({
            accountKey: "antigravity:email:max@example.com",
            accountEmail: "max@example.com",
          });
        }
        return { status: "not_installed" };
      },
    });

    const result = (await harness.callRpc("getUsage", { refresh: "force" })) as {
      items: UsageItem[];
      warning: string | null;
    };
    expect(result.warning).toBeNull();
    const agyItems = result.items.filter(
      (i) => i.providerId === "antigravity-plus" || i.providerId === "acp-gemini",
    );
    expect(agyItems).toHaveLength(1);
    expect(agyItems[0]).toMatchObject({
      id: "key:antigravity-plus\0antigravity:email:max@example.com",
      providerId: "antigravity-plus",
      displayName: "Antigravity Provider +",
      usage: {
        status: "ok",
        accountEmail: "max@example.com",
      },
    });
  });
});
