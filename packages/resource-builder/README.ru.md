<h1 align="center">@cybermp-community/resource-builder</h1>

<p align="center">Создание, сборка и запуск проектов CyberMP через <code>cybermp</code>.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Быстрый старт

Пакету нужен Node.js `>=22.13.0 <23 || >=23.5.0`. Чтобы собрать CLI из исходников и создать проект без установки его зависимостей, выполните в корне репозитория:

```bash
pnpm install --frozen-lockfile
pnpm run build
node packages/resource-builder/dist/cli.js init my-project --yes --no-install
node packages/resource-builder/dist/cli.js check my-project
```

Для только что созданного проекта `check` выведет `0 errors, 0 warnings`. В README внутри `my-project` указано, как установить зависимости, скачать сервер, собрать ресурсы и запустить проект.

Сборщик подключает аддоны из npm, GitHub, GitLab, архивов по URL и локальных каталогов. Он собирает скрипты через esbuild, компилирует REDscript и обновляет `server.toml`. Формат аддонов и отдельный валидатор описаны в [`@cybermp-community/addon`](../addon/README.ru.md).

## Структура проекта

| Путь | Назначение |
| --- | --- |
| `cybermp.config.json` | Необязательные настройки проекта. У каждого параметра есть значение по умолчанию. |
| `cybermp.lock.json` | Фиксирует источники аддонов из релизов и локальных путей, а также контрольные суммы, когда они доступны. Хранится в Git. |
| `server.toml` | Настройки сервера. Файл всегда лежит в корне: сервер читает его из рабочего каталога и не принимает путь к нему через флаг. Сборщик меняет только массив `resources`. В шаблоне есть разделы `[core]` и `[core.overrides]`. |
| `resources/` | Стандартный `resourcesDir`, который сервер получает через `-rdir`. Сборщик раскладывает здесь файлы аддонов. Список каталогов, которыми он управляет, записан в `built.json`. |
| `.cybermp/` | Стандартный `workDir`: кэш компилятора, распакованные аддоны из релизов, `built.json`, отчёт о сборке `.addons.json` и результат `cybermp pack` в `pack/`. При удалении каталога сборщик заново создаст рабочие файлы, но потеряет список своих каталогов в `resourcesDir`. Для восстановления аддонов из релизов выполните `cybermp install`. |
| `addons/` | Локальные аддоны, найденные по `addons.local`. У каждого есть корневой пакет и отдельные пакеты сред (`client`, `server`, `shared`, `browser`). |

## Пакеты сред

У исходного аддона корневой `package.json` содержит секцию `cybermp`. Каждая среда оформлена отдельным пакетом workspace. Команда `cybermp create addon` создаёт такую структуру:

```text
addons/hud/
  package.json          # the marker: resource name, build entries, description
  resource.toml         # client_script, server_script; cef_url/file for browser
  client/
    package.json        # @night-city/hud-client: typecheck, type package
    tsconfig.json       # extends @cybermp-community/resource-builder/tsconfig.base.json
    src/index.ts
    src/global.d.ts     # `const mp: MpClient`
  server/               # the same, plus @types/node for the Node bundle
  shared/               # main/types -> ./src/index.ts; no `mp` global
  browser/              # the CEF page: a Vite app rendered from a flavor
```

По умолчанию `create addon` создаёт `client,server`. Флаг `--shared` добавляет `shared`, а `--browser=<html|react|vue|svelte>` добавляет CEF-страницу; если вариант не указан, используется `html`. Имя ресурса совпадает с именем каталога аддона. Корневой пакет получает имя `@<scope>/<name>` в проекте со scope или `<project>-<name>` без него. К имени пакета среды добавляется `-<realm>`.

У каждой среды свои `package.json`, `tsconfig.json`, скрипт `typecheck` и зависимости. Так объявления глобальной переменной `mp` не попадают в одну программу TypeScript, а Vite и серверная сборка под Node используют свои настройки. Клиент и сервер импортируют общий код по имени пакета `shared`, без относительных путей между пакетами.

Пакеты перечислены в `pnpm-workspace.yaml` для pnpm и в `package.json#workspaces` для npm, yarn и bun. `create addon` добавляет недостающие шаблоны перед установкой: `addons/*`, `addons/*/client`, `addons/*/server`, `addons/*/shared`, `addons/*/browser`. Клиент и сервер указывают зависимость от `shared` как `workspace:*` для pnpm и bun. Для npm и yarn шаблон указывает `*`, чтобы менеджер подключил локальный пакет по версии.

