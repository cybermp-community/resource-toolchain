<h1 align="center">__PROJECT_NAME__</h1>

<p align="center">Проект CyberMP, созданный командой <code>cybermp init</code>.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Быстрый старт

Нужен Node.js `>=22.13.0 <23 || >=23.5.0`. Если при создании проекта вы пропустили установку зависимостей, выполните:

```sh
__PACKAGE_MANAGER__ install
```

Скачайте сервер, соберите ресурсы и запустите сервер из каталога проекта:

```sh
__PACKAGE_MANAGER__ run download
__PACKAGE_MANAGER__ run build
__PACKAGE_MANAGER__ run dev
```

Команда `__PACKAGE_MANAGER__ run prod` запускает сервер с `NODE_ENV=production`.

## Где что менять

| Путь | Что здесь находится |
| --- | --- |
| `cybermp.config.json` | Настройки поиска аддонов, каталогов сборки и REDscript. |
| `server.toml` | Настройки сервера, в том числе `[core]` и `[core.overrides]`. Сборка обновляет только `resources`. |
| `addons/gamemode/package.json` | Секция `cybermp` демонстрационного аддона: имя ресурса и точки входа для сборки. |
| `addons/gamemode/resource.toml` | Скрипты, файлы ресурсов и CEF-страница, если она включена. |
| `addons/gamemode/client` / `addons/gamemode/server` | Клиентский и серверный TypeScript с раздельными зависимостями и типами. У серверного пакета есть `@types/node`. |
| `addons/gamemode/shared` | Общий код клиента и сервера. Обе стороны импортируют его по имени пакета. |
| `addons/gamemode/browser` | Необязательная CEF-страница. Vite собирает её в `dist/`, откуда сборщик копирует её в ресурс. |

Чтобы создать ещё один локальный аддон, выполните `cybermp create addon <name>`. По умолчанию сборщик ищет аддоны по шаблону `addons/*`. У каждой среды свой пакет в workspace (`pnpm-workspace.yaml` для pnpm, корневой `package.json#workspaces` для npm, yarn и bun). Клиент и сервер указывают зависимость от общего пакета как `workspace:*` для pnpm и bun, как `*` для npm и yarn.

Если `check` или `build` выдаёт `layout.legacy`, уберите старый аддон из каталога, создайте его заново и перенесите исходники в пакеты нужных сред. Каждой среде нужен `package.json` с именем. Точки входа клиента и сервера должны лежать внутри своих пакетов, а `main` и `types` в `shared/package.json` должны указывать на файл `.ts` внутри этого пакета. К готовым аддонам эти требования не относятся.

## CEF-страница

Для нового проекта `cybermp init` по умолчанию выбирает `html` (TypeScript без фреймворка). Флаг `--browser=<flavor>` позволяет выбрать `html`, `react`, `vue` или `svelte`; `--no-browser` отключает страницу. Для нового аддона используйте `cybermp create addon <name> --browser=<flavor>`.

Команда `init --force` может перезаписать файлы проекта по путям шаблона. С файлами страницы она работает отдельно: по служебному списку определяет, какие файлы создала сама, и заменяет или удаляет только те, которые с тех пор не менялись. Остальные файлы сохраняются. Если смена варианта требует перезаписать такой файл, команда останавливается. Если списка нет, команда оставляет существующие файлы страницы на месте и сообщает о них. Без флага выбора страницы `init` сохраняет распознанный вариант.

При стандартных настройках сборка компилирует `assets/reds/TestReds.reds` в `final_redscripts`. Получив ответ сервера на приветствие, клиент вызывает `mp.game.TestReds.Hello()`, если функция доступна, и отправляет текст на CEF-страницу, если она включена. Команда `cybermp build --no-browser` пропускает сборку страницы, но собирает клиентские и серверные скрипты.

## Команды

| Команда | Что делает |
| --- | --- |
| `__PACKAGE_MANAGER__ run dev` | Запускает сервер для текущего проекта через `cybermp run`. |
| `__PACKAGE_MANAGER__ run prod` | Запускает его через `cybermp run --prod` с `NODE_ENV=production`. |
| `__PACKAGE_MANAGER__ run build` | Собирает аддоны, копирует файлы ресурсов в выходной каталог и обновляет `server.toml`. |
| `__PACKAGE_MANAGER__ run check` | Проверяет манифесты аддонов и порядок ресурсов в `server.toml`. |
| `__PACKAGE_MANAGER__ run download` | Скачивает файлы сервера в `.cybermp/mp`. |
| `__PACKAGE_MANAGER__ run lint` | Запускает Biome, если вы включили его при создании проекта. |
| `__PACKAGE_MANAGER__ run typecheck` | Проверяет типы во всех пакетах сред через менеджер пакетов проекта. |
| `cybermp create addon <name>` | Создаёт локальный аддон из шаблона. |

Если `node_modules/.bin` не входит в `PATH`, вызывайте `cybermp` через менеджер пакетов: `pnpm exec cybermp`, `npm exec cybermp`, `yarn cybermp`, `bun x cybermp`.

`cybermp init` задаёт версии пакетов типов для глобальной переменной `mp`. По умолчанию это официальные пакеты `@cybermp/*`. Флаг `--types=community` выбирает набор сообщества. Если пакет для среды не прошёл проверку типов, команда его не подставит. Обновляйте версии типов вместе с CLI, чтобы пакеты проекта использовали одну версию API.

`biome.json` исключает из проверки `resources`, `.cybermp`, `dist`, `logs`, `crashdumps`, `cache` и `mp`. Biome не читает `cybermp.config.json`. Если вы изменили `resourcesDir`, добавьте новый путь в исключения `files.includes`.
