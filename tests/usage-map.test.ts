// dshReportToUsage: отчёт DSH -> provider-usage.v1.
import { describe, expect, it } from "vitest";
import {
  sourceUsageSchema,
  type AntigravityReport,
  type DshReport,
  type QwenReport,
  type SourceUsage,
} from "../contract.js";
import {
  antigravityReportToUsage,
  dshReportToUsage,
  formatCompactTokens,
  formatMoney,
  formatQwenMetrics,
  qwenReportToUsage,
} from "../usage-map.js";
import { okReport } from "./helpers.js";

function mapValid(report: DshReport): SourceUsage {
  const usage = dshReportToUsage(report);
  const parsed = sourceUsageSchema.safeParse(usage);
  if (!parsed.success) {
    throw new Error(`не проходит sourceUsageSchema: ${parsed.error.message}`);
  }
  return usage;
}

function windowsOf(usage: SourceUsage) {
  if (usage.status !== "ok") throw new Error(`status ${usage.status}`);
  return usage.windows;
}

describe("formatMoney", () => {
  it("символы USD/CNY и код для прочих валют", () => {
    expect(formatMoney("USD", 21.3422965)).toBe("$21.34");
    expect(formatMoney("CNY", 9.5)).toBe("¥9.50");
    expect(formatMoney("EUR", 1)).toBe("1.00 EUR");
  });
});

