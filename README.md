# network_s3test (Branchstate SOTA Web Launcher)

Лёгкий статический клиент для GitHub Pages, запускающий все три оптимизированные игры напрямую из публичного Hugging Face Bucket (`hf://buckets/nanohit1/branchstate`) без Cloudflare R2 и без промежуточного бэкенда.

## Архитектура

- **GitHub Pages (`network_s3test`, ~3.8 МБ)**:
  - `/` — главная страница выбора из 3 игр с пожатыми WebP/JPG обложками (`covers/`, ~117 КБ суммарно) и мгновенным запуском без лишних экранов.
  - `/tinybunny/` — Tiny Bunny SOTA (`tb-sota-r3`), авто-запуск без кнопки Play, живая `ⓘ` диагностика + Fullscreen.
  - `/slaytheprincess/` — Slay the Princess SOTA (`stp-sota-r3`), мгновенный первый кадр меню, Service Worker Range-coalescing + прямой fallback на HF.
  - `/va11halla/` — VA-11 Hall-A SOTA (`va11-sota-r4`), палитровый WebGL2-шейдер, потоковый AAC-LC звук с HF, мгновенная смена языка RU ↔ EN.
  - `/lib/hf-transport.js` — общий транспорт для HF Bucket: кэширование подписанных `*.cdn.hf.co` редиректов (1 RTT на Range вместо 2), потоковая распаковка `.gz` через нативный `DecompressionStream('gzip')`, обход Chrome single-URL Range cache lock (`cache: "no-store"`).

- **Hugging Face Bucket (`hf://buckets/nanohit1/branchstate`)**:
  - `bucket-manifest.json` — сводный манифест версий и размеров всех 3 игр.
  - `tinybunny/` (`44` файла, `4.99 GiB`) — `.gz` WASM/снапшоты + `media/*.bin` + `locales/*.zip`.
  - `slaytheprincess/` (`178` файлов, `11.56 GiB`) — `.gz` WASM/снапшоты + `sota-extra.bin` + дедуплицированные `packs/objects/*.bin` + сплит `locales/russian.zip` (`345 KB`).
  - `va11halla/` (`88` файлов, `166 MiB`) — `.gz` метаданные/скрипты/WASM (JSPI + Asyncify) + `atlases.bin` + `sfx.bin` + `audio/m_*.m4a`.

## Точечное обновление / патчинг любой игры в HF Bucket

```bash
# Обновить только VA-11 Hall-A (не трогая остальные игры)
python3 tools/sync_hf.py va11halla

# Обновить только Tiny Bunny или Slay the Princess
python3 tools/sync_hf.py tinybunny
python3 tools/sync_hf.py slaytheprincess

# Полная синхронизация всего бакета (с --dry-run для предпросмотра)
python3 tools/sync_hf.py all --dry-run
python3 tools/sync_hf.py all
```

## Деплой на GitHub Pages и привязка `branchstate.com`

1. Авторизуйтесь в нужном GitHub-аккаунте через CLI:
   ```bash
   gh auth login -h github.com -p https -w
   ```
2. Запустите деплой-скрипт (создаст публичный репозиторий `network_s3test`, запушит код и включит GitHub Pages на ветке `main`):
   ```bash
   bash tools/deploy_github_pages.sh
   ```
3. Привязка домена `branchstate.com`:
   - В DNS-панели домена (`branchstate.com`, сейчас на `ns1.vercel-dns.com` / `ns2.vercel-dns.com`) замените A-записи apex-домена `@` на IP-адреса GitHub Pages:
     - `185.199.108.153`
     - `185.199.109.153`
     - `185.199.110.153`
     - `185.199.111.153`
   - (Опционально для `www`): CNAME `www` → `<github-username>.github.io.`
   - В репозитории GitHub: **Settings → Pages → Custom domain → `branchstate.com` → Save**, после выпуска сертификата включите **Enforce HTTPS**.
   - Или одной командой CLI после смены DNS:
     ```bash
     echo "branchstate.com" > CNAME && git add CNAME && git commit -m "Bind branchstate.com" && git push
     gh api -X PUT "repos/$(gh api user --jq .login)/network_s3test/pages" -f cname="branchstate.com"
     ```