Если у браузерного пакета есть `scripts.build`, сборщик ищет менеджер пакетов в его собственном каталоге: сначала в `packageManager`, затем по lock-файлу. Если там ничего нет, он проверяет корень проекта и только затем выбирает npm. Сгенерированные браузерные пакеты не задают свой менеджер и используют менеджер workspace.

Для устаревшего локального аддона, который ещё не разделён на пакеты, `check` сообщает `layout.legacy`. `build` останавливается с тем же кодом до очистки `resources/`. Проверки устроены так:

- У каждой среды, чей каталог существует или которая объявлена в `cybermp.build`, должен быть читаемый `package.json` с непустым `name`.
- Объявленная точка входа `client` или `server` должна находиться внутри каталога своей среды.
- В `shared/package.json` поля `main` и `types` должны указывать на точку входа `.ts` внутри `shared/`.

Эти правила не относятся к готовым аддонам (`kind: prebuilt`: npm, архивы релизов, локальный аддон с `"build": false`). Чтобы перенести старый аддон, уберите его каталог в сторону, выполните `cybermp create addon <name>` и разложите исходники по созданным пакетам. Диагностика перечисляет все недостающие манифесты за один проход.

## Настройки

`cybermp.config.json` читается из корня проекта. Если его нет, действуют настройки по умолчанию. Неизвестные поля дают `config.unknown-key`. `serverToml` и `build` здесь не задаются: путь к `server.toml` фиксирован, а настройки сборки лежат в `package.json` каждого аддона.

```json
{
  "$schema": "./node_modules/@cybermp-community/resource-builder/schema/config.json",
  "resourcesDir": "resources",
  "workDir": ".cybermp",
  "addons": {
    "local": ["addons/*"],
    "order": ["economy", "hud"],
    "overrides": { "hud": { "cef_url": "http://localhost:5173" } },
    "disabled": [],
    "extraResources": []
  },
  "redscripts": {
    "enabled": true,
    "compilerVersion": "0.5.31",
    "baseline": "core",
    "output": "final_redscripts"
  },
  "server": { "platforms": ["linux"], "version": "v4.0.5-beta.2" }
}
```

| Ключ | Тип | По умолчанию | Назначение |
| --- | --- | --- | --- |
| `$schema` | string | нет | Путь к схеме для редактора. Сборщик его игнорирует. |
| `resourcesDir` | string | `"resources"` | Каталог для `-rdir`. Относительный путь отсчитывается от корня проекта. |
| `workDir` | string | `".cybermp"` | Кэш компилятора, распакованные аддоны и отчёты сборки. Относительный путь отсчитывается от корня проекта. |
| `addons.local` | string[] | `["addons/*"]` | Шаблоны поиска локальных аддонов. Абсолютные пути и сегменты `..` запрещены. |
| `addons.order` | string[] | `[]` | Явный порядок загрузки по именам ресурсов. Остальные аддоны идут после них в порядке зависимостей. |
| `addons.overrides` | object | `{}` | Переопределения манифеста по именам ресурсов. Применяются к выходной копии, не к `node_modules`. Разрешены `cef_url`, `hotreload`, `use_game_natives`. |
| `addons.disabled` | string[] | `[]` | Аддоны остаются установлены, но сборщик их пропускает и не включает в `server.toml`. |
| `addons.extraResources` | string[] | `[]` | Ресурсы, которыми вы управляете сами в `resourcesDir`. Их имена переносятся в `server.toml` как есть. |
| `redscripts.enabled` | boolean | `true` | Включает сборку `final_redscripts`. |
| `redscripts.compilerVersion` | string | `"0.5.31"` | Версия `redscript-cli`. |
| `redscripts.platform` | `"win" \| "linux"` | нет | Платформа для компилятора и базы `core`. Если не задана, берётся `server.platforms[0]`, затем платформа машины. |
| `redscripts.baseline` | string | `"core"` | `core` использует скачанный `final.redscripts` из `core`. `none` компилирует с исходниками `core` и требует `CYBERMP_REDSCRIPT_COMPILER`, поскольку штатный компилятор требует `-b`. Другое значение трактуется как путь к файлу базы. |
| `redscripts.output` | string | `"final_redscripts"` | Имя ресурса со скомпилированными скриптами. Один сегмент в нижнем регистре, который не занят другим ресурсом проекта. |
| `server.platforms` | `("win" \| "linux")[]` | платформа машины | Платформы, для которых `download` скачивает сервер, если не передан `--platform`. |
| `server.version` | string | последний релиз | Тег релиза сервера, если нужно зафиксировать версию. |

