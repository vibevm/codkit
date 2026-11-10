# Релиз и CI

Версия выпуска patch set независима от upstream pin. Машинная координата пина
живёт в `codkit.json` и generated trailers. Имена release refs/tags задаёт
конкретный patch set; CI не выводит их из имени установки Codkit.

## Порог PR

1. CI предоставляет три попарно непересекающихся корня: immutable Codkit tool
   root с зависимостями, checkout patch set и полный fork tree.
2. Launcher вызывается как `codkit` из `PATH` или абсолютный
   `<codkit-tool-root>/bin/codkit`; patch set не поставляет executable или npm
   dependencies.
3. `codkit --json ci --profile verify --pin-guard-base <base-ref> --effective-diff <base-ref>`.
   Exit `0` — PR threshold green; exit `1` — guard/verify red; exit `2` — среда/supply kit.
4. CI публикует `.codkit/out/effective-diff.patch` и `.codkit/out/inventory-diff.md` как review artifacts.
5. Для main/cycle/release выполняется `codkit ci --profile build --pin-guard-base <base-ref>` → exit `0`.

Без `--pin-guard-base` шаг явно `skipped`; такой прогон не доказывает совместимость с target branch.
`ci` подразумевает `--ci` и не делает сетевых вызовов.

## Четыре способа предоставить дерево

| Способ | Рецепт | Ответственный |
| --- | --- | --- |
| Bind-mount постоянного checkout | mirror checkout на агенте; mount read-write в `/work/tree`; `CODKIT_FORK_DIR=/work/tree` | владелец CI-агента |
| CI cache/volume | key `<pin.sha>-<lock-hash>`; restore volume до job; writer только main | cache job main |
| Слой образа | образ содержит полный `.git` + objects/LFS выбранного mirror snapshot; job создаёт writable copy/overlay | владелец base image |
| Второй checkout | checkout fork/mirror с полной историей (`fetch-depth: 0`) в отдельный path | pipeline автора |

Контейнер получает read-only tool root, writable fork tree и patch-set runtime.
Patch-set source может быть read-only только с отдельным writable `.codkit`.
Для bind-mount с чужим uid `ci` сам создаёт локальный
`.codkit/gitconfig-ci` с `safe.directory`; согласование uid/gid и writable
mount остаётся контрактом runner.

Готовая обвязка: [обзор](../../ci-examples/README.md), [Dockerfile](../../ci-examples/Dockerfile),
[Jenkinsfile](../../ci-examples/Jenkinsfile), [GitHub Actions](../../ci-examples/github-actions.yml) и
[поставочный комплект](../../ci-examples/air-gapped-supply-kit.md). Натурная приёмка на чужом runner всё равно обязательна:
наличие примера не является green evidence среды.

## Поставочный комплект air-gapped

| Компонент | Доставка без внешней сети | Единственный писатель |
| --- | --- | --- |
| Fork Git + generated refs + LFS objects | внутреннее mirror/bundle | зеркальный бот; publish-бот только release refs |
| Codkit: CLI-пакет и пакеты типов | тарболы комплекта (`npm pack` каждого пакета workspace) и `kit-manifest.json` с версией и sha256 каждого | сборка релиза инструмента |
| npm-зависимости Codkit | внутренний registry либо заранее наполненный npm-кэш; пины — `npm-shrinkwrap.json` внутри тарболов | dependency image/cache job |
| Patch set | repository bundle/checkout с config, delta и refs; отдельный writable `.codkit` при read-only source | source mirror job |
| Tree npm dependencies (60+ каталогов) | внутренний registry/cache/mount | main cache job |
| Electron/Node artifacts | внутренние feeds или `.build/` cache | supply-kit job |
| Built-in extensions | `vsix` в metadata или `.build/builtInExtensions`; бандлы patch set — архивы в `bundles/` комплекта под объявленным именем файла (`package --inputs <dir>`) | supply-kit job |
| Base images | внутренний image registry | image pipeline |
| Extension marketplace | внутренний gallery service через overlay | product platform |

Новый advisory цикла меняет supply-kit manifest/cache key. Внешняя сеть доступна только зеркальному и publish bot.

### Установка комплекта Codkit

