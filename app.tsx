// Карточка Usage: единый дедуплицированный список подписок и провайдеров
// по всем машинам bb (без привязки к именам машин).
import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type {
  appContract,
  DisplayWindow,
  UsageItem,
  UsageMetric,
} from "./contract";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

type Refresh = "cached" | "stale" | "force";
type Snapshot = {
  items: UsageItem[];
  warning: string | null;
};

/** Плановый опрос: реже штатного, потому что опрашиваются все машины. */
const AUTO_REFRESH_MS = 5 * 60_000;
/** Возврат фокуса в окно обновляет данные не чаще раза в минуту. */
const FOCUS_REFRESH_MIN_MS = 60_000;
const RANK: Record<Refresh, number> = { cached: 0, stale: 1, force: 2 };

// Один планировщик и одно состояние на все точки монтирования
// (футер и страница настроек): таймер живёт, пока есть хоть один подписчик.
let store: { data: Snapshot | null; error: string | null; busy: boolean } = {
  data: null,
  error: null,
  busy: false,
};
const listeners = new Set<() => void>();
let caller: ((refresh: Refresh) => Promise<Snapshot>) | null = null;
let running: Refresh | null = null;
let pending: Refresh | null = null;
let lastRefreshStartedAt = 0;
let subscribers = 0;
let stopScheduler: (() => void) | null = null;

function publish(next: Partial<typeof store>) {
  store = { ...store, ...next };
  for (const listener of listeners) listener();
}

/** Ставит запрос в очередь: максимум один выполняется и один ждёт. */
function request(refresh: Refresh) {
  if (running !== null) {
    if (RANK[refresh] <= RANK[running] && refresh !== "force") return;
    if (pending === null || RANK[refresh] > RANK[pending]) pending = refresh;
    return;
  }
  void run(refresh);
}

async function run(refresh: Refresh) {
  if (caller === null) return;
  running = refresh;
  if (refresh !== "cached") lastRefreshStartedAt = Date.now();
  publish({ busy: true });
  try {
    publish({ data: await caller(refresh), error: null });
  } catch (error) {
    publish({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    running = null;
    const next = pending;
    pending = null;
    if (next !== null && subscribers > 0) void run(next);
    else publish({ busy: false });
  }
}

function startScheduler() {
  if (store.data === null || store.data.items.length === 0) {
    request("cached");
    request("stale");
  } else if (Date.now() - lastRefreshStartedAt >= FOCUS_REFRESH_MIN_MS) {
    request("stale");
  }
  const visible = () => document.visibilityState === "visible";
  const tick = () => {
    if (visible()) request("stale");
  };
  const onFocus = () => {
    if (visible() && Date.now() - lastRefreshStartedAt >= FOCUS_REFRESH_MIN_MS) {
      request("stale");
    }
  };
  const timer = window.setInterval(tick, AUTO_REFRESH_MS);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
  stopScheduler = () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onFocus);
  };
}

function subscribe(call: (refresh: Refresh) => Promise<Snapshot>) {
  caller = call;
  subscribers += 1;
  if (subscribers === 1) startScheduler();
  return () => {
    subscribers -= 1;
    if (subscribers === 0) {
      stopScheduler?.();
      stopScheduler = null;
      pending = null;
    }
  };
}

function useUsage() {
  const rpc = useRpc<typeof appContract>();
  const [, rerender] = useState(0);

  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    listeners.add(listener);
    const unsubscribe = subscribe((refresh) =>
      rpc.call("getUsage", { refresh }),
    );
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  }, [rpc]);

  useRealtime("usage-stale", () => {
    request("stale");
  });

  return { ...store, reload: () => request("force") };
}

function tone(percent: number): string {
  if (percent >= 95) return "bg-destructive";
  if (percent >= 80) return "bg-warning";
  return "bg-primary";
}

function textTone(percent: number): string {
  if (percent >= 95) return "text-destructive";
  if (percent >= 80) return "text-warning";
  return "text-sidebar-foreground";
}