Приоритет настроек: флаги CLI, затем `cybermp.config.json`, секция `cybermp` в `package.json` аддона и значения по умолчанию.

## Команды

```text
cybermp init [dir] [--template=<name>] [--types=<community|official>] [--pm=<pm>]
                    [--browser=<html|react|vue|svelte>|--no-browser]
                    [--no-install] [--no-lint] [--force]
cybermp create addon <name> [dir] [--realms=<client,server,shared,browser>] [--shared]
                    [--browser=<html|react|vue|svelte>]
                    [--types=<community|official|none>] [--no-install] [--pm=<pm>]
cybermp build [dir] [--filter=<resource>] [--no-browser] [--no-redscripts]
cybermp check [dir] [--no-redscripts]
cybermp add <spec> [dir] [--first|--before=<name>|--after=<name>] [--asset=<name|glob>]
             [--copy] [--pm=<pm>]
cybermp remove <name-or-package> [dir] [--pm=<pm>]
cybermp list [dir]
cybermp install [dir] [--pm=<pm>]
cybermp update [name] [dir] [--to=<tag>]
cybermp download [dir] [--platform=<win|linux>] [--version=<tag>] [--latest]
cybermp run [dir] [--prod]
cybermp pack <name> [dir] [--out=<dir>] [--name=<package>] [--tarball] [--dry-run]
```

`<dir>` по умолчанию означает текущий каталог. Все команды принимают `--yes` (принять значения по умолчанию), `--no-input` (не задавать вопросов; отсутствие обязательного значения считается ошибкой вызова), `--progress=<auto|plain|off>`, `--quiet` (`--progress=off`) и `--verbose` (показывать вывод менеджера пакетов и сборки страницы).

| Команда | Что делает |
| --- | --- |
| `init` | Создаёт проект в пустом каталоге по шаблону `project-default`, задаёт версии типов, запускает `<pm> install` и выводит дальнейшие шаги. `--force` разрешает обновить шаблон в непустом каталоге. `--no-lint` исключает Biome, `--no-install` пропускает установку. `--browser=<flavor>` задаёт вариант страницы (`html` по умолчанию или уже выбранный вариант при обновлении), `--no-browser` исключает её. |
| `create addon` | Создаёт `addons/<name>` с секцией `cybermp`, манифестом `resource.toml` и пакетами по `--realms` (`client,server` по умолчанию). `--shared` добавляет `shared`, `--browser=<html|react|vue|svelte>` добавляет страницу в выбранном варианте. Команда обновляет шаблоны workspace, добавляет аддон в `addons.local`, если его не находит ни один шаблон, и устанавливает зависимости. |
| `build` | Подключает аддоны, собирает локальные исходники через esbuild, раскладывает файлы в `resourcesDir`, компилирует `final_redscripts` и обновляет `server.toml` и `<workDir>/.addons.json`. |
| `check` | Проверяет аддоны и сравнивает `resources` в `server.toml` с порядком, который записала бы сборка. Ничего не записывает, не ищет и не скачивает компилятор. |
| `add` | Устанавливает аддон из `@scope/pkg[@range]`, `gh:owner/repo[@tag]`, `gl:group/repo[@tag]`, архива по `http(s)://` или локального пути. Проверяет аддон и добавляет его в `addons.order`. Если проверка не прошла, установка откатывается. |
| `remove` | Удаляет зависимость npm, запись в lock-файле или регистрацию локального аддона в `addons.local`, а также запись в `addons.order`. Каталог локального аддона удаляется, когда ему больше не соответствует ни один из оставшихся шаблонов. Принимает имя ресурса или npm-пакета. |
| `list` | Выводит по строке на установленный аддон: имя, версию, источник и место в порядке загрузки. |
| `install` | Запускает установку через менеджер пакетов и восстанавливает аддоны из релизов по `cybermp.lock.json`, проверяя sha256. |
| `update` | Обновляет ссылки на релизы до последнего тега и пересчитывает хеши локальных аддонов. Зафиксированный тег меняется только с `--to`. |
| `download` | Скачивает сервер для `server.platforms` или `--platform` в `<workDir>/mp/<platform>`. `--version` и `--latest` нельзя использовать одновременно. |
| `run` | Из корня проекта запускает `<workDir>/mp/<platform>/cybermp-server -run -rdir=<resourcesDir>`. С `--prod` устанавливает `NODE_ENV=production`, иначе `development`. Ненулевой код выхода сервера становится кодом CLI. |
| `pack` | Собирает один локальный исходный аддон в готовый пакет под `<workDir>/pack/<name>`: файлы из `file`, скрипты, страницу и `package.json` с `cybermp.build: false`. Перед выдачей результата проверяет пакет. |