1. Поставщик выполняет `npm run kit` в репозитории инструмента → каталог с
   тарболом на каждый пакет workspace и `kit-manifest.json`: `codkitSupplyKit: 1`,
   версия CLI-пакета и строка на каждый тарбол (`name`, `version`, `type` для
   пакета типа, `role`, `file`, `bytes`, `sha256`), плюс готовая строка
   `install.command`.
2. Приёмка на стороне потребителя: sha256 каждого файла совпадает со строкой
   манифеста. Расхождение — останов приёмки, а не переустановка.
3. В пустом каталоге выполняется ровно `install.command`:
   `npm install --offline --prefix . ./codkit-<версия>.tgz ./codkit-type-<имя>-<версия>.tgz ...`.
   Комплект ставится целиком: установка одного CLI-тарбола уходит в реестр за
   `@codkit/type-api` и падает `npm error code ENOTCACHED`. `--prefix .` держит npm
   в каталоге комплекта: каталог без `package.json` npm местом установки не считает
   и иначе ставит в ближайший каталог выше с `package.json` или `node_modules`.
   В строке опубликованного комплекта 1.0.0 флага ещё нет — допишите его сами.
4. Сторонние зависимости `--offline` не скачивает: их даёт внутренний registry
   или заранее наполненный npm-кэш. Пустой кэш даёт тот же `ENOTCACHED` на
   первом стороннем пакете — это отсутствующая половина поставки, а не дефект
   комплекта.
5. Проверка установки: `node_modules/.bin/codkit types` → строка на каждый
   поставленный тип, exit `0`; `codkit --patches-dir <patchset> where` →
   `project type: <id>`, exit `0`. Что означают отказы этих команд — [15](15-project-types.md).

## Холодная сборка и зависимости

1. `codkit ci --profile build` при отсутствии tool dependencies либо квитанций
   установки, которые называет тип проекта (по умолчанию npm `.package-lock.json`
   в каждом корне зависимостей; pnpm `.modules.yaml`, yarn `.yarn-state.yml`,
   у bun — `node_modules` с установленным пакетом; пустые mountpoint-каталоги
   не считаются) → exit `2`, `CK-E-DEPS-MISSING`; сообщение и деталь шага
   перечисляют именно недостающие квитанции, а не первый корень
   списка; stale deps-hash не обходится. Tool dependencies восстанавливаются в tool root, не в patch set.
2. Runner восстанавливает cache по `<pin.sha> + lock hash` (lock-файл менеджера типа и `.nvmrc`) или выполняет внешний install из внутреннего registry.
3. Повтор команды → dependencies `ok`; lock change может один раз дать `refresh node_modules out of band` warning.
4. Compile запускает один pass по каналам, которые называет тип проекта, печатает полный pass
   и останавливает демоны в `finally`.
5. На Linux inotify warning ниже `262144` лечит владелец runner; рекомендовано `524288`.

## Публикация

Только publish-бот имеет `publishRemoteUrl` и push credentials. Человек не использует bot-флаг интерактивно.

1. Release-инженер выбирает immutable `<patchset-commit>` с green build и утверждённый `<semver>`.
2. Bot выполняет
   `codkit publish <patchset-commit> --profile build --release <semver> --yes-i-am-publish-bot`.
3. Сначала ожидается успешный read-only `ls-remote` gate; затем branch
   `codkit/release/<patchset12>+<pin.tag>` и immutable tag `patchset-v<semver>+<pin.tag>`, exit `0`.
4. Exit `1` — красная проверка либо tag уже указывает на другую вершину; tag не перемещается.
5. Exit `2` — сеть/права/config; до успешного gate refs/дерево не мутируют. Исправь `hint` и повтори тот же commit.
6. Повтор после частичного push идемпотентно доставляет только недостающие refs.

Generated commits несут `Codkit-Patchset-Commit` и `Codkit-Upstream-Pin`. Порядок: patch, own, overlays, resources.

### Формы выпуска, git-lfs и выгрузка в новый репозиторий

Всё выбирается флагами запуска; `codkit.json` и `codkit.local.json` этих решений не хранят.

| Форма | Флаги | История ветки |
| --- | --- | --- |
| Один коммит на весь продукт | `--squash --orphan` | один коммит без родителя |
| История апстрима + сквошенный патчсет | `--squash` | история пина и один коммит со всеми изменениями |
| История апстрима + история патчсета | без `--squash` | история пина и сгенерированные коммиты, по одному на артефакт и вход, с трейлерами Codkit |

