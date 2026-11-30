<h1 align="center">@cybermp-community/addon</h1>

<p align="center">Формат аддонов CyberMP, общий валидатор и команда <code>cybermp-addon</code> для проверки пакета перед публикацией.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Быстрый старт

Пакету нужен Node.js `>=22.0.0`. Опубликованный валидатор запускается без установки:

```bash
npx @cybermp-community/addon check . --pack
# через pnpm
pnpm dlx @cybermp-community/addon check . --pack
```

В проекте, где пакет уже подключён, используют локальный бинарник:

```bash
pnpm add -D @cybermp-community/addon
pnpm exec cybermp-addon check . --pack
```

`check` проверяет аддон по контракту; `--pack` дополнительно сверяет файлы, которые менеджер пакетов включит в архив. Коды выхода и коды проблем описаны ниже.

## Формат аддона

У пакета, который вы распространяете как аддон, в корне лежит `resource.toml`. В секции `cybermp` файла `package.json` указывают имя ресурса и зависимости, влияющие на порядок загрузки.

### `package.json`

```json
{
  "name": "@acme/cybermp-hud",
  "version": "1.2.0",
  "files": ["resource.toml", "client.js", "browser"],
  "cybermp": {
    "resource": "hud",
    "requires": ["economy"]
  }
}
```

| Поле | Назначение | Правила |
|---|---|---|
| `name` | Метаданные npm | Имя пакета, отдельно от `cybermp.resource`. Если поле отсутствует, используется имя ресурса. |
| `version` | Метаданные npm | Версия пакета. Тег релиза на неё не влияет. Если поля нет, используется `0.0.0`. |
| `files` | Список для npm | Определяет содержимое архива. В него должны попасть все локальные файлы, на которые ссылается `resource.toml`. Если файла нет в архиве, `cybermp-addon check --pack` сообщит `pack.missing-file`. |
| `cybermp.resource` | Обязательное поле | Имя ресурса в формате `[a-z0-9][a-z0-9_-]*`. Имена `final_redscripts`, `core`, `mp`, `resources` зарезервированы. Имя `hotreload` принадлежит официальному аддону сообщества. |
| `cybermp.requires` | Необязательное поле | Имена ресурсов, после которых нужно загрузить аддон. Версию указать нельзя; повторы и зарезервированные имена запрещены. |
| `cybermp.build` | Необязательное поле | Настройки сборки локального аддона: `client`, `server`, `browser` и `define`. Для установленных аддонов настройки игнорируются. Значение `false` помечает аддон как готовый: файлы копируются без сборки. |

### `resource.toml`

Манифест лежит рядом с `package.json`. Локальные пути задаются от корня пакета. Абсолютные пути и сегменты `..` запрещены.

| Ключ | Тип | Назначение |
|---|---|---|
| `client_script` | string \| string[] | Скрипты, которые клиент игры загружает по порядку. Файлы должны находиться внутри пакета. |
| `server_script` | string \| string[] | Скрипты, которые сервер CyberMP загружает по порядку. Файлы должны находиться внутри пакета. |
| `shared_script` | string \| string[] | Скрипты для обеих сторон. Готовый аддон может их объявить. Сборщик исходных аддонов формирует только `client.js` и `server.js`, поэтому выдаёт `build.shared-unsupported`. |
| `cef_url` | string | Локальная CEF-страница или абсолютный `http(s)://` URL. Локальный файл проверяется и копируется. Удалённый URL не проверяется и не копируется. |
| `file` | string \| string[] | Шаблоны путей к остальным файлам аддона: ресурсам, `.lua`, `.reds`, `.archive`. Шаблон не может выходить за пределы пакета. Если он не нашёл ни одного файла, проверка выдаст предупреждение. |
| `use_game_natives` | boolean | Даёт аддону доступ к API GameNatives. |
| `hotreload` | boolean | Перезагружает ресурс при изменении файлов во время разработки. |
| `author` | string | Метаданные. |
| `version` | string | Метаданные. Версию пакета задаёт `package.json`. |