Флаги сборки:

- `--filter=<resource>` пересобирает только указанный ресурс. Другие аддоны остаются в `server.toml`. Если имя неизвестно или указано в `addons.disabled`, команда выдаёт `build.unknown-filter`; для отключённого ресурса сообщение так и скажет.
- `--no-browser` пропускает сборку CEF-страницы. Каталог `browser/` от предыдущей сборки сохраняется, чтобы локальный `cef_url` продолжал работать.
- `--no-redscripts` пропускает компиляцию и не включает `final_redscripts` в `server.toml`. `check --no-redscripts` допускает его отсутствие.

Режим наблюдения не реализован. Вызов `build --watch` завершается с кодом `2`.

`--pm` принимает `pnpm`, `npm`, `yarn` или `bun`. По умолчанию менеджер определяется по `packageManager` или lock-файлу. Если определить его не удалось, `init` берёт `pnpm`, остальные команды берут `npm`. Для `--types` доступны `community` и `official` (по умолчанию), а для `create addon` ещё и `none`. `--realms` принимает список из `client`, `server`, `shared`, `browser` через запятую. Команда `add` задаёт место в `addons.order` флагами `--first`, `--before=<name>` и `--after=<name>`.

## Интерактивный ввод

`init` и `create addon` спрашивают только о том, чего не было в аргументах и флагах. Диалог запускается, только если и stdin, и stderr подключены к терминалу.

- `init` спрашивает имя проекта (по умолчанию берёт имя каталога и приводит его к допустимому виду), менеджер пакетов (для нового проекта `pnpm`), набор типов (`official` или `community`), нужен ли Biome, нужна ли CEF-страница и какой вариант выбрать, устанавливать ли зависимости. Если каталог непустой, `init` просит подтвердить запись, если только не указан `--force`.
- `create addon` спрашивает имя аддона (обязательно, без значения по умолчанию), список сред (предвыбраны `client` и `server`), вариант CEF-страницы при выборе `browser`, набор типов (`official`, `community` или `none`) и нужна ли установка зависимостей.

`--yes` принимает предложенные значения без диалога. `--no-input` отключает диалог; если обязательного имени аддона нет, команда выдаёт `create.bad-name` и выходит с кодом `2`. Ctrl+C во время диалога завершает работу с кодом `130` до записи файлов. Оба флага принимают даже команды без диалога.

## Шаблон проекта

`init` разворачивает шаблон `project-default`. В примере `gamemode` есть отдельные пакеты сред. Для CEF-страницы предусмотрены `html` (TypeScript без фреймворка, по умолчанию), `react`, `vue` и `svelte`. Каждый вариант собирается Vite с `base: './'`: CEF открывает страницу из каталога ресурса. У браузерного пакета есть скрипты `build`, `dev`, `preview`, `typecheck` и файл `src/global.d.ts`, который объявляет `mp` через выбранный пакет типов. `init --browser=<flavor>` выбирает вариант, `init --no-browser` исключает страницу, а `build --no-browser` пропускает её сборку, сохраняя сборку скриптов.

При `init --force` файлы по путям шаблона перезаписываются. Если не передать флаг выбора страницы, `init` сохранит распознанный вариант. При смене варианта или явном `--no-browser` удаляются только файлы прежнего шаблона страницы. Пользовательские файлы по другим путям, включая добавленные в `addons/gamemode/browser`, сохраняются.