Третья форма — сгенерированная история, которую `publish` пушит всегда, а не история
разработки репозитория патчсета; `--scrub` к ней не применяется, автор и трейлеры — инструмента.

- `--no-lfs` — вершина, которой не нужен git-lfs: уходят пути, которые атрибуты самого дерева
  отдают `filter=lfs` и чей blob — указатель, и строки `.gitattributes` с `filter=lfs` вместе с
  комментариями прямо над ними. Без `--squash` это ещё один коммит `codkit: leave out git-lfs content`.
  Правило, которое так не убрать (макрос), останавливает выпуск: exit `1`, `lfs-failed`, ничего не записано.
- `--embed-lfs` — вершина без git-lfs без потерь: на месте каждого указателя обычный blob его объекта из
  хранилища дерева форка (нет объекта — `CK-E-LFS`), правила уходят как при `--no-lfs`. Без `--squash` это
  коммит `codkit: embed git-lfs content`; вместе с `--no-lfs` — exit `2` до всех проверок.
- `--export-bare <dir>` / `--export-repo <dir>` — выпуск в новый локальный репозиторий вместо
  `publishRemoteUrl`: без сети и без push. Каталог новый или пустой, вне патчсета и дерева форка;
  внутри одна ветка, тег `--release` и только объекты, достижимые из вершины, без remote и alternates.
  Без `--no-lfs` и `--embed-lfs` выгрузка несёт объекты git-lfs вершины из хранилища дерева форка; нет объекта —
  `CK-E-LFS` до создания репозитория, лечится `git -C <дерево-форка> lfs fetch origin <pin.sha>`.
  Повтор в тот же каталог отказывает: каталог уже не пуст.

Один коммит без истории и без git-lfs, настоящий репозиторий с рабочим деревом:

```sh
codkit publish <patchset-commit> --branch <ветка> --squash --orphan --scrub \
  --author "Имя <email>" --message-file <файл-сообщения> \
  --no-lfs --export-repo <новый-каталог> --yes-i-am-publish-bot
```

История апстрима и один коммит, без git-lfs, голый репозиторий:

```sh
codkit publish <patchset-commit> --branch <ветка> --squash --scrub \
  --author "Имя <email>" --message-file <файл-сообщения> \
  --no-lfs --export-bare <новый-каталог.git> --yes-i-am-publish-bot
```

История апстрима и сгенерированная история, git-lfs сохранён, настоящий репозиторий:

```sh
codkit publish <patchset-commit> --branch <ветка> --release <semver> \
  --export-repo <новый-каталог> --yes-i-am-publish-bot
```

Проверка выгрузки: `git -C <каталог> status --porcelain` пуст обычным git этой машины;
при `--no-lfs` пуст и `git -C <каталог> lfs ls-files`. Каталог самодостаточен и пакуется архивом целиком.

## Упаковка

`ci --profile build` заканчивается компиляцией и собственными тестами; дистрибутив
делает `codkit package` над уже загруженным деревом. Порядок запуска — его, а не
набранный руками:

0. шаг `inputs`: печатаются входы, которые объявляют выбранные цели; офлайн-запуск без
   подготовленного входа останавливается здесь, до первой записи (см. ниже);
1. страж дрейфа как у `load`: неизвлечённая работа останавливает запуск
   (`CK-E-DIRTY-TREE`, exit `1`); флага `--discard` у команды нет;
2. overlay-цели материализуются в дерево — упакованный продукт читает сам файл-цель,
   а не dev-канал; следом бандлы patch set (`bundles` в `codkit.json`) распаковываются
   в кэш сборки апстрима — из `bundles/` комплекта `--inputs <dir>` по имени файла
   объявленного архива, иначе по объявленному пути; отсутствующий или не тот по хешу
   архив — `CK-E-CONFIG` (под `--ci` — `CK-E-NET-FORBIDDEN`) до первой записи, а
   локальный выключатель `codkit.local.json` упаковка не учитывает;
3. штампы, которые называет тип (`packageStamps`), выставляются в окружение команд;
   имя, которое уже несёт непустое значение в окружении запуска, **сохраняется** и
   печатается как `stamp <имя>=<значение> (from environment)`: штамп типа заполняет
   пустоту, а не спорит с оператором (в `--json` такие имена — `data.stampsFromEnvironment`);