Устаревший ключ `files` в `resource.toml` вызывает `manifest.legacy-files`. Используйте `file`. Остальные неизвестные ключи разрешены (`additionalProperties: true`). Скомпилированные кэши `.redscript` и `.redscripts` запрещены: включайте в пакет исходники.

## `cybermp-addon`

CLI проверяет каталог как готовый пакет. Указанные скрипты уже должны лежать на диске, поэтому запускайте команду после сборки аддона. Сборщик использует тот же валидатор, но для несобранных аддонов включает режим проверки исходников.

### `cybermp-addon check [dir] [--pack]`

Проверяет аддон в `dir` (по умолчанию в текущем каталоге) и выводит найденные проблемы за один проход:

```console
$ cybermp-addon check addons/hud
error path.missing ./nope.js: `server_script` `./nope.js` does not exist
checked addons/hud: 1 error, 0 warnings
```

Каждая проблема выводится отдельной строкой в stderr:

```text
<level> <code> <path>: <message>
```

`<path>` задаётся от корня аддона. Путь `.` означает, что проблема относится ко всему пакету. Сводка выводится в stdout.

Проверка охватывает секцию `cybermp` и имя ресурса, синтаксис и поля `resource.toml`, пути к скриптам, шаблоны `file` и скомпилированные кэши REDscript. Пустой ресурс даёт предупреждение. Совпадения с каталогами не мешают, если шаблон нашёл хотя бы один файл; иначе он даёт одно предупреждение. Совпадения в `node_modules` игнорируются.

С флагом `--pack` CLI сверяет манифест со списком из `npm pack --dry-run --json --ignore-scripts`. Поддерживаются как массив в отчёте старых версий npm, так и объект с ключом по имени пакета в npm 12. Архив не создаётся, пакет не публикуется.

| Код выхода | Значение |
|---|---|
| `0` | Ошибок нет. Предупреждения не мешают пройти проверку. |
| `1` | Есть ошибки проверки. |
| `2` | Ошибка вызова: неизвестная команда, неизвестный флаг или лишний аргумент. |

### `cybermp-addon schema`

Возвращает абсолютный путь к JSON Schema для `resource.toml` (`schema/resource-manifest.json`). Если файла нет, команда сначала его запишет.

Укажите эту схему в Taplo или другом TOML-редакторе с поддержкой JSON Schema, чтобы включить подсказки и диагностику. В схеме задано `additionalProperties: true`; `*_script` и `file` принимают строку или массив строк. Ключа `files` в схеме нет.

### Перед публикацией

Добавьте этот хук в готовый пакет аддона, чтобы npm остановил публикацию при ошибках проверки:

```json
{
  "scripts": {
    "prepublishOnly": "cybermp-addon check ."
  }
}
```

У `@cybermp-community/addon` нет ни секции `cybermp`, ни `resource.toml`: это инструмент, а не аддон. Его собственный `prepublishOnly` запускает сборку и тесты.

## API

```ts
import { validateAddon } from '@cybermp-community/addon';

const { ok, issues } = await validateAddon('addons/hud', { pack: true });
for (const issue of issues) console.log(issue.level, issue.code, issue.path, issue.message);
```

`validateAddon` возвращает ошибки аддона в `issues`, не выбрасывая исключение. У каждой проблемы есть стабильный `code`, например `package.*`, `manifest.*`, `path.*`, `file.*`, `addon.empty`, `build.*`, `redscripts.cache-present` или `pack.*`. Значение `ok` равно `true`, если ошибок нет.

Пакет также экспортирует `readAddonPackage`, `parseManifest`, `checkManifestPaths`, `listPackedFiles`, константы с кодами диагностики и связанные типы.

## Разработка

Чтобы запускать валидатор из этой копии, а не из опубликованного пакета:

```bash
pnpm install --frozen-lockfile
pnpm --dir packages/addon build
node packages/addon/dist/cli.js check path/to/addon --pack
```

```bash
pnpm --dir packages/addon build
pnpm --dir packages/addon test
```

`prepublishOnly` выполняет те же шаги и в том же порядке: `tests/cli.test.ts` запускает собранный `dist/cli.js`.

## Лицензия

[MIT](./LICENSE)