| Скрипт | Команда |
| --- | --- |
| `dev` | `cybermp run` |
| `prod` | `cybermp run --prod` (`NODE_ENV=production`) |
| `build` | `cybermp build` |
| `check` | `cybermp check` |
| `download` | `cybermp download` |
| `lint` | `biome check .` (исключается с `--no-lint`) |
| `typecheck` | Рекурсивная команда менеджера: `pnpm -r --if-present run typecheck`, `npm run typecheck --workspaces --if-present`, `bun run --filter '*' typecheck` или команда workspace в yarn. |

Имена скриптов одинаковы для всех менеджеров; меняется команда вызова: `pnpm dev`, `npm run dev`, `yarn dev`, `bun run dev`.

В `server.toml` есть блок `[core]` с `nametags`, игровыми ограничениями и списком архивов `files`, в том числе `ArchiveXL`, а также `[core.overrides]`. Сборка обновляет только `resources`. В `biome.json` пути к результатам сборки и файлам сервера исключены через `files.includes`: `["**", "!**/resources", "!**/.cybermp", "!**/dist", "!**/logs", "!**/crashdumps", "!**/cache", "!**/mp"]`. Если вы меняете `resourcesDir`, добавьте этот путь в исключения сами: Biome не читает `cybermp.config.json`. Шаблон задаёт `engines.node >=22.13.0 <23 || >=23.5.0` и добавляет сборщик с диапазоном версий в `devDependencies`.

## Коды выхода и вывод

| Код | Значение |
| --- | --- |
| `0` | Успех. Для `check` означает, что ошибок нет; предупреждения допустимы. |
| `1` | Ошибка проверки, сборки или внутренняя ошибка. Внутреннюю ошибку CLI выводит в stderr как `cybermp: <message>`. |
| `2` | Ошибка вызова: неизвестная команда, неподдерживаемый флаг, недопустимое значение или отсутствие обязательного параметра при отключённом диалоге. CLI выводит справку по использованию. |
| `130` | Диалог прерван через Ctrl+C. Файлы не записаны. |

- `build` печатает в stdout одну строку: `built N resources: ...`.
- `check` печатает каждую проблему в stderr как `<level> <code> <path>: <message>`, а итог `checked <dir>: N errors, M warnings` выводит в stdout.
- Ход выполнения выводится только в stderr. `--progress=auto` обновляет строку в терминале и ничего не печатает при перенаправлении. `--progress=plain` выводит начало, отметки 25/50/75 % и завершение этапа. `--progress=off` отключает этот вывод. `--quiet` имеет приоритет над `--progress`, `--verbose` показывает вывод менеджера пакетов и сборки страницы. `check` не выводит ход выполнения.
- Ошибки `BuilderError` имеют вид `<code>: <human message>`. Код формата `area.reason` предназначен для автоматической обработки: `config.parse`, `path.missing`, `manifest.legacy-files`, `layout.legacy`, `compiler.integrity`, `server.download`. Формулировки сообщений могут меняться.

## Источники аддонов

| Источник | Синтаксис | Что появится в проекте |
| --- | --- | --- |
| npm | `@scope/pkg`, `@scope/pkg@1.2.0` | Зависимость в `package.json`. Точная версия хранится в lock-файле менеджера пакетов. |
| Релиз | `gh:owner/repo@v1.2.0`, `gl:group/repo@v1.2.0` или прямой URL архива | Запись в `cybermp.lock.json`. Архив распаковывается в `<workDir>/addons/<name>/`. |
| Путь | `./addons/hud`, `../shared-addon` | Шаблон в `addons.local`. По умолчанию ничего не копируется; `--copy` кладёт копию в `./addons/<resource>`. |

Если в релизе один архив, сборщик выбирает его сам. Если архивов несколько, укажите `--asset=<name|glob>`. Если ни одного, укажите прямой URL. Поддерживаются `.zip` и `.tar.gz` с `package.json` и `resource.toml` в корне. Имя и версия ресурса берутся из `package.json`, а не из тега. Расхождение версии с тегом даёт предупреждение. Два источника с одним именем ресурса дают ошибку.

В `cybermp.config.json` команды `add` и `update` правят только настройки в `addons`, оставляя остальные поля и комментарии на месте.

## Подготовка аддона к публикации

Локальный исходный аддон состоит из корневого пакета с секцией `cybermp` и пакетов сред. Для распространения нужны уже собранные скрипты, CEF-страница и все файлы, на которые ссылается `resource.toml`. Такой пакет готовит `cybermp pack`:

```bash
pnpm exec cybermp pack hud
```

Команда готовит `.cybermp/pack/hud` локально и ничего не публикует. Сборка идёт в отдельном временном каталоге рядом с целевым. Готовый пакет переносится в `<workDir>/pack/<name>` только после проверки:

1. Сборщик копирует `resource.toml` без изменений и переносит совпадения с шаблонами `file`, включая `.reds` и данные, с сохранением путей. Исходный каталог `browser/` не копируется: его содержимое даёт сборка.
2. esbuild собирает `client.js` и `server.js`. Страница собирается или копируется так же, как при `cybermp build`.
3. Сборщик пишет `package.json` с именем, версией и описанием исходного пакета (если оно есть), с `type: "module"`, секцией `cybermp`, `build: false`, `requires` при наличии зависимостей по порядку загрузки и списком файлов `files`. Полей `private`, `scripts` и зависимостей npm в результате нет.
4. Каждый скрипт, локальный `cef_url` и элемент `file` сверяются с собранными файлами. Отсутствующий файл или шаблон, которому не соответствует ни один обычный файл (в том числе в `browser/**`), считается ошибкой. Затем пакет проходит проверку как готовый аддон. При ошибке сборщик удаляет временный каталог и оставляет прежний пакет на месте.
5. `--tarball` создаёт архив до замены каталога. Для npm сначала сверяется список из пробного запуска: он должен совпасть с `files` плюс `package.json`. Поддерживаются прежний ответ в виде массива и ответ npm 12 в виде объекта. Для любого менеджера сборщик проверяет настоящий архив, перечисляя его содержимое без распаковки. Если, например, npm отфильтрует `.npmrc`, упаковка завершится ошибкой.

В готовом каталоге есть маркер `.cybermp-pack.json` с полями `format`, `addon`, `version`. `--out` заменяет существующий каталог только с действительным маркером того же аддона. Путь без маркера, символьная ссылка в качестве цели, корень проекта, исходный аддон, пакеты его сред и его родительские каталоги отклоняются. Ссылки на защищённые пути тоже не обходят проверку. При замене сборщик сначала переименовывает старый каталог, при ошибке возвращает его на место и удаляет резервную копию только после успешной замены. Сам целевой каталог рекурсивно не удаляется.

`pack` не меняет `resources/`, `server.toml`, `cybermp.lock.json` или отчёты сборки. Браузерная команда, как и при `cybermp build`, запускается в `addons/<name>/browser` и может оставить там `dist`. Она запускается и с `--dry-run`. Если одновременно передать `--dry-run` и `--tarball`, архива не будет.

| Флаг | Действие |
| --- | --- |
| `--out=<dir>` | Записать пакет в другой каталог вместо `<workDir>/pack/<name>`. Существующий результат можно заменить только при наличии маркера того же аддона. |
| `--name=<package>` | Задать npm-имя пакета. По умолчанию берётся имя из корневого `package.json` аддона. |
| `--dry-run` | Показать список файлов и итоговый `package.json`, не записывая готовый каталог. Сборка страницы всё равно может обновить `browser/dist`. |
| `--tarball` | Запустить `pack` менеджера пакетов проекта, сверить содержимое и вывести путь к архиву. |
| `--verbose` | Выводить построчно в stderr сообщения сборки страницы и упаковки архива. |

Упаковать можно только исходный аддон (`pack.not-source` для готового). Неизвестное имя даёт `pack.unknown-addon`. После публикации готовый npm-пакет подключается через `cybermp add <package>`.

## Lock-файл

В `cybermp.lock.json` фиксируются аддоны из релизов и локальных путей. Для npm-аддонов сохраняется обычный lock-файл менеджера пакетов.

В формате `version: 1` записи лежат в `addons`. Для релиза сохраняются `source: "release"`, `resolved`, `integrity`, `url` и при необходимости `tag` и `pinned`. Для локального аддона сохраняются `source: "path"`, `resolved`, `path` и, если доступна, `integrity`.

Ключом служит имя ресурса. При записи ключи сортируются, отступ составляет два пробела. При `install` и `build` проверяется состояние зафиксированных аддонов. Если архив релиза не совпадает с `integrity` или распакованная копия исчезла, сборка завершается ошибкой с подсказкой выполнить `cybermp install`. Ключ должен быть допустимым, незарезервированным именем (`lock.parse` при нарушении) и совпадать с `cybermp.resource` установленного пакета (`addons.name-mismatch` при несовпадении). Если файла нет, список считается пустым.