describe("dshReportToUsage", () => {
  it("аккаунт: planLabel по валютам, шкала = расход / (расход + остаток), cost только для USD", () => {
    const usage = mapValid(
      okReport({
        wallets: [
          { currency: "USD", balance: 21.342296582, bonus: 0 },
          { currency: "CNY", balance: 9.53, bonus: 0 },
        ],
        monthSpend: [
          { currency: "USD", amount: 1.65 },
          { currency: "CNY", amount: 5.39 },
        ],
      }),
    );
    expect(usage).toMatchObject({
      status: "ok",
      plan: null,
      accountEmail: null,
      planLabel: "$21.34 · ¥9.53",
    });
    const [usd, cny] = windowsOf(usage);
    expect(usd).toMatchObject({
      kind: "custom",
      id: "month-spend-USD",
      label: "USD",
      resetsAt: "2026-11-30T16:00:00.000Z",
      model: null,
      cost: { usedUsdCents: 165, limitUsdCents: 2299 },
    });
    expect(usd.usedPercent).toBeCloseTo((1.65 / (1.65 + 21.342296582)) * 100, 9);
    expect(cny).toMatchObject({ id: "month-spend-CNY", label: "CNY", cost: null });
    expect(cny.usedPercent).toBeCloseTo((5.39 / (5.39 + 9.53)) * 100, 9);
  });

  it("нулевой баланс без расхода -> 100 % и «Баланс исчерпан»", () => {
    const usage = mapValid(
      okReport({
        wallets: [
          { currency: "USD", balance: 0, bonus: 0 },
          { currency: "CNY", balance: 0, bonus: 0 },
        ],
        monthSpend: [],
      }),
    );
    expect(usage).toMatchObject({ status: "ok", planLabel: "Баланс исчерпан" });
    const windows = windowsOf(usage);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ label: "USD", usedPercent: 100, cost: null });
  });

  it("нулевой баланс с расходом -> 100 % и cost used = limit", () => {
    const usage = mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: 0, bonus: 0 }],
        monthSpend: [{ currency: "USD", amount: 3.2 }],
      }),
    );
    expect(usage).toMatchObject({ planLabel: "Баланс исчерпан" });
    expect(windowsOf(usage)[0]).toMatchObject({
      usedPercent: 100,
      cost: { usedUsdCents: 320, limitUsdCents: 320 },
    });
  });

  it("валюта без остатка и без расхода не показывается", () => {
    const usage = mapValid(
      okReport({
        wallets: [
          { currency: "USD", balance: 5, bonus: 0 },
          { currency: "CNY", balance: 0, bonus: 0 },
        ],
        monthSpend: [{ currency: "USD", amount: 5 }],
      }),
    );
    expect(usage).toMatchObject({ planLabel: "$5.00" });
    expect(windowsOf(usage).map((w) => w.label)).toEqual(["USD"]);
    expect(windowsOf(usage)[0].usedPercent).toBe(50);
  });

  it("валюта с нулевым остатком, но с расходом за месяц показывается на 100 %", () => {
    const usage = mapValid(
      okReport({
        wallets: [
          { currency: "USD", balance: 5, bonus: 0 },
          { currency: "CNY", balance: 0, bonus: 0 },
        ],
        monthSpend: [
          { currency: "USD", amount: 0 },
          { currency: "CNY", amount: 2 },
        ],
      }),
    );
    expect(usage).toMatchObject({ planLabel: "$5.00" });
    const windows = windowsOf(usage);
    expect(windows.map((w) => [w.label, w.usedPercent])).toEqual([
      ["USD", 0],
      ["CNY", 100],
    ]);
  });

  it("отрицательный баланс (долг) не даёт процент выше 100 и не попадает в planLabel", () => {
    const usage = mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: -0.5, bonus: 0 }],
        monthSpend: [{ currency: "USD", amount: 2 }],
      }),
    );
    expect(usage).toMatchObject({ planLabel: "Баланс исчерпан" });
    expect(windowsOf(usage)[0].usedPercent).toBe(100);
  });

  it("крошечный USD-пул: limitUsdCents не меньше 1", () => {
    const usage = mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: 0.001, bonus: 0 }],
        monthSpend: [{ currency: "USD", amount: 0.001 }],
      }),
    );
    expect(windowsOf(usage)[0].cost).toEqual({ usedUsdCents: 0, limitUsdCents: 1 });
  });

  it("аккаунт без данных о расходе (monthSpend = null) -> баланс есть, шкал нет", () => {
    const usage = mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: 7, bonus: 0 }],
        month: null,
        monthSpend: null,
        monthResetsAt: null,
      }),
    );
    expect(usage).toEqual({
      status: "ok",
      plan: null,
      accountEmail: null,
      planLabel: "$7.00",
      windows: [],
    });
  });

  it("откат на ключ после истёкшего входа помечается в бейдже", () => {
    const usage = mapValid(
      okReport({
        auth: "api_key",
        accountIssue: "expired",
        wallets: [{ currency: "USD", balance: 5, bonus: 0 }],
        month: null,
        monthSpend: null,
        monthResetsAt: null,
      }),
    );
    expect(usage).toMatchObject({ planLabel: "$5.00 (ключ API; вход истёк)", windows: [] });
  });

  it("режим api_key: без шкал, пометка «(ключ API)»", () => {
    const usage = mapValid(
      okReport({
        auth: "api_key",
        wallets: [
          { currency: "USD", balance: 21.34, bonus: 0 },
          { currency: "CNY", balance: 9.53, bonus: 1 },
        ],
        month: null,
        monthSpend: null,
        monthResetsAt: null,
      }),
    );
    expect(usage).toEqual({
      status: "ok",
      plan: null,
      accountEmail: null,
      planLabel: "$21.34 · ¥9.53 (ключ API)",
      windows: [],
    });
  });

  it("режим api_key с нулевым балансом", () => {
    const usage = mapValid(
      okReport({
        auth: "api_key",
        wallets: [{ currency: "USD", balance: 0, bonus: 0 }],
        month: null,
        monthSpend: null,
        monthResetsAt: null,
      }),
    );
    expect(usage).toMatchObject({ planLabel: "Баланс исчерпан (ключ API)", windows: [] });
  });

  it("пустой список кошельков не ломает отображение", () => {
    const usage = mapValid(okReport({ wallets: [], monthSpend: [] }));
    expect(usage).toMatchObject({ status: "ok", planLabel: "Баланс исчерпан", windows: [] });
  });

  it.each(["not_installed", "unauthenticated"] as const)(
    "статус %s переносится как есть",
    (status) => {
      expect(mapValid({ status })).toEqual({
        status,
        plan: null,
        accountEmail: null,
        planLabel: null,
      });
    },
  );

  it("статус expired переносится как есть", () => {
    expect(mapValid({ status: "expired", accountKey: "dsh:token:abc" })).toEqual({
      status: "expired",
      plan: null,
      accountEmail: null,
      planLabel: null,
    });
  });

  it("статус error сохраняет сообщение", () => {
    expect(
      mapValid({
        status: "error",
        message: "DeepSeek ответил HTTP 500.",
        accountKey: null,
      }),
    ).toEqual({
      status: "error",
      plan: null,
      accountEmail: null,
      planLabel: null,
      message: "DeepSeek ответил HTTP 500.",
    });
  });

  // Регрессия: расход в валюте без кошелька в get_user_summary не теряется.
  it("расход в валюте без кошелька не теряется", () => {
    const usage = mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: 5, bonus: 0 }],
        monthSpend: [
          { currency: "USD", amount: 1 },
          { currency: "CNY", amount: 3 },
        ],
      }),
    );
    expect(windowsOf(usage).map((w) => w.label)).toContain("CNY");
  });

  // Регрессия: отрицательный расход (возврат) не даёт usedPercent < 0,
  // иначе выход getResource не проходит sourceUsageSchema.
  it("отрицательный расход не ломает схему provider-usage.v1", () => {
    mapValid(
      okReport({
        wallets: [{ currency: "USD", balance: 5, bonus: 0 }],
        monthSpend: [{ currency: "USD", amount: -1 }],
      }),
    );
  });
});