4. выполняется package build типа (или команды выбранных целей — нативно либо в
   контейнере, см. ниже), затем шаг упаковки продукта, если patch set его объявил;
   вывод каждой команды печатается целиком. Шаг продукта получает, кроме штампов,
   `CODKIT_PATCHES_DIR` и `CODKIT_FORK_DIR` — абсолютные пути набора патчей и дерева
   форка этого запуска, чтобы скрипт, живущий в наборе патчей, находился без
   собственного пути; у типа `vscode` шаг объявляет `typeConfig.packaging`
   (команды как argv и выходы внутри дерева), см. [15](15-project-types.md);
5. печатаются существующие артефакты по выходам выбранных целей и `packageOutputs`
   типа; тип, чей упаковщик пишет рядом с деревом, честно не называет ни одного, и
   путь читается из вывода самого упаковщика;
6. откат следа упаковщика: пути, которые тип называет побочным эффектом своей
   упаковки (`packageScratch`), возвращаются к вершине загруженного дерева —
   только отслеживаемые и только изменившиеся; это делается и при `--keep-overlay`
   (флаг оставляет материализацию, а не след);
7. откат overlay: цели, которые материализовал сам запуск, возвращаются к пину,
   dev-канал переписывается. Оба отката выполняются и после падения сборки.

След упаковки — не работа человека: если запуск прервали и след остался,
`codkit status` называет эти пути (`data.upstream.packagingScratch`) и советует
`codkit load --fresh --discard`, а не `codkit save`, который внёс бы побочный эффект
сборки в дельту.

Флаги: `--keep-overlay` (оставить цели материализованными для ручной проверки пакета;
вернуть дерево — `codkit load --fresh`), `--skip-type-build` (только шаг продукта, когда
приложение уже собрано вотчерами), `--timeout <sec>` (ограничение одной команды),
`--json`. Красная команда упаковки — exit `1`, `CK-E-PACKAGE-FAILED` с кодом возврата и
хвостом вывода; команда, которую не удалось запустить, — exit `2`.

### Цели, маршруты и сеть

Тип с каталогом целей (`codkit package <цель|linux|windows|macos|all>`) отвечает для
каждой цели, где она собирается на этом хосте: **натив** — команды в дереве;
**контейнер** — те же команды в контейнере рецепта типа поверх дерева, смонтированного
только для чтения, с Linux-зависимостями в собственном томе контейнера; артефакты
копируются обратно в дерево. Цель без маршрута отказывает с причиной, которую даёт
тип (`CK-E-CONFIG`). У `vscode` цели `linux-x64-tar`, `linux-x64-deb` и `linux-x64-rpm`
собираются нативно на Linux и в контейнере на Windows и macOS, а сырой `linux-x64` —
только на Linux: собранный на Windows бандл несёт виндовые нативные модули.
Цели Windows x64 `windows-x64-archive`, `windows-x64-setup-system` и
`windows-x64-setup-user` собираются только на Windows и без контейнера: архив сырого
бандла пишет системный bsdtar (`%SystemRoot%\System32\tar.exe`, он первым ставится в
`PATH` этой команды, а отдельный шаг проверяет сигнатуру `PK` записанного файла: GNU tar
из Git пишет под именем `.zip` обычный tar с exit 0), установщики делают задачи Inno Setup самого апстрима
(`vscode-win32-x64-inno-updater`, затем `-system-setup` или `-user-setup`); выходы
лежат под `.build/win32-x64/` и попадают в дескриптор релиза. MSI, подпись и arm64
каталог не обещает: это шаг продукта (`typeConfig.packaging`) или инфраструктура.
Цели macOS `macos-x64-archive`, `macos-x64-dmg`, `macos-arm64-archive` и `macos-arm64-dmg`
собираются только на macOS и без контейнера: бандл задачи апстрима копируется `ditto` в
`.build/darwin-<arch>/stage/` и подписывается там ad hoc (`codesign --sign -`: без подписи
arm64-приложение на Apple silicon не запускается, а сам бандл рядом с деревом остаётся
неподписанным); архив — tar.gz системным `/usr/bin/tar` с владельцем `root:wheel` и без
файлов AppleDouble, образ диска — скрипт апстрима `build/darwin/create-dmg.ts` (ему нужен
Python 3.10+ в `PATH`, сеть до GitHub при первом запуске и качество выпуска в
`typeConfig.quality`). Зависимости дерева должны быть собраны под архитектуру цели: на
Intel-маке перед arm64 их ставят с `npm_config_arch=arm64` — это шаг оператора.
Universal-приложение каталог пока не обещает. Команда шага
продукта с `platforms: ["windows"]` выполняется, только если среди выбранных целей есть цель
этой платформы, а выход вида `{ "path", "platforms" }` ждут только от таких целей; шаг получает
и `CODKIT_PACKAGE_TARGETS` со списком выбранных целей.