## Типы

`init` и `create addon` выбирают версии пакетов типов из `templates/types.json`. Проверка `scripts/types-smoke.mjs` создаёт минимальный аддон для каждой среды, устанавливает указанный пакет и запускает `tsc --noEmit`. По умолчанию используются официальные пакеты `@cybermp/*`. `--types=community` выбирает пакеты сообщества. Если пакет среды помечен как `blocked`, команда выдаёт `types.blocked` без подмены пакета. В текущей таблице это `client`: `@cybermp-community/client-types` 2.6.1 содержит исходники `.ts`, где `dist/precomputed/voice-chat.ts` вызывает `TS2578`, а `skipLibCheck` эту ошибку не скрывает. `--types=none` не добавляет пакет типов и объявляет `mp` как `unknown`.

## Переменные окружения

| Переменная | Команды | Действие |
| --- | --- | --- |
| `CYBERMP_REDSCRIPT_COMPILER` | `build` | Абсолютный путь к `redscript-cli`. Сборщик не скачивает бинарник и не сверяет его с указанной контрольной суммой. |
| `CYBERMP_VERSION` | `download` | Тег релиза сервера, если его не определили `--version`, `--latest` или `server.version`. |
| `CYBERMP_DOWNLOAD_BASE` | `download` | Подменяет базовый адрес скачивания релизов, например для зеркала или локального кэша. |
| `GITHUB_TOKEN` | `add`, `install`, `update` | Авторизация запросов к API GitHub для закрытых репозиториев и лимитов запросов. |
| `GITLAB_TOKEN` | `add`, `install`, `update` | То же для GitLab. |
| `GITLAB_HOST` | `add`, `install`, `update` | Хост GitLab для источников `gl:`. По умолчанию `gitlab.com`. |
| `NODE_ENV` | `run` | Значение родительского процесса не используется. `run` ставит `production` с `--prod` или `development` без него. |

## Этапы сборки

1. Сборщик проверяет зависимости npm и аддоны, зафиксированные в lock-файле. Если аддона нет или его нельзя проверить, сборка останавливается до записи.
2. Локальные аддоны, пакеты npm и релизы упорядочиваются с учётом `requires`: сначала `addons.order`, затем порядок зависимостей.
3. Сборщик удаляет только выходные каталоги, записанные в `<workDir>/built.json`.
4. Для исходных аддонов esbuild собирает скрипты: клиент в `iife` с целью `esnext`, сервер в `cjs` с целью `node22` по умолчанию. Страница собирается или копируется.
5. Манифесты и файлы аддонов копируются в `resourcesDir`; для исходных аддонов берутся собранные скрипты.
6. Компилятор использует базу `core` и собирает `.reds` в `final_redscripts`. Имена этих файлов должны быть уникальны среди аддонов. При совпадении `redscripts.collision` покажет оба аддона и оба пути.
7. В `resources` файла `server.toml` попадает `final_redscripts` (если он собран), затем аддоны в порядке загрузки и `addons.extraResources`. Всё вне массива, включая комментарии и окончания строк, сохраняется побайтно.

## API

CLI вызывает те же функции, которые можно использовать из скриптов:

```ts
import { buildProject, checkProject, loadConfig } from '@cybermp-community/resource-builder';

const config = await loadConfig(process.cwd());
const report = await buildProject(config.root, { filter: 'hud' });
const result = await checkProject(config.root);
if (!result.ok) for (const issue of result.issues) console.error(issue.code, issue.message);
```

`BuilderError` содержит тот же `code`, который печатает CLI. Также доступны функции поиска аддонов, подготовки файлов ресурсов, работы с lock-файлом и REDscript.

## Разработка

```bash
pnpm --dir packages/resource-builder build
pnpm --dir packages/resource-builder test
```

`prepublishOnly` запускает те же команды по порядку: тестам CLI нужен собранный `dist/cli.js`. [Скрипт релиза](../../scripts/release.mjs) синхронно обновляет версии обоих пакетов workspace, запускает сборку перед тестами и публикует пакет аддона раньше сборщика.

## Лицензия

[MIT](./LICENSE)
