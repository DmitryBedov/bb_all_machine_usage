# Usage: подписки и провайдеры (bb plugin)

Плагин заменяет или дополняет штатную панель Usage в bb, собирая лимиты и балансы
подписок со всех подключённых машин в единый дедуплицированный список:

- **Единый список подписок (без привязки к именам машин).** Карточка «Usage» в
  футере сайдбара (штатная иконка `ChartColumn`) и раздел в настройках. Одна и
  та же подписка, используемая на нескольких машинах bb, объединяется в одну
  строку; сначала показываются рабочие подписки, затем проблемы входа/ошибки,
  затем подключённые провайдеры без поддержки лимитов («лимиты не поддерживаются»).
- **Собственные сборщики (`provider-usage.v1` + прямой сбор):**
  - **DeepSeek Harness (DSH)** — остаток по валютам, доля расхода за текущий
    месяц платформы (UTC+8) и безопасный SHA-256 `accountKey`.
  - **Antigravity CLI (`agy`)** — квоты по группам моделей (`Gemini · 5ч`,
    `Gemini · 7д`, `Claude/GPT · 5ч`, `Claude/GPT · 7д`) и идентификация
    аккаунта по `id_token_email` / хэшу scope.
  - **Qwen Code (Qwen Subscription)** — строго read-only чтение профиля
    подписки (`email`, тариф `Plus`/`Pro`/`Lite` с кэшем в `bb.storage.kv`) и
    локальные счётчики запросов и токенов за 5 ч и 7 д (суммируются по
    уникальным машинам в рамках одной подписки).
- **Прямой 4-уровневый сбор.** Плагин не зависит от штатного агрегатора
  `bb--provider-usage`: он сам опрашивает внешние источники `provider-usage.v1`,
  локальные сборщики, fallback `bb.sdk.system.usageLimits` и добавляет статус
  `unsupported` для остальных подключённых провайдеров. При этом собственные
  ресурсы (`dsh:*`, `antigravity:*`, `qwen:*`) публикуются по контракту
  `provider-usage.v1`, чтобы оставаться доступными для других потребителей.

## Какие данные доступны

| Провайдер | Источник на машине | Что показывает плагин | Ограничения / безопасность |
|---|---|---|---|
| DeepSeek Harness (аккаунт) | `~/.dsh/.credentials.yaml` -> `platform.deepseek.com` | остаток по валютам, шкала расхода за месяц (UTC+8), `accountKey` (SHA-256) | окон 5ч/7д у DeepSeek нет; токен не покидает машину; из-за WAF платформы DeepSeek (`/auth-api/v0/users/current` закрыт HTTP 403) серверный ID пользователя недоступен — при входе через аккаунт DSH дедуплицируется между машинами, если они используют общий токен сессии (либо при входе по общему API-ключу), а два независимых логина одного аккаунта с разными токенами сессии серверный ID не отдают |
| DeepSeek Harness (ключ API) | `~/.dsh/.credentials.yaml` -> `api.deepseek.com` | остаток по валютам с пометкой `(ключ API)` | расход за месяц недоступен; дедуплицируется по SHA-256 ключа API |
| Antigravity CLI (`agy`) | `agy usage --json` + `~/.gemini/antigravity-cli/antigravity-oauth-token` / `~/.config/antigravity/credential-user-scope` | окна квот по группам (`Gemini · 5ч/7д`, `Claude/GPT · 5ч/7д`), email аккаунта | читается только `id_token_email`, сам `token` не читается и не логируется |
| Qwen Code (Qwen Subscription) | `~/.qwen/subscription_credentials.json` + `~/.qwen/usage/token-usage-*.jsonl` + `auth.qwen.ai/api/oauth/userinfo` | email и тариф (`Plus`/`Pro`/`Lite`), метрики `5ч` и `7д` (запросы и токены) | строго read-only (OAuth refresh не вызывается); при истёкшем access_token с наличием refresh_token используются кэш профиля и локальные счётчики |

## Как это устроено

```
карточка (app.tsx) ──rpc getUsage──► server.ts
   ▲                                   ├── Уровень 1: внешние источники provider-usage.v1 (discoverRpc, pluginId !== self)
   └── realtime usage-stale ───────────┤── Уровень 2: локальные сборщики (host RPC: readDsh / readAntigravity / readQwen)
                                       ├── Уровень 3: fallback bb.sdk.system.usageLimits (available && maintenance.usage)
                                       └── Уровень 4: прочие available-провайдеры -> unsupported
```

- `host.ts`, `dsh.ts`, `antigravity.ts`, `qwen.ts` работают на целевой машине
  (host entry демона bb). Секреты и токены читаются локально и никогда не
  передаются на сервер bb и не попадают в логи.
- `aggregate.ts` выполняет автоподхват `providerId`, дедупликацию подписок,
  выбор лучшего наблюдения, дообогащение `accountEmail`/`planLabel`,
  суммирование локальных счётчиков Qwen по уникальным хостам и сортировку.
- `server.ts` публикует источник `provider-usage.v1` (`dsh:<hostId>`,
  `antigravity:<hostId>`, `qwen:<hostId>`), хранит кэш профиля Qwen в
  `bb.storage.kv`, подписывается на `thread.idle`, `thread.failed` и
  `experimental_host.deleted` и отправляет debounced-сигнал `usage-stale`.
- `app.tsx` подписывается на `usage-stale` и отображает единый список без
  выбора машин и без имён машин.

## Установка

```sh
bb plugin install /path/to/bb-plugin-usage-all-machines   # из папки
bb plugin install git:<url-репозитория>                   # из git
```

Требования: bb ≥ 0.49 (Plugin SDK ≥ 0.6.157).

Чтобы карточка заменила штатную в футере сайдбара, скройте штатный элемент:

```sh
bb settings ui set sidebar.hiddenFooterItems '["plugin:bb--provider-usage/usage"]'
```

И при необходимости укажите позицию `plugin:usage-all-machines/usage-all-machines`
в `sidebar.footerOrder`. Перед отключением или удалением плагина сбросьте эти
настройки:

```sh
bb settings ui reset sidebar.hiddenFooterItems
bb settings ui reset sidebar.footerOrder
```

### Настройки

По умолчанию ID провайдеров подхватываются автоматически из каталога bb, но их
можно переопределить явно:

```sh
bb plugin config usage-all-machines set dshProviderId acp-dsh
bb plugin config usage-all-machines set antigravityProviderId acp-antigravity
bb plugin config usage-all-machines set qwenProviderId acp-qwen-code
```

## Разработка

```sh
npm install
npm run typecheck
npm test
npm run build
```

Ручная проверка RPC:

```sh
echo '{}' > /tmp/empty.json
bb plugin rpc call usage-all-machines provider-usage.v1.listResources --input-file /tmp/empty.json
echo '{"refresh":"stale"}' > /tmp/usage.json
bb plugin rpc call usage-all-machines getUsage --input-file /tmp/usage.json
```
