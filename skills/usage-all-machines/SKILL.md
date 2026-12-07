---
name: usage-all-machines
description: Read deduplicated provider usage and subscription balances (including DeepSeek Harness, Antigravity, and Qwen Code) from the usage-all-machines plugin.
---

# Usage: подписки и провайдеры

Плагин `usage-all-machines` собирает лимиты и балансы по всем подключённым
провайдерам и машинам bb (включая DeepSeek Harness, Antigravity CLI и Qwen Code)
в единый дедуплицированный список подписок.

Прочитать сводку (JSON, единый список `items` без имён машин):

```sh
echo '{"refresh":"stale"}' > "$BB_THREAD_STORAGE/usage.json"
bb plugin rpc call usage-all-machines getUsage --input-file "$BB_THREAD_STORAGE/usage.json"
```

`refresh`: `cached` — только кэш, `stale` — обновить устаревшее, `force` —
принудительно обновить всё. Если `warning` не `null`, часть источников не
ответила вовремя (при наличии кэша показаны последние известные значения,
иначе — доступные провайдеры).

Ограничение DeepSeek Harness (DSH): из-за WAF платформы DeepSeek
(`/auth-api/v0/users/current` закрыт HTTP 403) серверный ID пользователя
недоступен, поэтому при входе через аккаунт DSH дедуплицируется между
машинами, если они используют общий токен сессии (или при входе по общему
API-ключу); два независимых логина одного аккаунта серверный ID не отдают.

Статусы `item.usage.status`:
- `ok` — актуальные данные (`windows` для шкал квот/расхода, `metrics` для локальных счётчиков Qwen за 5ч/7д);
- `unauthenticated` / `expired` / `error` — проблемы входа или опроса;
- `unsupported` — провайдер подключён (`available: true`), но не отдаёт лимиты.

Настройки переопределения ID провайдеров (по умолчанию подхватываются автоматически):
- `dshProviderId` (по умолчанию `acp-dsh`)
- `antigravityProviderId` (по умолчанию `acp-antigravity`)
- `qwenProviderId` (по умолчанию `acp-qwen-code`)
