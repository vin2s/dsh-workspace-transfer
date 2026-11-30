# dsh-workspace-transfer

Плагин DeepSeek Harness для переноса разговора между рабочими пространствами (workspace).

## Возможности

- Drag-and-drop: перетащите строку беседы в сайдбаре на заголовок нужного workspace.
- Команда `/movews <title|id>` — копирует текущую беседу в целевой workspace и архивирует оригинал.
- Команда `/moveclean confirm` — архивирует осиротевшие seeded-сессии, оставшиеся от неудачных попыток переноса.

## Как работает

DSH привязывает сессию к workspace через неизменяемый `SessionHeader.cwd`, поэтому «перетащить» существующую сессию в другой workspace нельзя. Плагин:

1. Читает устойчивый префикс событий исходной сессии через `ctx.sessionQuery`.
2. Строит fork-seed (локальная копия `buildForkSeed` + `openTurnClosers` из `dsh-session`).
3. Создаёт новую сессию через `ctx.agents.create({ seed, meta: { cwd: target.path, isSeeded: true } })` — cwd изначально корректный.
4. Приклеивает копию к целевому workspace через `target.attachSession(childId)`.
5. Архивирует исходную сессию через `ctx.workspaceRegistry.archiveSession(..., { stopActivity: true })`.

Копия получает **новый ID**; исходная сессия архивируется. Это ограничение модели DSH, а не баг плагина.

Плагин не патчит ядро и использует только публичные сервисы Cordis/DSH, поэтому обновления Harness не перезаписывают его.

## Установка

Через Plugin Manager: **Plugins → Add plugin → local directory** → `C:\Users\alex\soundya\dsh-workspace-transfer`.

Или `plugin_manager install_bundle` с этим каталогом.

После установки обновите страницу GUI, чтобы подхватить client-часть.

## Зависимости

Host: `commands`, `workspaceRegistry`, `agents`, `sessions`, `sessionQuery`, `agentDefaultModel`.
Client: `slots`, `workspaces`, `remote`, `remote.commands`.

## Версии

- 1.0.0 — рабочая версия: drag-and-drop + `/movews` + `/moveclean`; проверено переносом `session-49db3458…` → `session-e0e08e04…` (cwd `C:\Users\alex\harness`).

## Ограничения

- Нужна открытая (live) исходная сессия.
- Перенос — это копия с новым ID, а не перемещение того же ID.
- `/moveclean confirm` архивирует все ungrouped seeded-сессии;使用前 проверьте список.
- Client-часть рассчитана на Web GUI (platform: web); Desktop загружает тот же GUI.
