<h1 align="center">CyberMP resource toolchain</h1>

<p align="center">Создание, сборка и проверка ресурсов CyberMP с единым контрактом аддонов.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Возможности

- Создавайте проекты и аддоны с отдельными TypeScript-пакетами для каждой среды выполнения.
- Собирайте в одном проекте локальные аддоны, npm-пакеты и архивы релизов.
- Проверяйте содержимое аддона через `cybermp-addon` или собирайте пакет из локальных исходников через `cybermp pack`.

## Архитектура

```text
┌───────────────────┐     ┌───────────────────┐     ┌───────────────────┐
│ Source / prebuilt │────▶│ cybermp build     │────▶│ resources/        │
│ addons            │     │ resolve and order │     │ server.toml       │
└───────────────────┘     └───────────────────┘     └───────────────────┘
```

Сборщик собирает локальные аддоны из исходников, копирует готовые аддоны и собирает файлы `.reds` для этапа компиляции redscript. Затем он обновляет массив `resources` в `server.toml` в нужном порядке загрузки. Подробнее — в [описании архитектуры](./docs/design.md).

## Быстрый старт

Опубликованную CLI можно запустить без глобальной установки (нужен Node.js `>=22.13.0 <23 || >=23.5.0`):

```bash
npx @cybermp-community/resource-builder@latest init night-city
cd night-city
```

В pnpm то же самое делает `pnpm dlx @cybermp-community/resource-builder@latest init night-city`. По умолчанию `init` сразу ставит зависимости проекта; если установку пропустили, выполните `pnpm install` (или команду своего менеджера — npm/yarn/bun). Сборщик уже добавлен в проект как dev-зависимость, поэтому его скрипты работают из каталога проекта:

```bash
pnpm run download   # скачать серверные бинарники CyberMP
pnpm run build      # собрать аддоны и обновить server.toml
pnpm run dev        # запустить сервер
```

Ещё один аддон внутри проекта создаётся так:

```bash
pnpm exec cybermp create addon hud --shared
```

### Работа из исходников

Чтобы разрабатывать сам инструментарий, установите и соберите workspace:

```bash
pnpm install --frozen-lockfile
pnpm run build
```

Собранные CLI лежат в `node packages/resource-builder/dist/cli.js` и `node packages/addon/dist/cli.js`; команды выше работают без изменений.

## Команды

| Команда | Назначение |
|---|---|
| `cybermp init [dir]` | Создать проект из шаблона. Для страницы CEF выберите `--browser=<html\|react\|vue\|svelte>` или отключите её через `--no-browser`. |
| `cybermp create addon <name> [dir]` | Создать аддон с `client` и `server` по умолчанию. Выберите среды через `--realms`, добавьте `shared` через `--shared` или браузерный пакет через `--browser`. |
| `cybermp add <spec> [dir]` | Добавить npm-пакет, релиз `gh:` или `gl:`, архив по URL либо локальный путь. `--asset` выбирает файл релиза, а `--copy` копирует локальный аддон. |
| `cybermp list`, `cybermp install`, `cybermp update`, `cybermp remove` | Показать, восстановить, обновить или удалить аддоны. |
| `cybermp build [dir]`, `cybermp check [dir]` | Собрать ресурсы и обновить `server.toml` либо проверить проект без сборки. Используйте одинаковую настройку `--no-redscripts` в обеих командах. |
| `cybermp download [dir]`, `cybermp run [dir]` | Скачать файлы сервера или запустить скачанный сервер. Скрипты шаблона `dev` и `prod` выполняют `cybermp run` и `cybermp run --prod`. |
| `cybermp pack <name> [dir]` | Собрать и проверить аддон в `<workDir>/pack/<name>`. `--out` меняет каталог, `--name` задаёт имя пакета. Чтобы получить проверенный архив для публикации, передайте `--tarball`. `--dry-run` показывает состав пакета без записи, но запускает сборку страницы, если она есть. |
| `cybermp-addon check [dir] [--pack]` | Проверить аддон; `--pack` дополнительно проверяет файлы, которые включит `npm pack`. |
| `cybermp-addon schema` | Вывести путь к JSON Schema для `resource.toml`. |

`init` и `create addon` устанавливают зависимости, если не передан `--no-install`. `--yes` принимает значения по умолчанию, а `--no-input` отключает вопросы.

## Контракт аддона

- В корне аддона находятся `package.json` с полем `cybermp` и файл `resource.toml`. `cybermp.resource` — это не имя npm-пакета: имя ресурса должно соответствовать `^[a-z0-9][a-z0-9_-]*$` и не может быть `final_redscripts`, `core`, `mp` или `resources`. Имя `hotreload` принадлежит официальному аддону сообщества.
- `cybermp.requires` задаёт порядок загрузки. В нём перечисляются имена ресурсов, а не имена npm-пакетов или ограничения версий.
- Файловые пути в `resource.toml` не должны выходить за пределы аддона; в `cef_url` также допускается HTTP(S)-адрес. Для файлов в манифесте используйте `file`, а не `files`. Не включайте скомпилированные кеши `.redscript` или `.redscripts`.
- Локальный аддон с исходниками содержит отдельный workspace-пакет для каждой включённой среды: `client`, `server`, `shared` или `browser`. У каждого своя конфигурация TypeScript; клиент и сервер могут импортировать `shared` по имени пакета. `check` и `build` отклоняют старую структуру с одним пакетом (`layout.legacy`); на готовые аддоны эта проверка не распространяется.
- `cybermp pack` собирает в одном каталоге результаты сборки и файлы из манифеста, задаёт `cybermp.build: false` и записывает список `files` в `package.json`. Для каталога правила включения файлов менеджера пакетов не проверяются. Для публикации используйте проверенный архив из `--tarball`.

## Документация

| Задача | Справка |
|---|---|
| Настроить проект, управлять аддонами или перенести аддон со старой структурой | [Справочник сборщика](./packages/resource-builder/README.md) |
| Написать и проверить аддон | [Контракт и схемы аддона](./packages/addon/README.md) |
| Разобраться в сборке, файле блокировки и этапе redscript | [Описание архитектуры](./docs/design.md) |

## Разработка

В pnpm workspace входят [`@cybermp-community/addon`](./packages/addon) (`cybermp-addon`) и [`@cybermp-community/resource-builder`](./packages/resource-builder) (`cybermp`). Сборщик зависит от пакета аддонов через `workspace:^`.

Выполняйте `pnpm run build` перед `pnpm run test`: тесты CLI запускают собранные файлы `dist/cli.js`. [CI](./.github/workflows/ci.yml) также проверяет пакеты типов и контрольные суммы закреплённых версий компилятора.

[Скрипт релиза](./scripts/release.mjs) обновляет версии обоих пакетов вместе, запускает сборку и тесты перед публикацией и публикует пакет аддонов раньше сборщика. [Процесс релиза](./.github/workflows/release.yml) запускается вручную.

## Лицензия

[MIT](./LICENSE)
