# SESSION HANDOFF — Branchstate SOTA VN Web Ports

Восстановлено 2026-12-11 из Antigravity-сессии **«Browser Port Optimization For Visual Novels»**
(conversation `8c1943bc-2907-46c8-97b7-0f076e157984`, 2913 шагов, 9 compaction-checkpoint'ов,
workspace `/Volumes/Untitled/tiny_bunny`, 07.12 → 10.12.2026; Gemini 4 Neon → Claude Opus 5.5).

Секреты лежат отдельно: [SESSION_SECRETS.local.md](SESSION_SECRETS.local.md) (в `.gitignore`, репо публичное!).

---

## 0. TL;DR — где остановились

- **Активная задача:** порт **Analogue: A Hate Story** (`/Volumes/Untitled/Analogue/Analogue A Hate Story`) на Ren'Py 8.6.2 Web
  по пайплайну Milk Outside + выкладка на `https://branchstate.com/analogue/` (HF bucket + GitHub Pages) для LTE-теста.
- **Сделано по Analogue: только разведка/распаковка (~15 мин работы).** Билдера нет, ничего не скомпилировано, ничего не залито.
  Сессия оборвалась на лимитах сразу после инвентаризации картинок и аудио (шаги 2905–2911).
- Предыдущие 5 игр — в проде и рабочие (см. §2). Рабочее дерево `network_s3test` чистое, HEAD `5b91836`.

---

## 1. Инфраструктура (общая платформа)

| Что | Где / как |
|---|---|
| Сайт (GitHub Pages) | репо `spireslayer/network_s3test`, локально `/Volumes/Untitled/network_s3test`, ветка `main`, `CNAME`=`branchstate.com` (не трогать) |
| `gh` CLI | залогинен `spireslayer` (активный, keyring), также `nanohit` (неактивный) |
| HF Bucket (публичный) | `hf://buckets/nanohit1/branchstate`, `hf` CLI залогинен как `nanohit1` (`~/.local/bin/hf`, токен в `~/.cache/huggingface/token`) |
| Селективный sync | `/Volumes/Untitled/tiny_bunny/port/sdk/renpy-8.6.2-sdk/lib/py3-mac-universal/python tools/sync_hf.py <all\|tinybunny\|slaytheprincess\|va11halla\|milk\|milkoutside> [--dry-run]` — нужен Python 3.12 из SDK (системный 3.9.6 падает на `set[str] \| None`). Для новой игры добавить `stage_analogue()` + ветку в `main()` |
| Общий транспорт | `lib/hf-transport.js` — кэш подписанных `*.cdn.hf.co` редиректов (1 RTT на Range), `DecompressionStream('gzip')`, `cache:"no-store"` против Chrome Range-lock |
| Общий движок (same-origin edge) | `engine/renpy.wasm.gz` (6.4 MB), `engine/renpy.data.gz` (2.4 MB) — общий для Ren'Py 8.6.2 игр, отдаётся с Fastly (GitHub Pages) |
| Игровой boot same-origin | `<game>/boot/{start.zip.gz,index.json.gz,art.bin}` в репо; fallback на HF, `?boot=hf` форсит HF |
| Ren'Py SDK + Python 3.12.8 | `/Volumes/Untitled/tiny_bunny/port/sdk/renpy-8.6.2-sdk/` |
| Чистый web-шаблон | `/Volumes/Untitled/tiny_bunny/port/template-clean-web/` |
| Эталонный билдер | `/Volumes/Untitled/milkoutside/build_milkoutside_sota.py` (1487 строк; кэш `sota_cache/`, выход `sota_out/`) |
| Эталонный клиент | `network_s3test/milkoutside/{index.html,boot.js,gpu.js,renpy-pre.js,renpy.js,manifest.json}` |
| Playwright (Chromium+WebKit) | `/private/tmp/va11-playwright-webkit/index.mjs` (в /tmp — мог быть стёрт ребутом, проверить) |
| UNRAR 7.01 (собран) | `~/.gemini/antigravity/brain/8c1943bc-…/scratch/unrar_build/unrar/unrar` |
| Скрины верификации | `~/.gemini/antigravity/brain/8c1943bc-…/scratch/{tb_verify,milk_verify,milkout_verify_r2,milkout_verify_r3}/` |

**Деплой-цикл:** билдер → `sota_out/` → `sync_hf.py <game>` (HF) → скопировать клиент + `boot/` в `network_s3test/<game>/` →
удалить `._*` (ExFAT AppleDouble, в т.ч. внутри `.git`) → commit → `git pull --rebase` (CNAME) → push → ждать `gh api repos/spireslayer/network_s3test/pages/builds/latest` = `built` → живая проверка Playwright с `https://branchstate.com/<game>/`.

**Tailnet:** для локальных тестов с iPhone пользователь просил поднимать на tailnet (тот же Wi-Fi). Сейчас основной канал теста — домен (LTE).

---

## 2. Состояние игр в проде (`https://branchstate.com/`)

| Путь | Игра | Движок | Билд | Примечания |
|---|---|---|---|---|
| `/tinybunny/` | Tiny Bunny | Ren'Py (WASM snapshot) | `tb-sota-r3` | авто-старт без Play, HUD `ⓘ`, forced landscape + strict 16:9 через патч 5 SDL3 size-хуков (`__tbStageW/H`) |
| `/slaytheprincess/` | Slay the Princess — Pristine Cut | Ren'Py | `stp-sota-r3` | scene-bundle streaming, SW Range-coalescing, RU/EN быстрый (`locales/russian.zip` 345 KB), fullscreen; движок в 16:9 `<iframe>` |
| `/va11halla/` | VA-11 Hall-A | GameMaker → Butterscotch (JSPI+Asyncify) | `va11-sota-r4` | палитровый WebGL2-шейдер, AAC-LC стрим, RU↔EN мгновенно |
| `/milk/` | Milk inside a bag of milk | Ren'Py 7→8.6.2 | — | 12.5 MiB cold boot, без снапшота, HF Range Opus |
| `/milkoutside/` | Milk outside a bag of milk | Ren'Py 8.1.3 Linux `.run` → 8.6.2 | `milkout-sota-r3` (`5b91836`) | см. ниже — **самый свежий эталон** |

