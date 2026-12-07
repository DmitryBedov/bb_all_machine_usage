// Преобразование host-отчётов (DSH, Antigravity, Qwen) в формат provider-usage.v1
// и компактные метрики карточки Usage.
import type {
  AntigravityReport,
  DshReport,
  QwenLocalStats,
  QwenReport,
  QwenStatsWindow,
  SourceUsage,
  UsageMetric,
} from "./contract.js";

const SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥" };

export function formatMoney(currency: string, amount: number): string {
  const symbol = SYMBOLS[currency];
  const value = amount.toFixed(2);
  return symbol === undefined ? `${value} ${currency}` : `${symbol}${value}`;
}

const empty = { plan: null, accountEmail: null, planLabel: null } as const;

export function dshReportToUsage(report: DshReport): SourceUsage {
  switch (report.status) {
    case "not_installed":
    case "unauthenticated":
    case "expired":
      return { status: report.status, ...empty };
    case "error":
      return { status: "error", ...empty, message: report.message };
    case "ok":
      break;
  }
  // Расход в валюте без кошелька тоже показываем (остаток 0), иначе он теряется.
  const wallets = [
    ...report.wallets,
    ...(report.monthSpend ?? [])
      .filter(
        (spend) =>
          spend.amount > 0 &&
          !report.wallets.some((wallet) => wallet.currency === spend.currency),
      )
      .map((spend) => ({ currency: spend.currency, balance: 0, bonus: null })),
  ];
  // Валюты с остатком или расходом; если пусто всё, оставляем первую (USD),
  // чтобы исчерпанный баланс был виден красной шкалой.
  const active = wallets.filter(
    (wallet) =>
      wallet.balance !== 0 ||
      report.monthSpend?.some(
        (spend) => spend.currency === wallet.currency && spend.amount > 0,
      ),
  );
  const visible = active.length > 0 ? active : wallets.slice(0, 1);
  const funded = visible.filter((wallet) => wallet.balance > 0);
  const planLabel =
    funded.length === 0
      ? "Баланс исчерпан"
      : funded.map((w) => formatMoney(w.currency, w.balance)).join(" · ");
  const windows =
    report.monthSpend === null
      ? []
      : visible.map((wallet) => {
          // Возвраты могут дать отрицательный расход: считаем его нулём.
          const spent = Math.max(
            0,
            report.monthSpend?.find((row) => row.currency === wallet.currency)
              ?.amount ?? 0,
          );
          const remaining = Math.max(0, wallet.balance);
          const pool = spent + remaining;
          const usedPercent = pool > 0 ? (spent / pool) * 100 : 100;
          return {
            kind: "custom" as const,
            id: `month-spend-${wallet.currency}`,
            label: wallet.currency,
            usedPercent,
            resetsAt: report.monthResetsAt,
            model: null,
            cost:
              wallet.currency === "USD" && pool > 0
                ? {
                    usedUsdCents: Math.round(spent * 100),
                    limitUsdCents: Math.max(1, Math.round(pool * 100)),
                  }
                : null,
          };
        });
  return {
    status: "ok",
    plan: null,
    accountEmail: null,
    planLabel:
      report.auth === "account"
        ? planLabel
        : report.accountIssue === "expired"
          ? `${planLabel} (ключ API; вход истёк)`
          : `${planLabel} (ключ API)`,
    windows,
  };
}

function shortAntigravityGroup(name: string): string {
  if (/gemini/iu.test(name)) return "Gemini";
  if (/claude|gpt/iu.test(name)) return "Claude/GPT";
  const stripped = name.replace(/\s+models$/iu, "").trim();
  return stripped.length > 0 ? stripped : name;
}

function mapAntigravityWindow(windowName: string): {
  kind: "five-hour" | "daily" | "weekly" | "custom";
  short: string;
  order: number;
} {
  switch (windowName.toLowerCase()) {
    case "5h":
      return { kind: "five-hour", short: "5ч", order: 0 };
    case "daily":
      return { kind: "daily", short: "24ч", order: 1 };
    case "weekly":
      return { kind: "weekly", short: "7д", order: 2 };
    default:
      return { kind: "custom", short: windowName, order: 3 };
  }
}

export function antigravityReportToUsage(
  report: AntigravityReport,
): SourceUsage {
  switch (report.status) {
    case "not_installed":
    case "unauthenticated":
    case "expired":
      return { status: report.status, ...empty };
    case "error":
      return { status: "error", ...empty, message: report.message };
    case "ok":
      break;
  }

  const windows = report.groups.flatMap((group) => {
    const groupShort = shortAntigravityGroup(group.name);
    return group.buckets
      .map((bucket, index) => ({
        bucket,
        index,
        meta: mapAntigravityWindow(bucket.window),
      }))
      .sort((a, b) => a.meta.order - b.meta.order || a.index - b.index)
      .map(({ bucket, meta }) => ({
        kind: meta.kind,
        id: bucket.id,
        label: `${groupShort} · ${meta.short}`,
        usedPercent: Math.max(
          0,
          Math.min(100, (1 - bucket.remainingFraction) * 100),
        ),
        resetsAt: bucket.resetsAt,
        model: null,
        cost: null,
      }));
  });

  return {
    status: "ok",
    plan: null,
    accountEmail: report.accountEmail,
    planLabel: report.planLabel,
    windows,
  };
}

export function qwenReportToUsage(report: QwenReport): SourceUsage {
  switch (report.status) {
    case "not_installed":
    case "unauthenticated":
    case "expired":
      return { status: report.status, ...empty };
    case "error":
      return { status: "error", ...empty, message: report.message };
    case "ok":
      return {
        status: "ok",
        plan: null,
        accountEmail: report.accountEmail,
        planLabel: report.memberType,
        windows: [],
      };
  }
}

export function formatCompactTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n >= 1_000_000_000) {
    const formatted = (n / 1_000_000_000).toFixed(1).replace(/\.0$/u, "");
    return `${formatted}B`;
  }
  if (n >= 1_000_000) {
    const formatted = (n / 1_000_000).toFixed(1).replace(/\.0$/u, "");
    return `${formatted}M`;
  }
  if (n >= 1_000) {
    const formatted = (n / 1_000)
      .toFixed(n >= 10_000 ? 0 : 1)
      .replace(/\.0$/u, "");
    return `${formatted}K`;
  }
  return String(n);
}

function formatQwenWindowMetric(
  id: string,
  label: string,
  win: QwenStatsWindow,
  truncated: boolean,
): UsageMetric {
  if (win.requests === 0) {
    return {
      id,
      label,
      value: truncated ? "≥0 запр." : "нет запросов",
      detail: truncated ? "Локальный журнал прочитан частично." : null,
    };
  }
  const prefix = truncated ? "≥" : "";
  return {
    id,
    label,
    value: `${prefix}${win.requests} запр. · ${formatCompactTokens(win.totalTokens)} ток.`,
    detail: `Вход: ${formatCompactTokens(win.inputTokens)} · Выход: ${formatCompactTokens(win.outputTokens)}${truncated ? " (частичные данные)" : ""}`,
  };
}

export function formatQwenMetrics(stats: QwenLocalStats): UsageMetric[] {
  const metrics: UsageMetric[] = [];
  if (stats.last5h.requests > 0) {
    metrics.push(
      formatQwenWindowMetric("qwen-5h", "5ч", stats.last5h, stats.truncated),
    );
  }
  metrics.push(
    formatQwenWindowMetric("qwen-7d", "7д", stats.last7d, stats.truncated),
  );
  return metrics;
}