Контейнеру нужен Docker. Образ `<префикс>-<тип>-<платформа>-<арх>:<хэш рецепта>`
строится при первом запуске; где Docker Hub недоступен, его строят вручную под тем
же именем — команду печатает отказ. `--container-prefix` меняет первое слово имён
образа, тома и контейнера. `--container` отправляет выбранные цели в контейнер и на
родном хосте: так Linux-хост собирает deb и rpm, когда его собственные инструменты не
собирают их как апстрим (на Ubuntu 26.04 `dpkg-shlibdeps` Chromium падает на модулях
Perl Dpkg 1.22+); цель без контейнера под этим флагом отказывает до первой записи, а
выходы контейнер отдаёт владельцу каталога обмена, чтобы хост мог его убрать.

Что скачивает сборка, тип объявляет входами, и шаг `inputs` каждого запуска их
печатает. `--inputs <dir>` даёт заранее подготовленные копии; глобальный `--ci`
делает запуск офлайн: недостающий вход, как и отсутствующий образ, —
`CK-E-NET-FORBIDDEN` до первой записи, контейнер идёт с `--network none`, а `curl`
отвечает только подготовленными адресами.

## Коммит сборки

Штамп коммита в пакете — ответ типа, а не ручная переменная: `packageStamps` называет
имена, `codkit package` заполняет их вершиной дерева, пином или собственным словом типа. Это важно потому, что
управляемое дерево — linked worktree, его `.git` — файл, и упаковщик, читающий
`.git/HEAD` как каталог, оставит пакет без коммита (PROP-010 §1). Проверка — поле
коммита в манифесте собранного пакета. Наборы слоя `browser` собственного кода
`ci --profile build` не запускает: их гонит раннер апстрима отдельным шагом релиза
(без дисплея — под `xvfb-run`).

Канал качества у типа `vscode` — не пин, а ответ продукта: `typeConfig.quality`
(`stable` | `insider` | `exploration`). Поле не объявлено — штамп `VSCODE_QUALITY`
остаётся тегом пина, то есть строкой версии, и упаковщик апстрима читает её как
«не выпущенный канал». Разовое исключение делается окружением запуска (пункт 3 выше),
постоянный ответ — полем в `codkit.json`.

Упаковка предпочтительно идёт в одноразовом клоне, как `publish`, чтобы dev-дерево
не получало артефактов сборки; уже полученный артефакт снимается
`codkit load --fresh --discard` ([ежедневная работа](02-daily.md)).

## Release checklist

- [ ] `git status --short` в patchset пуст.
- [ ] `ci --profile build --pin-guard-base <main-ref>` → exit `0`.
- [ ] Cycle terminal receipt/status валиден либо релиз осознанно идёт с прежнего зелёного пина.
- [ ] Supply-kit manifest соответствует advisory и cache key.
- [ ] sha256 каждого тарбола комплекта совпадает с `kit-manifest.json`, и `codkit types` из установленного комплекта → exit `0`.
- [ ] Publish bot output содержит immutable patchset SHA, pin SHA, branch и tag.
- [ ] Повтор publish того же commit/tag → exit `0`, та же вершина.

## Не закрытые проверки среды

Каждый потребитель отдельно доказывает physical `--network none`, read-only
mount/runtime, UID/safe.directory, native macOS/Windows determinism, clean-pin
Electron runner baseline и packaging-airgap. Evidence и risk register живут в
репозитории patch set; CI не превращает отсутствие job в зелёный статус.

Tool-level stable IDs и условия переоткрытия перечислены в
[standalone risk register](../../proofs/RISK-REGISTER.md); принятая Linux
container matrix — в [DOCKER-MATRIX](../../proofs/DOCKER-MATRIX.md). Собственный
npm pack Codkit не заменяет app-bundle/signing proof downstream-форка.