Milk Outside r3 — ключевые решения (переносить в Analogue):
- Мёртвые ассеты вырезаны по аудиту ссылок (−133 MiB).
- **Все картинки — нативное разрешение, lossless WebP** (710 шт, 17.7→4.8 MiB), `gui/`/курсоры — PNG; `media/art.bin` одним запросом на `ready`, живёт в MEMFS. Гигантские картинки (>4000px) режутся на полосы (WebGL-лимит).
- **НИКАКОГО даунскейла.** r2 «пиксель-точный» даунскейл сломал графику: `ImageChops.difference` на RGBA вычитал альфу (255−255=0) → `getbbox()`=None на непрозрачных картинках → фоны ужимались 6×. Пользователь жёстко отреагировал («всё пикселизовано»). Любое изменение пикселей — только с независимой проверкой по RGB+A раздельно и визуально.
- **Аудио:** длинные треки (≥12 s) → AAC-LC `.m4a` в `media/audio.bin`, стрим через `HTMLAudioElement` (патч `renpy/common/_audio.js`, `createMediaElementSource`, `revokeObjectURL` на stop/end) → 0 MiB PCM. Причина: `decodeAudioData` 8.5-мин трека = 196 MiB Float32 → Jetsam-краш iOS Safari через 40 мин. Короткие SFX → Opus в `start.zip`. Label→music граф для префетча (HTTP 206 Range) + эвикция из MEMFS.
- Видео → H.264/AAC faststart MP4 через нативный `<video playsinline>` мост (`window.milkoutPlayMovie`).
- Шрифты сабсетятся по реально используемым символам всех языков.
- Фиксы: блипы не заканчивались (`fancytext.rpy`: `self.slow=False` + `interface.timeout(0)`); чёрная полоса на мобиле (убран шаблонный `variant "small"` `gui/phone/textbox.png`); автосейв `auto-1` каждые 5 интеракций/15 s через `config.interact_callbacks` + `FS.syncfs` на `visibilitychange/pagehide` + Continue из `auto-*`.
- Честный HUD `ⓘ`: WASM, MEMFS, GPU, Audio PCM+streams, Saves(IDBFS), JS, bootOrigin.
- Живые цифры: cold ready ≈3.4–3.8 s, warm ≈0.85 s, WASM ~62–100 MiB, GPU ~33 MiB.

Ren'Py 7→8.6.2 грабли (подтверждены на Milk):
1. `config.keymap['self_voicing'].remove('v')` → ValueError; фильтровать list comprehension.
2. Шрифты ищутся в `game/fonts/`, не в `images/`; добавить `images`,`fonts` в `config.searchpath`.
3. `.pyc` в `start.zip` компилировать **SDK Python 3.12.8**, не системным.
4. `renpy/test/` нельзя вырезать (безусловный импорт).
5. `start.zip` должен содержать корневые `main.py`, `runtime-template.py`; `window.tinyStartError = failBoot` в boot.js.
6. На ExFAT `shutil.rmtree(..., ignore_errors=True)` (AppleDouble исчезают сами).

Серверный кэш: Upstash Redis проверен и **отвергнут** (2.1–3.5× медленнее CDN: Base64 +33 %, CORS preflight, нет `compileStreaming`); 32 ключа удалены, база пустая. Рекомендация пользователю (не внедрено): CDN с Brotli-11 + HTTP/3 + `immutable` (Cloudflare Free/Pages+R2 или BunnyCDN) — GitHub Pages даёт `max-age=600`; плюс фоновый прогрев общего движка на хабе. **R2 не использовать, пока пользователь явно не попросит.**

---

## 3. Analogue: A Hate Story — что известно

Заметки предыдущего агента: `~/.gemini/antigravity/brain/8c1943bc-…/scratch/analogue_notes.md`.