describe("antigravityReportToUsage", () => {
  it("короткие имена групп, порядок 5ч -> 24ч -> 7д и usedPercent = (1 - remaining) * 100", () => {
    const report: AntigravityReport = {
      status: "ok",
      accountKey: "antigravity:email:user@example.com",
      accountEmail: "user@example.com",
      planLabel: "Pro",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remainingFraction: 0.94,
              resetsAt: "2026-12-10T09:17:05Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remainingFraction: 0.78,
              resetsAt: "2026-12-05T21:11:37Z",
            },
            {
              id: "gemini-daily",
              window: "daily",
              remainingFraction: 0.5,
              resetsAt: null,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remainingFraction: 1,
              resetsAt: null,
            },
            {
              id: "3p-5h",
              window: "5h",
              remainingFraction: 0,
              resetsAt: null,
            },
          ],
        },
        {
          name: "Custom Special Models",
          buckets: [
            {
              id: "custom-1",
              window: "monthly",
              remainingFraction: 0.25,
              resetsAt: null,
            },
          ],
        },
      ],
    };

    const usage = antigravityReportToUsage(report);
    expect(sourceUsageSchema.safeParse(usage).success).toBe(true);
    if (usage.status !== "ok") throw new Error(`unexpected ${usage.status}`);
    expect(usage.accountEmail).toBe("user@example.com");
    expect(usage.planLabel).toBe("Pro");
    expect(usage.windows.map((w) => [w.label, w.kind, Math.round(w.usedPercent)])).toEqual([
      ["Gemini · 5ч", "five-hour", 22],
      ["Gemini · 24ч", "daily", 50],
      ["Gemini · 7д", "weekly", 6],
      ["Claude/GPT · 5ч", "five-hour", 100],
      ["Claude/GPT · 7д", "weekly", 0],
      ["Custom Special · monthly", "custom", 75],
    ]);
  });

  it("неуспешные статусы переносятся корректно", () => {
    expect(antigravityReportToUsage({ status: "not_installed" }).status).toBe("not_installed");
    expect(antigravityReportToUsage({ status: "unauthenticated" }).status).toBe("unauthenticated");
    expect(antigravityReportToUsage({ status: "expired" }).status).toBe("expired");
    expect(
      antigravityReportToUsage({
        status: "error",
        message: "CLI failed",
        accountKey: null,
      }),
    ).toMatchObject({ status: "error", message: "CLI failed" });
  });
});

describe("qwenReportToUsage & formatQwenMetrics", () => {
  it("qwenReportToUsage отдаёт windows: [] и сохраняет email и memberType", () => {
    const report: QwenReport = {
      status: "ok",
      accountKey: "qwen:subscription:sub-1",
      accountEmail: "qwen@example.com",
      memberType: "Plus",
      tokenExpired: false,
      stats: {
        last5h: { requests: 1, totalTokens: 1000, inputTokens: 800, outputTokens: 200 },
        last7d: { requests: 10, totalTokens: 50_000, inputTokens: 40_000, outputTokens: 10_000 },
        truncated: false,
      },
    };
    const usage = qwenReportToUsage(report);
    expect(sourceUsageSchema.safeParse(usage).success).toBe(true);
    expect(usage).toEqual({
      status: "ok",
      plan: null,
      accountEmail: "qwen@example.com",
      planLabel: "Plus",
      windows: [],
    });
  });

  it("formatCompactTokens форматирует K/M/B", () => {
    expect(formatCompactTokens(500)).toBe("500");
    expect(formatCompactTokens(1_500)).toBe("1.5K");
    expect(formatCompactTokens(480_000)).toBe("480K");
    expect(formatCompactTokens(6_400_000)).toBe("6.4M");
    expect(formatCompactTokens(2_000_000_000)).toBe("2B");
  });

  it("formatQwenMetrics: при last5h > 0 показывает 5ч и 7д, при 0 — только 7д", () => {
    const both = formatQwenMetrics({
      last5h: { requests: 12, totalTokens: 480_000, inputTokens: 400_000, outputTokens: 80_000 },
      last7d: { requests: 184, totalTokens: 6_400_000, inputTokens: 5_000_000, outputTokens: 1_400_000 },
      truncated: false,
    });
    expect(both.map((m) => [m.label, m.value])).toEqual([
      ["5ч", "12 запр. · 480K ток."],
      ["7д", "184 запр. · 6.4M ток."],
    ]);

    const only7d = formatQwenMetrics({
      last5h: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      last7d: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      truncated: false,
    });
    expect(only7d.map((m) => [m.label, m.value])).toEqual([["7д", "нет запросов"]]);

    const truncated = formatQwenMetrics({
      last5h: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      last7d: { requests: 50, totalTokens: 1_200_000, inputTokens: 900_000, outputTokens: 300_000 },
      truncated: true,
    });
    expect(truncated[0].value).toBe("≥50 запр. · 1.2M ток.");
    expect(truncated[0].detail).toContain("частичные данные");
  });
});
