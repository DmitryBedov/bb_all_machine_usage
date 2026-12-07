// Контракты плагина: host RPC (сбор на машине), источник provider-usage.v1
// (данные для штатной панели Usage) и RPC карточки единого списка подписок.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const accountKeySchema = z.string().min(1).nullable().default(null);

// ---------------------------------------------------------------------------
// Host RPC: DeepSeek Harness (DSH), Antigravity CLI и Qwen Code.

const amountSchema = z.object({
  currency: z.string().min(1),
  amount: z.number().finite(),
});

const walletSchema = z.object({
  currency: z.string().min(1),
  /** Весь доступный баланс: пополнения плюс бонусы. */
  balance: z.number().finite(),
  /** Бонусная часть баланса; null, если источник её не сообщает. */
  bonus: z.number().finite().nullable(),
});

export const dshReportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_installed") }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({
    status: z.literal("expired"),
    accountKey: accountKeySchema,
  }),
  z.object({
    status: z.literal("error"),
    message: z.string().min(1),
    accountKey: accountKeySchema,
  }),
  z.object({
    status: z.literal("ok"),
    accountKey: accountKeySchema,
    /** account — вход через аккаунт DeepSeek; api_key — только ключ API. */
    auth: z.enum(["account", "api_key"]),
    /** Почему пришлось взять ключ API: вход в аккаунт истёк или запрос не прошёл. */
    accountIssue: z.enum(["expired", "failed"]).nullable(),
    wallets: z.array(walletSchema),
    /** Месяц расхода по календарю платформы (UTC+8), YYYY-MM; null без данных. */
    month: z
      .string()
      .regex(/^\d{4}-\d{2}$/u)
      .nullable(),
    /** Расход за месяц по валютам; null, если его не удалось получить. */
    monthSpend: z.array(amountSchema).nullable(),
    /** Начало следующего месяца платформы, ISO; null без данных о расходе. */
    monthResetsAt: z.string().nullable(),
  }),
]);
export type DshReport = z.infer<typeof dshReportSchema>;

const antigravityBucketSchema = z.object({
  id: z.string().min(1),
  window: z.string().min(1),
  remainingFraction: z.number().finite().min(0).max(1),
  resetsAt: z.string().nullable(),
});

const antigravityGroupSchema = z.object({
  name: z.string().min(1),
  buckets: z.array(antigravityBucketSchema),
});

export const antigravityReportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_installed") }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("error"),
    message: z.string().min(1),
    accountKey: accountKeySchema,
  }),
  z.object({
    status: z.literal("ok"),
    accountKey: accountKeySchema,
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
    groups: z.array(antigravityGroupSchema),
  }),
]);
export type AntigravityReport = z.infer<typeof antigravityReportSchema>;

export const qwenStatsWindowSchema = z.object({
  requests: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type QwenStatsWindow = z.infer<typeof qwenStatsWindowSchema>;

export const qwenLocalStatsSchema = z.object({
  last5h: qwenStatsWindowSchema,
  last7d: qwenStatsWindowSchema,
  truncated: z.boolean(),
});
export type QwenLocalStats = z.infer<typeof qwenLocalStatsSchema>;

export const qwenReportSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_installed") }),
  z.object({ status: z.literal("unauthenticated") }),
  z.object({
    status: z.literal("expired"),
    accountKey: accountKeySchema,
  }),
  z.object({
    status: z.literal("error"),
    message: z.string().min(1),
    accountKey: accountKeySchema,
  }),
  z.object({
    status: z.literal("ok"),
    accountKey: accountKeySchema,
    accountEmail: z.string().nullable(),
    memberType: z.string().nullable(),
    tokenExpired: z.boolean(),
    stats: qwenLocalStatsSchema,
  }),
]);
export type QwenReport = z.infer<typeof qwenReportSchema>;

export const hostContract = defineRpcContract({
  readDsh: {
    input: z.object({}).strict(),
    output: dshReportSchema,
    // Без retryable: чтение сетевое, повтор через 15 с удвоил бы запросы.
  },
  readAntigravity: {
    input: z.object({}).strict(),
    output: antigravityReportSchema,
  },
  readQwen: {
    input: z
      .object({
        forceProfile: z.boolean().default(false),
      })
      .strict(),
    output: qwenReportSchema,
  },
});