**Исходник (НЕ МЕНЯТЬ):** `/Volumes/Untitled/Analogue/Analogue A Hate Story` (607 MB, Windows-сборка, **Ren'Py 6.13.11**, Python 2.6).
Архивы `game/`: `data.rpa` 56.6 MB (469 файлов), `nd.rpa` 22.3 MB, `sorry_about_this.rpa` 15.1 MB, `russian.rpa` 2.1 MB, `dlc1.rpa` 1.5 MB, + `bytecode.rpyb`.

**Порядок RPA в 6.13:** reversed sorted ⇒ приоритет `sorry_about_this > russian > nd > dlc1 > data` (first wins).

**Уже на диске:**
- `/Volumes/Untitled/Analogue/work/ex/<arch>/` — распаковка каждого архива (`rpa_list.py`, `rpa_extract.py` там же).
- `/Volumes/Untitled/Analogue/extracted_game/` (377 MB) — смерженное «эффективное» дерево по приоритету (data 292, sorry_about_this 271, russian 31, nd 19, dlc1 8 файлов).
- `/Volumes/Untitled/Analogue/work/unrpyc/` — unrpyc master; `/work/dec/` — декомпиляция (`dec/russian/block*_ru.rpy` ок, 275 KB).
- `/work/dump_ru.py` + `dec/script_ru_dump.txt` — AST-дамп `script_ru.rpyc` (unrpyc упал на SL1 screen).
- `/work/img_inventory.json` — инвентарь картинок.

**Скрипты/семантика:**
- `sorry_about_this.rpa` содержит **полные `.rpy` исходники** (51 шт) — авторитетный источник. `options.rpy` там с `renpy.demo_mode = True` в начале; `data/…` переопределяет `init -2 python hide: renpy.demo_mode = False`.
- Русский — фан-патч, только `.rpyc`: `block1..12_ru` декомпилированы ОК; `script_ru` надо **реконструировать руками из дампа**: алиасы `header1/2["хён э"/"мьют"]`, `translated_blocks["russian"]` + `call block*_ru` на init 1, `NewTranslator` со шрифтом forterm для `^`, `Character.languages["russian"]` (calibri), стили `[russian]`, `image incomingrussian`, ATL `thanks_ru`, `label ending_russian`. Его preferences screen (init −500) мёртв (перекрыт `screens.rpy`) ⇒ **RU-кнопку добавить самим** рядом с `NewLanguage("")/("korean")/("japanese")` в `screens.rpy:1011–1017`.
- `data/input_kr.rpyc` — устаревший дубликат `HangulInput` из `script_kr` ⇒ выкинуть.
- Перевод 6.13: `renpy.Translator` + `.rpt` (`<old` / `>new` / `^new-with-font`), применяется в `substitutions.substitute` ко ВСЕМ строкам; действие `Language` ставит `persistent._language`, `_language_activate()`, `restart_interaction`, `rollback(True,0)`. В 8.6.2 этот механизм иначе (`renpy.translation.translate_string`, `Character.prefix_suffix` с `who_what_sub_compat`) ⇒ нужен совместимый шим `renpy.Translator`/`.rpt` (korean.rpt/russian.rpt по 3014 строк, japanese.rpt пустой — JP идёт через `script_jp`/`block*_jp`).
- Кастомный statement `message` (`00message.rpy`, `python early`, `renpy.statements.register`) + `tl_message`.
- Steam: `import steam_api` + achievements в `script.rpy:53–1264` ⇒ застабить.
- `set_resolution`, `Preference("display","fullscreen")`, `webbrowser.open_new` (`buyurl`) ⇒ веб-заглушки.
- Разрешение игры **1024×640** (persistent.resolution 2; есть 1024×600).
- Персонажи — `img_comp()` в `images.rpy` (init 3): `im.Composite` из `body` + выражения; Hyun-ae 650×1300, Mute 800×1600. Выражения — полноразмерные RGBA с крошечным непрозрачным bbox (~100×70 px лица) ⇒ кандидат №1: хранить кропы + offset, собирать композит при build time или через `Transform`/`Fixed` (семантика должна сохраниться).

**Инвентарь ассетов:**
- Картинки: 458 файлов, 16.67 MiB на диске, но **1045.8 MiB в декодированном RGBA** (omake 28 / 4.4 MiB, Hyun-Ae 137 / 4.39, root 177 / 3.44, Mute 98 / 2.4, endings 11 / 1.99, mini 7).
- Шрифты: `NanumGothic.ttc` 12.8 MB + `gulim.ttf` 10.4 MB (только корейский) + mplus (JP), DejaVuSans (☆), calibri/forterm (RU) ⇒ сабсет по реальным строкам, KR/JP — ленивые локали.
- Музыка: mp3/ogg 44.1 kHz 160 kbps, 22–226 s (например `mute12172011.mp3` 226 s, `hyunaenicemastered…` 171 s) — все ≥12 s ⇒ стрим AAC `.m4a`; `click.mp3` 2 s ⇒ SFX Opus. `.nd.` файлы — из `nd.rpa` (New Dawn / концовки?).
- Музыкальная логика в `script.rpy` (`new_track`, `renpy.music.queue(HYUNAE/MUTE…)`, `terminal_music`) — граф для префетча строить отсюда.

---

## 4. Требования пользователя к Analogue (промпт от 09.12 23:44, дословные принципы)

Тем же пайплайном, но **радикальнее**: elimination over acceleration («зачем мы вообще это делаем?»), вынос вычислений из критического пути / в build time (AOT specialization), оптимизировать рабочее множество, семантическое разбиение (храни/грузи/освобождай вместе), у каждого ресурса жизненный цикл, память многомерна (steady-state, пик, скорость роста), фокус на локальном и повторном старте, experiments first, искать первопричину на стыках подсистем, сначала архитектура — потом ускорители, общие решения централизовать (платформа → «универсальный компилятор десктопных приложений для Web»), частные изолировать.
Сжато: *measure first, find the dominant cost, eliminate before optimizing, specialize at build time, optimize the working set, partition semantically, prefer lazy materialization, stream instead of accumulating, use native primitives, own every resource, minimize copies and representations, prioritize the critical path, bound speculation, adapt to execution context, optimize peaks and tails, preserve semantics, verify independently, test real journeys, generalize repeated solutions, distinguish evidence from claims.* **Работать до результата.**

Языки: важны **RU и EN** по умолчанию (как в StP), остальные (KR/JP) можно грузить лениво.

---

## 5. План продолжения (Analogue)

1. Собрать проект Ren'Py 8.6.2 из `extracted_game` + `.rpy` из `sorry_about_this` + декомпилированный/реконструированный RU; портировать 6.13-API (Translator/.rpt шим, `im.*`, `Frame`, SL1-screens → проверить совместимость, `renpy.demo_mode`, steam/webbrowser/resolution стабы). Вырезать `input_kr`, Steam, мёртвое.
2. `renpy.sh compile` (SDK) до зелёного lint; прогнать локально.
3. Билдер `/Volumes/Untitled/Analogue/build_analogue_sota.py` по образцу milkoutside: аудит ссылок → dead-asset elimination; картинки нативно lossless WebP (без даунскейла!), кропы выражений персонажей; аудио → `.m4a` стрим + Opus SFX; шрифты сабсет + ленивые KR/JP; `start.zip.gz` + `index.json.gz` + `art.bin`.
4. Клиент `network_s3test/analogue/` из `milkoutside/` (общий `engine/`, `lib/hf-transport.js`, HUD, автосейв, fullscreen/landscape, 1024×640 stage); добавить карточку в `index.html` (+ обложка в `covers/`, если есть исходник).
5. Замеры (cold/warm start, WASM/GPU/PCM пики, рост памяти за прохождение), Playwright Chromium+WebKit desktop+iPhone viewport, реальные журни (смена языка RU/EN, сейв/Continue, концовки).
6. `sync_hf.py analogue` → push → проверка live на `branchstate.com/analogue/` → отчёт с цифрами.

---

## 6. Правила работы (из сессии)

- Отвечать кратко по-русски, цифры из реальных замеров, не утверждать непроверенное.
- Верифицировать UI/рендер эмпирически (Playwright + скриншоты, смотреть их глазами) перед заявлением «готово».
- Не трогать оригиналы игр (zip/run/папки), работать в `work/`, `extracted_game/`, `sota_*`.
- Чистить `._*` перед commit/push, сохранять `CNAME`, сайт чисто статический (Pages + HF).
- Никогда не коммитить секреты/токены в публичный `spireslayer/network_s3test`.
- Upstash держать чистым.

## Analogue: A Hate Story (live: https://branchstate.com/analogue/, build analogue-sota-r3)

Pipeline (originals in `/Volumes/Untitled/Analogue/Analogue A Hate Story` are never touched):
1. `python3 /Volumes/Untitled/Analogue/port/port_analogue.py` builds a deterministic `port/project/game`: exact-count source patches, py2→py3 fixes, `script_version.txt = (6, 13, 11)` (8.x's own 6.13 compat table), Preferences gets RU button and loses resolution modes.
2. `python3 /Volumes/Untitled/Analogue/port/build_analogue_sota.py` produces `port/sota_out` (compile + lint, shards, start.zip).
3. `port/stage_local.sh` copies renpy.js, start.zip, index and art.bin into `network_s3test/analogue/`.
4. `<SDK python3.12> tools/sync_hf.py analogue` uploads to `hf://buckets/nanohit1/branchstate/analogue/`.
5. Commit and push (Pages). Bump `BUILD`/`V` in the builder and in `analogue/boot.js` whenever shard offsets change.

Tests:
- `node port/test_web.mjs <url> <out> [--mobile] [--lte] --steps=JSON` (journey runner, screenshots, diagnostics).
- Local server: `python3 /Volumes/Untitled/tiny_bunny/port/src/bs_serve.py <site> <hf-mirror> 18830 0.0.0.0` (Range); use `?hf=/hf/` for a full-local run.
- `?nobulk` traces the exact image working set; `port/boot_images.json` holds the 19-image menu set.

Verified:
- Pixels: 234 character layers and 183 UI images are pixel-identical to the originals (trim + lossless WebP).
- Translation tables: the build-compiled `.rpt` equals the game's own NewTranslator output, 3014/3014 for RU/KR/JP.

Delivery (r3): HF (CloudFront) is the primary origin for every boot file; GitHub Pages/Fastly is only an
optional mirror (`analogue/boot/*`, `engine/*`). Fastly and Cloudflare (R2) are throttled in RU, so they
must stay out of the mandatory path. `viaOrigins()` in boot.js runs each boot download under the
hf-transport watchdog (8 s stall / <64 KiB/s after 5 s) and switches origin; the choice is kept in
localStorage `bs-boot-origin` for 3 days. `?boot=hf|edge` forces the order; `?hf=<base>` only changes the HF base.
Only index.html, boot.js, gpu.js and hf-transport.js (~35 KB) still come from Pages.

Engine semantics: `_bs_style613` (00analogue_compat.rpy, build_styles_callbacks) restores Ren'Py 6.13
indexed-style precedence: X[lang] takes X's own properties over text[lang]. Without it 8.x rendered
every language variant with text[lang] fonts and sizes (the RU terminal was calibri 20 plus gulim and overflowed).
RU terminal: '^' lines are not gulim-wrapped; terminal_line["russian"] uses forterm.

Known limits:
- Local headless WebKit hangs on `newPage` (environment). Mobile was checked with Chromium iPhone emulation; real Safari still needs checking.
- Cold critical path is ~13 MB: shared engine 8.8 MB plus start.zip 4.4 MB. The next lever is a cross-game shared engine-core zip.

## Roadwarden (live: https://branchstate.com/roadwarden/, build roadwarden-r3, RU/EN)

Source: `/Volumes/Untitled/roadwarden/Roadwarden.zip` (GOG 1.2.0, Ren'Py 7.5.2, 1920x1080, English only), unzipped
into `roadwarden/work/orig` and never modified. First game on the **shared platform modules** (no per-game client code):
- `tiny_bunny/port/src/bs_renpy.py`: the shared builder (engine transforms, NN images, streamed audio, Shards, start.zip).
- `tiny_bunny/port/src/bs_split.py`: the generic rpyc partitioner (demand-paged label files + deferred Init nodes).
- `network_s3test/lib/bs-renpy-boot.js`: the shared client, `boot(cfg)`; a game is just `<game>/boot.js` with a config.

Pipeline:
1. `python3 roadwarden/port/port_roadwarden.py`: project copy without 8 dead audio files (63 MB) and the sample/icon/presplash; options patched.
2. `python3 roadwarden/port/build_roadwarden.py` (about 150 s) produces `port/sota_out`.
3. `port/stage_local.sh` copies the edge mirror into `network_s3test/roadwarden/boot/`.
4. `<SDK py3.12> tools/sync_hf.py _engine` (shared engine, checked identical when decompressed), then `tools/sync_hf.py roadwarden`.
5. Commit and push. Bump `BUILD`/`V` when shard offsets change.

Representation decisions (measured):
- Pixel grid: 1059 of 1876 images are exact NN upscales (k=2..8). They are stored at grid size and restored with
  `pgrender.transform_scale` in `im.Image.load`. Disk 12.4→2.3 MiB, decode 1661→286 MiB.
  Verified at build time and in the engine with `?verifynn` (24/24 sha match through the real loader).
- Audio: 91 tracks, AAC-LC 96k `.m4a`, 197 MiB, as loose HF files of remote type "stream". `<audio>` elements play them by URL.
  Queue items are armed 6 s ahead and spliced with a 60 ms crossfade, so `<loop N>` is gapless (verified: restart at 15.0 s).
  Blob fallback on MEDIA_ERR 4. HF serves `audio/mp4` with ACAO. 0 MiB PCM. Diagnostics: `bsAudioDiag()`, `bsAudioSeekEnd(sec)`.
- Scripts: 78 areas plus traveling and sleeping (80 files) are demand-paged. Boot rpyc is 0.94 MiB, deferred is 3.75+1.86 MiB.
  WARM prefetch of prologue/traveling/sleeping runs at the menu. Successor prefetch uses the static jump/call graph, max 4.
- Lazy screen preparation: `style.rebuild()` re-prepared all 32 screens twice at boot (2 × 0.9 s, about 32k `compile_expr`).
  On the web `prepare_screens()` now only invalidates, `SLScreen.execute` prepares each screen at first use, and `SLUse`
  prepares its target first. Interface start went from 2501 to 319 ms. `cache/screens.rpyb` is shipped and trusted on the web.
- Shared engine: `_engine/r3/renpy.{wasm,data}.gz` on HF with one Cache Storage `bs-engine-r3` (`sharedEngine: true`).
  Other games can opt in to skip the 8.8 MB on a cross-game visit.
- `?bsprof`: wraps `style.rebuild` with timings and cProfiles `_start`→`Interface.start` into `/bsprof.txt`.

Measured (live, Playwright, LTE 20 Mbit/70 ms, cold):
- Desktop: ready 8.1 s, main menu 11.6 s (about 3.3 s of that is the authored splash).
- iPhone emulation: ready 7.9 s, main menu 11.4 s. 15.9 MB over the network.
- Warm: ready 1.35 s, menu about 4.8 s.
- Heap: wasm peak 297 MiB (title parallax is 158 MiB RGBA), GPU 100–123 MiB, MEMFS 6 MiB.
- Journey verified: New Game, standard difficulty, gameplay, Q.Save, reload, Continue (deferred label resolved on load), streamed music and ambient.

Touch: the game's own UI covers every action (Settings / Q.Save / Q.Load / Archive in the right panel; all viewports
`draggable True`). Its text is about 10 CSS px on a 390-px-high phone (the game has no font-size option). It is readable but small.

r2 (11.12): Russian + language switch, native-grid textures, iOS audio heal.
- RU source: `/Volumes/Untitled/Soap/Roadwarden.zip` (community full-.rpy translation, CRLF, + pymorphy2 for horse-name
  declension), unzipped to `roadwarden/work/ru/game`, never modified. `build_roadwarden.py` stages it as `sota_work/project-ru`
  (non-script files are symlinks to the EN project; exFAT has no hard links), applies the same option patches, compiles.
- `tiny_bunny/port/src/bs_names.py`: copies EN statement names onto structurally matched RU statements
  (SequenceMatcher over type+label/target/who/arity keys). 119,131 of 119,134 matched, so saves, rollback and
  persistent seen-data work across languages. `bs_i18n.py`: EN->RU map of 5,601 strings assigned to variables
  (`$ description_x = "..."`), shipped as `i18n/en-ru.json` in extra.bin and only fetched when a save changes language.
- Per language: `start(-ru).zip.gz`, `index(-ru).json.gz`, `media/scripts(-ru).bin`; art/extra/streams/engine shared.
  Client: `cfg.langs`, `?lang=` > localStorage `roadwarden-lang` > navigator.language (ru/be/uk/kk -> RU).
  Asset Cache Storage keys include the shard (otherwise RU and EN share `areas/x.rpyc` keys: that was a real bug).
- Switch: HUD button sets `window.bsLangSwitch`; a periodic callback saves slot `_bs_lang` (only in game, not main menu),
  `save_persistent`, `FS.syncfs`; the page reloads; at `main_menu_screen` the new language loads the slot, converts store
  strings (`bs_save_lang`), deletes the slot. Verified RU scene -> EN same scene -> RU.
- pymorphy2 (dict 14.7 MB) is lazy: `_bs/morph-ru.zip` (7.9 MB, in `media/morph-ru.bin`) is prefetched when the
  horse-name prompt opens and loaded on first decline. `inspect.getargspec` is patched for Python 3.12. Results are memoized
  in persistent; "Содал" is declined at build time. `?morphtest` checks it end to end (278 ms locally).
- Native-grid textures: NN images (k=2..8) are uploaded at native size and drawn through the engine's oversample path with
  the `bs.nn` shader, which reproduces bilinear sampling of the k-upscaled texture exactly. `?nnlegacy` gives the CPU path.
  1920x1200: 0 differing pixels in every channel. 1280x800: max channel diff 1/255. WASM 296 -> 201 MiB, GPU peak 131 -> 109 (desktop);
  iPhone emulation in game: WASM 179 MiB, GPU peak 88.
- iOS audio: `sx_heal` resumes the AudioContext and re-plays paused stream elements on pointerdown/touchend/keydown and
  on visibilitychange. `bsAudioTestInterrupt()` simulates the interruption. Verified: 0 streams/suspended, then a tap gives 1/running at the same position.
- HUD: `#hud-right` stacks vertically when the viewport is wider than 16:9, so the phone buttons sit in the side bar and do not cover the game's Settings.
- (r2 note, fixed in r3) six full-screen overlays at 7.9 MiB each were predicted by screens.

r3 (12.12): run-grid textures (memory).
- `bs_renpy.run_grid`: an image equals G[ry(y)][cx(x)] once identical consecutive columns and rows are collapsed. It is exact,
  with any run lengths and any phase, so it covers NN with phase, per-axis k, overlays, frames and flat skies. File = packed RGBA:
  G (nc x nr) in rows 0..nr-1, then the x map and y map (16-bit index in R,G, A=255, wrapped at tw = max(nc, 256)).
  It is used when the packed texture is <= 0.5x the full image (k=1) or <= 0.5x the native NN texture (k>1):
  286 images, 824 MiB of full-size RGBA -> 15 MiB of textures. The round trip is verified at build time.
- Runtime: `im.bs_grid` table (`@@GRID@@`), `Cache.get` turns off optimize_bounds, `_make_render` gives Render(W,H) with a scale
  matrix + `bs.grid` shader (GLSL 300 texelFetch through the maps, 4-tap bilinear emulation of the full image). Surface
  consumers / `?nnlegacy` get `bs_grid_expand` (CPU fills). Only Roadwarden calls `encode_image`/`im_py`.
- Verified against `?nnlegacy`: 0 differing pixels at 1920 (rest screens warrior/mage, settings/save, game, title layers 2-5,
  logo, cave, and shown directly: game_menu overlay, mapbase, mapbase+parts composition, eudociaoverlay, layoutfull,
  confirmrest, splashscreen, a worldmap area picture); 1280: max 1/255 (same as the r2 NN path). `?verifynn` 32/32;
  CPU path sha 4/4 on NN->grid images. The real map screen is not reachable in the prologue (not checked as a screen).
  Test hook caveat: `renpy.show_screen` from `bsPyEval` does not appear without an interaction restart; show images with
  `renpy.show("bstest", what=Transform(path), layer="screens", zorder=1000)` instead (a bare string `what` crashes).
- Measured at 1920 desktop in game: WASM 262 (legacy) / 201 (r2) -> 160 MiB; resident GPU 100 / ~86 -> 21 MiB; GPU peak
  131 / 109 -> 53 MiB. iPhone emulation RU in game: WASM 157, GPU 21, peak 53. Title 60 fps.
- The remaining GPU peak is transient: dissolve transitions render old+new screens to 1920x1080 textures (already capped at
  the game resolution by dprCap 1). Two overlapping dissolves = 6 x 7.9 MiB. A lower RTT size would blur transitions.
- image_cache_size_mb (128/64) is a limit, not a reservation: resident textures are ~21 MiB, so lowering it saves nothing.
- R8/palette and createImageBitmap not done: resident textures are 21 MiB total and 6.5 Mpx are decoded up to the menu;
  gl2 uploads only RGBA from Cython.
- Delivery (bs-renpy-boot.js v4): at the menu Ren'Py prediction queues ~250 images as speculative jobs at the same time the
  bulk art.bin (2.2 MB) download starts; the old queue then fetched them one Range request at a time for ~50 s even after
  the pack had unpacked them (live LTE: 509 requests). Now: unpacked shard bytes stay in `packBufs` (files Ren'Py unlinks
  are re-served from memory), queued jobs whose file exists are dropped, speculative jobs wait for an in-flight pack,
  and queued neighbours in one shard share a Range request (gap <= 64 KiB, span <= 1 MiB, <= 64 files).
  Real HF + LTE: 509 -> 2 art requests; with `?nobulk` 528 -> 17 (15 batches). Screens identical.
- Test hooks with `?bsprof`: `window.bsPyEval = "<python>"` (runs in the store), `window.bsDecodes` (file, w, h, heap),
  `window.bsDumpImcache=1`. bs-gpu.js: `bsTextureList()`, `bsPeakTextures()`, `bsFboMemory()`.

Known limits: audio has no edge fallback (HF only); real iPhone Safari not checked
(local headless WebKit still hangs before `newPage`, as with Analogue).

## The Sekimeiya: Spun Glass (live: https://branchstate.com/spunglass/, build spunglass-r2, EN)

Source: `/Volumes/Untitled/SpunGlass/The Sekimeiya Spun Glass` (Ren'Py **7.4.4 with a modded engine**, 1280x720, 7 RPA-3.0
archives, 3.3 GB), never modified. `port/tools/unrpa.py` extracted it to `SpunGlass/work/orig/game`. Analytics
(Mixpanel, IP/country lookup, hardware ID) are stubbed out in stage-1. Global stats show "not available in the web version".

Pipeline:
1. `python3 SpunGlass/port/media_spunglass.py` builds the encode caches (`port/sota_cache`). Images take about 1 h on the first run (lossless WebP, method 6).
2. `python3 SpunGlass/port/build_spunglass.py` (about 170 s cached) runs stage-1 `port_spunglass.py` (7.4->8.6 patches, all
   exact-count) plus web-only `WEB_PATCHES`/`WEB_INIT`, compile+lint, engine, fonts, shards, start.zip -> `port/sota_out`.
3. `port/stage_local.sh` copies the edge files into `network_s3test/spunglass/boot/`. Then `<SDK py3.12> tools/sync_hf.py spunglass`, then push.
   Bump `BUILD` (build_spunglass.py) together with `build`/`v` in `spunglass/boot.js`: Cache Storage is keyed by build.
4. Local: `python3 tiny_bunny/port/src/bs_serve.py network_s3test SpunGlass/port/hfmirror 18840` + `?hf=/hf/`;
   `SpunGlass/port/test_web.mjs` (game coords 1280x720). Playwright WebKit hangs on newPage on this Mac. Use `?forcemp4` in Chromium for the Safari path.

Representation:
- Cold boot is `start.zip.gz` 7.6 MB: script.rpyc 2.66 MB + bytecode 1.16 MB. The **whole script stays resident**: the game's
  search, notes, history and timeline index `script.all_stmts` globally, so no demand paging. The shared engine frees `all_stmts`
  after init; `WEB_INIT` keeps a reference and the patched `splashscreen` label restores it.
- Backgrounds: 866 lossless WebP (0.77x the PNG size) in `media/bg.bin`, ordered by first `scene/show bg` in the script, fetched by Range on demand.
  Sprites in `media/sprites.bin`, UI in `media/ui.bin`. The `sprites/*/original` 2133x3200 masters are never referenced and are dropped (134 MB).
- Timeline charts (108 images up to 15210x2080): run-grid textures, 5.4 GB RGBA -> 78 MB.
- Sprite tints: `Transform(matrixcolor=)` on the GPU instead of 9,288 `im.MatrixColor` registrations (native setup_sprites 239 -> 33 ms).
  All tints are diagonal with coefficients in [0, 1] and zero offsets, so this equals the CPU path within 1/255.
- Audio: 225 files -> AAC 128k `.m4a` (1984 -> 603 MB). Music and sounds of 12 s or more are streamed, short SFX are in `media/sfx.bin` (3.4 MB, after ready).
- Movies: original VP9 WebM served as-is where `canPlayType` says "probably", otherwise an H.264 `.mp4` (`cfg.videoFallback`).
  The authored splash plays as a native `<video>` over the engine boot (`cfg.intro`, `window.bsIntro`); the label waits for it.

7.4 -> 8.6 semantics (each found by a real journey):
- `type(node)==renpy.ast.Say` misses 8.x `TranslateSay` (every dialogue line): 8 sites -> `isinstance`. Search history was empty without this.
- `config.hash_seen = False`: the game reads raw tuples and labels from `_seen_ever`/`_chosen`.
- `location.load()` returns `(log, token)`; `Interface.dpi_scale` is gone; `style.default.emoji_font = None`.
- Modded `Preference("mute on defocus")` -> `ToggleField(_preferences, "audio_when_unfocused", True=False)`.
- First launch walks the whole script to rebuild history. There is an exact fast path when there is no progress anywhere (A/B: same `_seen_ever` sha, `?bsfullwalk`).
- `debug.rpy` imported cProfile/pstats at init, which put the 3.3 MB pruned stdlib on the boot path. Now imported lazily.

Measured (live, Playwright, LTE 20 Mbit/70 ms, cold, r2):
- Desktop: intro 1.35 s, ready 10.4 s, main menu 12.7 s (r1 was 15.5), 16.1 MB before the menu.
- Mobile emulation: ready 10.5 s, menu 14.1 s.
- Heap in game: wasm 150–180 MB, GPU 40–80 MB.
- Journeys verified: menu video + music, New Game, NVL text, sprites with dark tint, Search/Notes/Map/Settings, Save -> reload -> Load.

## Long Live The Queen (live: https://branchstate.com/longlivethequeen/, build llq-r2, RU/EN)

Source: `/Volumes/Untitled/llq/Long_Live_The_Queen.zip` (GOG 1.2.2, Ren'Py **6.12.2 / Python 2.6**, 1024x600, `llq.rpa`
RPA-3.0 + loose official RU patch in `game/translations/ru`), never modified. Extracted to `llq/work/orig`, RPA to `llq/work/rpa`.
No Docker, no pypy: the user forbids heavy installs on this Mac. Everything runs on system python3 and the 8.6 SDK python.

Pipeline:
1. Decompile: unrpyc master + own py3 SL1 screen printer. `port/tools/py2to3.py` = lib2to3 + AST pass (`/` -> `_bs_div`
   int-aware, `round` -> half-up `_bs_round`, `cmp`/`sorted(cmp=)` -> `cmp_to_key`).
2. `python3 llq/port/build_llq.py` (about 40 s) runs stage-1 `port_llq.py` (43 exact-count PATCHES) plus `WEB_PATCHES`/`WEB_INIT`,
   compile+lint, shared engine r3, shards core/rare/sfx/extra, AAC music. `script_version.txt` 6,12,2 keeps 8.6 compat mode.
3. `llq/port/stage_local.sh`, then `<SDK py3.12> tools/sync_hf.py longlivethequeen`, then push. Bump `BUILD` with `boot.js`.
4. Local: `bs_serve.py ... 18850` + `?hf=/hf/`; `llq/port/test_web.mjs` (game coords 1024x600; `{until:label}`, `{waitlog}`, `{profile}`).
   A hidden browser pane throttles rAF to 3/s and looks like a hang. Not a game bug.
5. Debug hooks (query only): `?bsauto=<seed>` random full playthrough (scheduler, weekends, menus, weekly save),
   `?bseval=<expr>` per label, `?bsloopwatch` stack sampler, `?lang=ru|en`.

6.12 -> 8.6 semantics (each found by a real journey):
- `exec(code, globals(), locals())` doesn't write back in py3: study() crashed at the first week (`old_value`).
- `_exception` screen gets `traceback_exception`, not short/full.
- RU strings file is bytes: set_language raised and silently reset to EN. Bytes parsing; the BOM branch referenced an undefined name.
- 8.x collapses whitespace runs in dialogue: 797 RU keys keep double spaces, so 648 lines stayed English. Alias keys normalized.
- SmartInput: text via TEXTINPUT / `KEYDOWN.unicode` (6.12 `.str`), the caret at `caret_pos`, the synthesized event fields.
- `textbutton` with style S used `S_text` only if defined, else `button_text`; 8.x auto-creates it -> on-screen keyboard
  labels were white, left and unbold. 6.12 rule restored for styles unknown after init.
- Touch: Ren'Py's own `_touch_keyboard` covered the save screen. Off while naming; the game's keyboard opens above the modal namer.
Shipped-game defects fixed: RU `moodbg`/`tutorial/moodcomposite` loose files showed RU art in EN (now per language);
`translated_file_name` separator; tutorial sidebar images not translated; RU `keyboard` file was the remap *template*
("This shows how to remap...") -> ЙЦУКЕН layout. Left as shipped: RU prettyprint registers under 'raw' (plain digits).

Measured (live, Playwright, LTE 20 Mbit/70 ms, cold, r1):
- Desktop: ready 10.3 s, main menu 10.3 s, 12.2 MB before the menu (shared engine 8.8 + start.zip 3.8), all from HF.
- Mobile emulation: menu 9.5 s. Heap: wasm 62–64 MB, GPU peak 24 (desktop) / 44 MB (dpr3), memfs 12.6 MB.
- Media on HF: core 9.8 MB, rare 11.5, extra 3.3, sfx 0.13, 28 music tracks 37 MB (source zip 50 MB).
- Stats screen about 350 draw calls/frame; 61 fps Metal, about 30 fps swiftshader.
- Autoplay full runs, 0 exceptions, every weekly save OK: EN seeds 1–4 (32/28/31/30 weeks: end_menu, death, end_loser x2),
  RU seed 5 (28 weeks, death epilogue). About 95 menu choices.
- UI journeys: tutorial both branches, scheduler, weekend map, Save with a typed name -> Load -> play on,
  language switch persists, Checklist/Achievements, dossier, Outfit, Log (opens in a tab), mobile on-screen keyboard RU typing -> Save.

### r2 boot (cold start 8.2 -> 3.2 s locally on LTE; all opt-in, other games untouched)
Local LTE bench: `node llq/port/bench/boot_prof.mjs "http://127.0.0.1:18850/longlivethequeen/" out.json --gpu --lte [--mobile]`
(edge path, no `?hf`). Each row is measured, main_menu label time:
| step | menu | what |
|---|---|---|
| r1 | 8.18 s | 12.6 MB; `import decimal` in my `_bs_round` pulled stdlib-extra.zip (3.3 MB) onto the critical path |
| exact Py2.6 round via math | | -1.4 s locally; `_bs_round` never even runs |
| wasm-split along journeys | 5.93 | Binaryen v112 from Unity (read-only). primary = every function any profiled run executed |
| Brotli boot files | 5.53 | streaming WASM brotli decoder (`lib/bsbrotli.wasm.gz`, 79 KB, Unity's emcc + il2cpp brotli) |
| renpy/common bytecode in the cache | 4.41 | `llq/port/tools/common_bytecode.py`; script load 1118 -> 133 ms |
| JS unpack of the starter | 4.37 | `PRE_UNPACK_JS` in renpy-pre.js instead of Python `unpack_web()` |
| re-deflate .rpyc/.rpyb at zlib level 0 + drop `._*` junk | 3.96 | brotli sees pickles; 47 AppleDouble `._*.rpyc` (192 KB) were in start.zip |
| starter in two halves | 3.59 | `start.zip.br` = main.py + renpy pyc (gates main); `start-game.zip.br` = game/ + renpy/common, fetched after the critical files, unpacked in background; `bootstrap.py` waits for `/bs_part2_ready` right after `import_all()` |
| docstrings out of pyc + unused theme art | 3.39 | `tools/strip_docstrings.py` (3.12 co_consts[0] rule, dedup-safe); 10 `_theme_*` dirs never opened (FS probe) |
| CJK codec tables zeroed in primary | 3.29 | 645 KB at a sha256-checked range; CJK codecs now raise clean Unicode errors |
| preload + cache-lookup ordering | **3.17** | inline `<link rel=preload>` for primary/data/start.zip on cold visits; `gate` in `hfStreamGz` |
| **live r2.1** (branchstate.com, LTE 20 Mbit/70 ms, cold) | **4.10–4.19 desktop, 4.13–4.39 mobile** | r1 live: 10.3 / 9.5 s |
| real HF instead of the local mirror | 4.10–4.35 | HF 302 -> us.aws.cdn.hf.co costs ~0.9 s once; late files pre-resolve it with a 1-byte range (tickets) |
Critical bytes before Python: primary 2.53 + stdlib 1.29 + engine half 1.02 MB; game half 1.70 MB rides along with interpreter start.
6.77 MB before the menu (r1 12.6). That is the LTE bandwidth floor: the last byte lands ~3.0 s, then ~0.2 s CPU.

**Edge (GitHub Pages / Fastly) is throttled on some networks (measured from this Mac, Dec 2026): ~16 KB fast, then
~80 KB/s, even on a Fastly HIT, for every game (Spun Glass r4 start.zip: 53 s). HF from the same Mac: ~1 MB/s.**
The first r2 push was edge-first and went live at 16–30 s (5 s watchdog stall, then HF fallback, while
the preloads kept eating bandwidth). LLQ is now HF-first (`preferEdge: false`, edge = fallback, `?boot=edge` works).
The page preloads the HF URLs, and the brotli decoder loads from HF `_engine/lib/bsbrotli.wasm.gz` (Pages fallback, 8 s timeout).
Pages still serves the HTML and the small JS (<16 KB gz each, unaffected). Spun Glass is still edge-first: same problem.

Mechanics and guards:
- `wasmprof/*.prof`: boot_menu, auto_ru (150 s autoplay), cov_desktop, cov_mobile (prefs/checklist/save/reload/load);
  union 7,910 of 35,496 functions. Re-profile after any engine or script change (instrument: `wasm-split --instrument`,
  `test_web.mjs --wasm=<inst.gz> --wasmprof=<out>`). A placeholder call before the secondary compiles reloads once with
  the whole engine (`<game>-split-off` = BUILD, `?nosplit`). Verified 0 hits: EN/RU journeys + RU autoplay.
- Chrome refuses sync `new WebAssembly.Module/Instance` above 8 MB on the main thread; the secondary (11 MiB) must be async.
- renpy.data second tree-shake by usage (`stdlib_used.txt`) but never a name any reachable code imports
  (`tools/import_closure.py`, try/except included): an attempted import of a lazy name blocks on the whole stdlib-extra.
  getpath needs `os.pyc` etc. as landmarks even though they are frozen.
- CJK zeroing self-disables if the engine changes (hash mismatch is logged). Brotli dictionary (woff2) and unicodedata stay.
- DejaVuSans.woff2 is LLQ's only font: it must stay in the game half.
- RU translations (289 KB br) are still in the shared game half: splitting per language needs the reload-resume flow.


## The Coffin of Andy and Leyley (live: https://branchstate.com/thecoffinofandyandleyley/, build tcoaal-r4, EN)

Source: `/Volumes/Untitled/The Coffin of Andy and Leyley/*.7z` (Steam build 22651024, remaster v3.0.13, RPG Maker MV 1.6.2 on NW.js).
Work dir `/Volumes/Untitled/tcoaal/` (never touch the .7z): `src/` extracted, `port/plain/` decrypted, `port/webp/` lossless WebP cache,
`port/extract/payload.js` (+ `payload.read.js` readable), `port/tools/build_web.py` -> `port/web/{site,hf}`, benches in `tcoaal/bench/`.

- Remaster DRM: the real game code is 7 base64 chunks spread over plugins, concatenated in `YEP_RegionRestrictions`' `_()`,
  base64 -> zlib -> injected as a script by the `}_();` at the end of `AudioStreaming.js`. Assets: SHA-256(logical path)[:16] names,
  "TCOAAL" header + key byte + rolling-XOR over the first key bytes (mask from the upper-cased file name). `BUILD_FLAGS = 385` (steam|enc|obf).
- Port: assets decrypted at build time, hashed names kept; `web_src/bs_shim.js` = Node/NW shim (Buffer, sync sha256, path, fs over an
  in-memory FS mirrored to IndexedDB `bs-tcoaal` for saves/config, os/nw.gui stubs, local greenworks stub, nothing leaves the browser);
  `bs_runtime.js` overrides App.redirect (16-hex names used as-is, else hashed, like the game), loaders (data/bitmap/audio stream/credits),
  integrity check off, no host fingerprint, touch pad on coarse pointers (`?pad=1` forces it).
- Boot: `index.html` (11 KB, inline loader) streams `b/<build>/boot.pak` = gzip text (minified engine bundle 1.38 MB -> 340 KB, DB JSON,
  CLD without linesLUT) + binaries (Faustina subset woff2 16 KB, lossless WebP skins/IconSet/title) + tail (asset index + prefetch graph,
  stbvorbis, linesLUT 377 KB gz). Engine runs as soon as its bytes arrive; title needs 1.29 MB. Edge (Pages) first with HF pre-resolved;
  mid-stream switch to HF by Range on no-bytes/stall/slow. Boot pack cached in Cache API `tcoaal-boot` (warm boot = HTML only).
- Assets: HF only, content-addressed `a/{img,aud,dat}-<sha10>.pak`, Range through the cached *.cdn.hf.co ticket, Cache API `tcoaal-a1`.
  Static asset graph per map (events, tileset, parallax, faces/busts, pictures, audio, called common events, transfer targets);
  packs ordered by BFS from map 15; prefetch on title (map 15 chain) and on every map (current, then neighbours), merged ranges, 2 streams.
- Images: lossless WebP `-z 9 -exact`, every file verified RGBA-identical (1740/1740, 449.9 -> 251.7 MB). Audio untouched (Vorbis,
  already streamed by the game's own stbvorbis worker).
- Measured locally (LTE 20 Mbit/70 ms): title menu open 4.0 s (original files) -> 1.21 s desktop / 1.23 s mobile (first title frame 0.69 s);
  New Game -> map 0.94-1.08 s (original on localhost unthrottled: 0.82 s, i.e. the game's own fades); warm reload 0.76 s, 0 boot bytes.
- r2: `new AudioContext()` (0.1-0.35 s of main thread, audio device open) moved off the critical path: the loader creates it right after
  the boot-pack request is on the wire and `WebAudio._createContext` adopts it (engine-run -> title 0.33-0.58 s -> 0.16 s).
  Packs are content-addressed (`a/*-<sha10>.pak`), so a new build only uploads a new boot.pak.
- r3: IconSet (188 KB) dropped from the pre-title path (reserved after titleStart; title screen draws no icons), so the title needs
  1.10 MB. Benches pre-warm the browser audio service (`--cold-audio` to skip): a fresh headless Chrome pays ~300 ms for its first
  AudioContext, a real browser ~10 ms. Font subset is deterministic now (recalcTimestamp off), builds are byte-reproducible.
- r4: zopfli gzip (15 iterations) for the boot text and dat pack (text 340 -> 326 KB, pack 1824 -> 1785 KB); otherwise r3.

## OMORI (live: https://branchstate.com/omori/, build omori-r2, RU via the bundled rus.zip mod)

Source: `/Volumes/Untitled/OMORI/OMORI_RUS.zip` (RPG Maker MV + NW.js, OneLoader + `www/mods/rus.zip`). Work dir `/Volumes/Untitled/omori/`
(never touch the zip): `src/` extracted, `port/plain/` decrypted (`tools/decrypt_all.mjs`, AES-256-CTR key = the Steam arg in
Launch_OMORI.bat; .KEL/.AUBREY json, .HERO/.PLUTO yaml, .OMORI js; .rpgmvp/.rpgmvo = MV header+XOR), `port/rus/` = the mod overlay,
`port/gen/` (`tools/prep.mjs`: languages/notes/quests/atlas to JSON, `plugins.js` with the mod's plugin_parameters patches applied),
`port/webp/` (lossless WebP, 2480/2480 verified RGBA-identical, 501.8 -> 334.7 MB), `tools/build_web.py` -> `port/web/{site,hf}`,
dev server `tools/dev.py` (18856), benches in `omori/bench/` (omboot = splash/title timings, newgame, play = intro+save+reload+load,
video, prof = CPU profile window, trace1 = scene readiness).
- Engine: shim (Node fs/path/crypto/nw over IndexedDB `bs-omori`), all 151 active plugins bundled + esbuild minify (--keep-names:
  scene names are used), GTP_OmoriFixes/CoreUpdates patched at source to read from the store (Encryption.decrypt = identity).
- Boot pack: gzip text (pre-data, shim, engine 3.6 MB min, DB, boot language files) 1.0 MB + 3 subset WOFF2 fonts + boot images +
  stbvorbis | title pictures (atlas 736 KB WebP) + rest of the language (459 KB gz) + asset index. First scene needs 1.11 MB.
- Boot diet (the original loads 48.5 MB / 346 files before the title): Aetherflow's global container (~45 MB atlases/faces/characters),
  system BGM/ME and YEP template maps are fetched in the background from the first scene on and reserved without holding scenes;
  language split (boot part gates Scene_Boot, the rest gates every scene after the title); title's two Save/Load pre-reservations
  are background too.
- Music: AudioStreaming ships StreamWebAudio but the game never installed it (every BGM was downloaded+decoded whole while Aetherflow
  held the scene). BGM/BGS now stream through stbvorbis straight off the HF Range response, on the engine's AudioContext; the title
  BGM starts at Scene_Boot. The plugin's debug overlay ("mode 11") is switched off.
- Store: case-insensitive lookups (Windows names like Leaf.png vs leaf.png), every leftover fetch/XHR for game paths answered from the
  store, prefetch queue with priorities (title 0, current map graph 1, background 2; background yields to foreground loads).
- Movies: loose `m/*.webm` on HF (137 MB), `<video crossorigin>` for the PIXI textures (YSP_VideoPlayer) and Graphics.playVideo.
- Measured locally (LTE 20 Mbit/70 ms, OK pressed through the warning splashes): splash 1.0 s, title menu active 1.86-1.92 s
  (return visit 1.57-1.64 s, boot pack from Cache API), New Game -> first map 1.39 s; mobile 844x390 title 1.99 s with the touch pad.
- r2: pack names ride in pre.json, so their HF redirects resolve while the boot pack streams (live, the title BGM's first byte
  came 1.2 s after its request because the aud-pack ticket was only fetched after the whole boot pack).

## Diagnostics HUD on the RPG Maker ports (tcoaal-r5, omori-r3)
- One file, /Volumes/Untitled/tcoaal/port/web_src/bsdiag.js, inlined by both build_web.py (OMORI reads it from the TCOAAL tree).
  ⓘ button + panel + Copy JSON + window.bsReadLog(); shortcut F12 or \ (e.code, with e.key fallback), captured so the game never sees it.
  z-index 2147483000+: RPG Maker's ErrorPrinter (z 99) otherwise covers the panel buttons. HUD events stopPropagation (TouchInput is on document).
- Measured, not estimated: loader counters (D.req / D.rx / D.dl / D.hit, bsStore.diag() queue), PIXI textureManager._managedTextures,
  live AudioBuffers (createBuffer/decodeAudioData + FinalizationRegistry), longtask observer, Graphics.frameCount fps, bsFs save sync status.
- Finding: TCOAAL title holds ~48.5 MiB decoded PCM (BGM buffered, not streamed like OMORI). Not changed yet.
- Shortcut is now universal: VA-11 Hall-A got F12 / \ too; all ⓘ tooltips say "Диагностика (F12 / \)".
- Covers (Dec 13 from /Volumes/Untitled/Soap): PNG sources -> lossless WebP + original PNG fallback; JPG sources -> jpegtran (lossless), no WebP.
  All verified max per-channel diff 0. LLTQ cover is native 342x482.