function formatReset(iso: string | null): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "сейчас";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ч`;
  return `${Math.round(hours / 24)} д`;
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** Короткий статус для строки провайдера и полный текст для подсказки. */
function itemStatus(
  item: UsageItem,
): { short: string; full: string } | null {
  switch (item.usage.status) {
    case "ok":
      return null;
    case "unsupported":
      return {
        short: "лимиты не поддерживаются",
        full: "Провайдер подключён, но не предоставляет данные о лимитах.",
      };
    case "unauthenticated":
      return {
        short: "вход не выполнен",
        full: item.signInHint || "Вход в аккаунт провайдера не выполнен.",
      };
    case "expired":
      return {
        short: "сессия истекла",
        full: item.expiredHint || "Сессия провайдера истекла. Выполните вход снова.",
      };
    case "error":
      return {
        short: item.usage.message,
        full: item.usage.message,
      };
  }
}

function WindowRow({ window: w }: { window: DisplayWindow }) {
  const reset = formatReset(w.resetsAt);
  const amount =
    w.cost === null
      ? `${Math.round(w.usedPercent)}%`
      : `${money(w.cost.usedUsdCents)} из ${money(w.cost.limitUsdCents)}`;
  return (
    <div
      className="col-span-full grid grid-cols-subgrid items-center text-2xs h-5"
      title={`${w.label}: ${amount}${reset ? ` · сброс через ${reset}` : ""}`}
    >
      <span className="max-w-28 truncate text-subtle-foreground">
        {w.label}
        {/* Сумма и сброс для скринридера: на экране они только в title. */}
        <span className="sr-only">
          {`: ${amount}${reset ? `, сброс через ${reset}` : ""}`}
        </span>
      </span>
      <span
        aria-hidden="true"
        className="h-1 min-w-0 overflow-hidden rounded-full bg-sidebar-border"
      >
        <span
          className={cn("block h-full rounded-full", tone(w.usedPercent))}
          style={{ width: `${Math.max(2, Math.min(100, w.usedPercent))}%` }}
        />
      </span>
      <span
        aria-hidden="true"
        className={cn("text-right tabular-nums", textTone(w.usedPercent))}
      >
        {Math.round(w.usedPercent)}%
      </span>
      <span
        aria-hidden="true"
        className="min-w-9 text-right tabular-nums text-subtle-foreground"
      >
        {reset ?? "—"}
      </span>
    </div>
  );
}

function MetricRow({ metric }: { metric: UsageMetric }) {
  return (
    <div
      className="col-span-full grid grid-cols-subgrid items-center text-2xs h-5"
      title={metric.detail ? `${metric.label}: ${metric.value} · ${metric.detail}` : `${metric.label}: ${metric.value}`}
    >
      <span className="max-w-28 truncate text-subtle-foreground">
        {metric.label}
      </span>
      <span className="col-span-3 truncate text-right tabular-nums text-sidebar-foreground">
        {metric.value}
      </span>
    </div>
  );
}

function ProviderBlock({ item }: { item: UsageItem }) {
  const usage = item.usage;
  const account = usage.status === "unsupported" ? null : usage.accountEmail;
  const plan = usage.status === "unsupported" ? null : usage.planLabel;
  const status = itemStatus(item);

  return (
    <section
      aria-label={`${item.displayName}${account ? ` ${account}` : ""}`}
      className="col-span-full grid grid-cols-subgrid gap-y-0.5"
    >
      <div
        className="col-span-full flex h-5 min-w-0 items-center gap-1.5"
        title={status?.full}
      >
        <ProviderIcon
          providerKind="agent"
          provider={item}
          fallback="Bot"
          className={cn("size-3 shrink-0", status !== null && "opacity-60")}
        />
        <h4
          className={cn(
            "min-w-0 shrink-0 truncate text-2xs font-medium",
            status === null
              ? "text-sidebar-foreground"
              : "text-subtle-foreground",
          )}
        >
          {item.displayName}
        </h4>
        {status !== null ? (
          <span className="min-w-0 flex-1 truncate text-2xs text-subtle-foreground">
            <span aria-hidden="true">{status.short}</span>
            {/* Полный текст для скринридера: на экране он только в title. */}
            <span className="sr-only">{status.full}</span>
          </span>
        ) : account ? (
          <span className="min-w-0 flex-1 truncate text-2xs text-subtle-foreground">
            {account}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {plan ? (
          <span className="shrink-0 rounded-sm bg-sidebar-border/60 px-1 py-0.5 text-2xs leading-none text-subtle-foreground">
            {plan}
          </span>
        ) : null}
      </div>
      {usage.status === "ok"
        ? usage.windows.map((w, idx) => (
            <WindowRow key={`${w.label}-${idx}`} window={w} />
          ))
        : null}
      {usage.status === "ok"
        ? usage.metrics.map((m) => <MetricRow key={m.id} metric={m} />)
        : null}
    </section>
  );
}

function UsageView({
  dismiss,
  wide = false,
}: {
  dismiss?: () => void;
  wide?: boolean;
}) {
  const { data, error, busy, reload } = useUsage();
  const items = data?.items ?? [];
  const isColdLoading = (data === null || items.length === 0) && busy;

  return (
    <div
      className={cn(
        "flex min-h-0 flex-col",
        wide ? "rounded-lg border border-border bg-card" : "max-h-[75vh]",
      )}
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-sidebar-border px-2.5">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-sidebar-foreground">
          Usage
        </span>
        <button
          type="button"
          aria-label="Обновить данные"
          disabled={busy}
          onClick={reload}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground disabled:opacity-50"
        >
          <Icon
            name="RotateCcw"
            className={cn("size-3.5", busy && "animate-spin")}
          />
        </button>
        {dismiss ? (
          <button
            type="button"
            aria-label="Свернуть"
            onClick={dismiss}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
          >
            <Icon name="ChevronDown" className="size-4" />
          </button>
        ) : null}
      </div>
      <div className="min-h-0 overflow-y-auto p-2.5" aria-busy={busy}>
        <div role="status" aria-live="polite">
          {error !== null ? (
            <p className="mb-2 text-2xs text-destructive">{error}</p>
          ) : data?.warning ? (
            <p className="mb-2 text-2xs text-warning">{data.warning}</p>
          ) : null}
        </div>
        {isColdLoading ? (
          <p className="text-2xs text-subtle-foreground">
            {error === null ? "Загрузка…" : null}
          </p>
        ) : items.length === 0 ? (
          <p className="text-2xs text-subtle-foreground">
            {error === null ? "Нет подключённых провайдеров." : null}
          </p>
        ) : (
          <div className="grid grid-cols-[auto_minmax(2rem,1fr)_auto_auto] gap-x-2 gap-y-2.5">
            {items.map((item) => (
              <ProviderBlock key={item.id} item={item} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function FooterCard({ dismiss }: { dismiss(): void }) {
  return <UsageView dismiss={dismiss} />;
}

function SettingsPanel() {
  return <UsageView wide />;
}

function DeepSeekIcon({ className }: { className?: string }) {
  return (
    <svg
      fill="currentColor"
      fillRule="evenodd"
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
    >
      <path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "acp-dsh",
    icon: DeepSeekIcon,
  });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "usage-all-machines",
    // Штатные иконка и подпись: карточка заменяет штатную в футере
    // (штатный элемент скрывается через sidebar.hiddenFooterItems).
    label: "Usage",
    icon: "ChartColumn",
    component: FooterCard,
  });
  app.slots.settingsSection({
    id: "usage-all-machines",
    title: "Использование и подписки",
    description:
      "Единый список лимитов и балансов всех подключённых подписок, включая DeepSeek Harness, Antigravity и Qwen Code.",
    component: SettingsPanel,
  });
});