// ---------------------------------------------------------------------------
// Источник provider-usage.v1. Схема повторяет контракт штатного плагина
// bb--provider-usage: он находит источники через experimental_discoverRpc.

export const LIST_RESOURCES = "provider-usage.v1.listResources";
export const GET_RESOURCE = "provider-usage.v1.getResource";

const planSchema = z.object({
  id: z.string().min(1),
  multiplier: z.number().int().positive().nullable(),
});
const usageCommon = {
  plan: planSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};
export const usageWindowSchema = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});
export const sourceUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    ...usageCommon,
    windows: z.array(usageWindowSchema),
  }),
  z.object({ status: z.literal("not_installed"), ...usageCommon }),
  z.object({ status: z.literal("unauthenticated"), ...usageCommon }),
  z.object({ status: z.literal("expired"), ...usageCommon }),
  z.object({
    status: z.literal("error"),
    ...usageCommon,
    message: z.string(),
  }),
]);
export type SourceUsage = z.infer<typeof sourceUsageSchema>;

export const listResourcesOutputSchema = z.object({
  label: z.string().min(1).optional(),
  resources: z.array(
    z.object({
      accountKey: accountKeySchema,
      id: z.string().min(1),
      providerId: z.string().min(1),
      label: z.string().min(1),
      scope: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("shared") }),
        z.object({
          kind: z.literal("host"),
          hostId: z.string().min(1),
          hostName: z.string().min(1),
        }),
      ]),
    }),
  ),
});
export type ListResourcesOutput = z.infer<typeof listResourcesOutputSchema>;

export const getResourceOutputSchema = z.object({
  accountKey: accountKeySchema,
  observedAt: z.number().int().nonnegative().nullable(),
  usage: sourceUsageSchema,
});
export type GetResourceOutput = z.infer<typeof getResourceOutputSchema>;

export const sourceContract = defineRpcContract({
  [LIST_RESOURCES]: {
    input: z.object({}),
    output: listResourcesOutputSchema,
    experimental_description:
      "DeepSeek Harness, Antigravity и Qwen Code на каждой постоянной машине. Читает только список машин bb, к провайдерам не обращается.",
  },
  [GET_RESOURCE]: {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: getResourceOutputSchema,
    experimental_description:
      "Лимиты и балансы DeepSeek Harness, Antigravity или Qwen Code на одной машине. refresh=false допускает кэш до минуты.",
  },
});

// ---------------------------------------------------------------------------
// RPC карточки плагина: единый дедуплицированный список подписок и провайдеров.

export const displayWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number(),
      limitUsdCents: z.number(),
    })
    .nullable(),
});
export type DisplayWindow = z.infer<typeof displayWindowSchema>;

export const usageMetricSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  detail: z.string().nullable(),
});
export type UsageMetric = z.infer<typeof usageMetricSchema>;

export const usageItemUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
    windows: z.array(displayWindowSchema),
    metrics: z.array(usageMetricSchema),
  }),
  z.object({
    status: z.literal("unauthenticated"),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
  }),
  z.object({
    status: z.literal("expired"),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
  }),
  z.object({
    status: z.literal("error"),
    message: z.string(),
    accountEmail: z.string().nullable(),
    planLabel: z.string().nullable(),
  }),
  z.object({
    status: z.literal("unsupported"),
  }),
]);
export type UsageItemUsage = z.infer<typeof usageItemUsageSchema>;

export const usageItemSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  displayName: z.string(),
  logoUrl: z.string().nullable(),
  icon: z.object({ glyph: z.string() }).nullable(),
  strings: z.object({
    iconTint: z.object({ light: z.string(), dark: z.string() }).nullable(),
  }),
  signInHint: z.string(),
  expiredHint: z.string(),
  observedAt: z.number().int().nonnegative().nullable(),
  usage: usageItemUsageSchema,
});
export type UsageItem = z.infer<typeof usageItemSchema>;

export const appContract = defineRpcContract({
  getUsage: {
    input: z
      .object({
        /** cached — только кэш; stale — обновить устаревшее; force — обновить всё. */
        refresh: z.enum(["cached", "stale", "force"]),
      })
      .strict(),
    output: z.object({
      items: z.array(usageItemSchema),
      /** Обновление частично не удалось, показаны последние известные данные. */
      warning: z.string().nullable(),
    }),
  },
});
