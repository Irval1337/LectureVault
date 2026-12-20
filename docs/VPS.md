# LectureVault на CPU VPS

В этом варианте FFmpeg и Poppler работают на VPS, OpenRouter распознаёт речь видео и аудиозаписей, выбранная модель пишет конспект. PDF и текст не требуют STT. Для ручных заметок не нужны ни STT, ни модель. См. [провайдеры и расходы](GENERATION.md) и [границы доверия](../SECURITY_AND_DOCKER.md).

Для небольшого сервера (2 vCPU, 4 ГБ RAM, 50 ГБ диска) собирайте образы последовательно, не запускайте второй worker и браузерные тесты на рабочем VPS. Лимиты памяти контейнеров — верхние границы, а не гарантия, что все они поместятся одновременно. Следите за `docker stats --no-stream`, свободным местом и событиями OOM. Учитывайте временные записи, до ~330 МиБ PCM на распознавание, слои Docker и место для распаковки резервной копии. Если места мало, проверяйте восстановление на другой машине.

## Установка на чистую Ubuntu 24.04

- [ ] Направьте A-запись домена на VPS, откройте TCP 80/443. AAAA добавляйте при работающем входящем IPv6.
- [ ] Подготовьте SMTP, подтверждённый адрес отправителя и адрес поддержки.
- [ ] Используйте Linux x86_64 или arm64 с Landlock ABI 3+ и Docker Compose 2.24.4+. [Документация Landlock](https://docs.kernel.org/userspace-api/landlock.html)
- [ ] Оставьте место под квоту файлов в 10 ГиБ, образы, временные файлы и резервную копию.

```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 docker-buildx rsync curl nano
sudo systemctl enable --now docker
sudo docker compose version
```

**На своей машине** передайте текущие исходники из корня рабочей копии, заменив `operator@vps` своим SSH-адресом.

```bash
git ls-files -z --cached -- \
  .dockerignore .env.example compose.yaml compose.prod.yaml package.json package-lock.json \
  backend deploy fixtures runner vendor web docs/VPS.md docs/GENERATION.md |
  rsync -az --from0 --files-from=- ./ operator@vps:LectureVault/
ssh operator@vps
```

## Домен, почта и ключ распознавания

- [ ] Создайте ключ OpenRouter для сервера и проверьте доступный баланс. [Ключи OpenRouter](https://openrouter.ai/settings/keys)
- [ ] **На VPS** заполните поля своими значениями. Для SMTP 587 выберите `starttls`, для 465 — `ssl`.

```bash
cd ~/LectureVault
cp -n .env.example .env.production
chmod 600 .env.production
nano .env.production
```

```dotenv
LV_DOMAIN=notes.example.org
LV_ACME_EMAIL=ops@example.org
LV_SUPPORT_EMAIL=support@example.org
LV_SMTP_HOST=smtp.example.org
LV_SMTP_PORT=587
LV_SMTP_TLS=starttls
LV_SMTP_USER=noreply@example.org
LV_MAIL_FROM='LectureVault <noreply@example.org>'
LV_STT_PROVIDER=openrouter
LV_STT_ALLOWED_EMAILS=owner@example.org
```

- [ ] Укажите разрешённые email через запятую. Оператор оплачивает их аудио. Значение `*` разрешает расход всем подтверждённым аккаунтам.
- [ ] Для OpenRouter стандартные настройки — `https://openrouter.ai/api/v1` и `openai/whisper-large-v3`. Для Turbo укажите `LV_STT_MODEL=openai/whisper-large-v3-turbo`. По умолчанию для обеих моделей используется MP3 64 кбит/с, 16 кГц, моно, до 180 с. Для WAV задайте `LV_STT_FORMAT=wav`. [Настройки формата, повторов и логов](GENERATION.md#распознавание-речи).
- [ ] Для OpenAI используйте `LV_STT_PROVIDER=openai` (по умолчанию `https://api.openai.com/v1`, `whisper-1`). Совместимый сервис задаётся через `LV_STT_BASE_URL` и `LV_STT_MODEL`. Для локального whisper.cpp с загрузкой весов выберите `local`.

### Бесплатные конспекты для пользователей

Если нужна бесплатная модель, добавьте блок [настроек генерации](GENERATION.md#бесплатная-модель-без-личного-ключа) в `.env.production`. Используйте отдельный ключ с ограниченным бюджетом и укажите положительный `LV_SHARED_LLM_DAILY_LIMIT`. Персональный лимит задаётся в `LV_SHARED_LLM_USER_DAILY_LIMIT`. Сервер оплачивает запросы к бесплатной модели для всех аккаунтов, в том числе новых. Список `LV_STT_ALLOWED_EMAILS` управляет только внешним распознаванием аудио.

Доступ к файлу окружения и Docker даёт доступ к ключу. Для проверки конфигурации используйте `dc config --quiet`. После изменения только этих настроек дождитесь завершения активных заданий и выполните `dc up -d --no-deps --force-recreate --wait providers`. Для отключения уберите ключ и провайдера или задайте общий лимит `0`, затем пересоздайте контейнер.

### Запуск

В Bash задайте имя проекта. Для существующих томов используйте прежнее имя из `sudo docker compose ls`.

```bash
dc() { sudo docker compose -p lecturevault-prod --env-file .env.production -f compose.yaml -f compose.prod.yaml "$@"; }
dc config --quiet
dc --profile maintenance --parallel 1 build
dc run --rm -T --no-deps media python -c 'from runner.sandbox import abi; n=abi(); print("Landlock ABI", n); raise SystemExit(n < 3)'
dc run --rm --no-deps operator smtp-password
dc run --rm --no-deps operator stt-key
dc run --rm -T --no-deps operator check-config
dc up -d --no-build --wait --wait-timeout 180
dc ps
```

Команды `smtp-password` и `stt-key` сохраняют скрытый ввод в отдельных томах с правами `0600`. Для `local` пропустите `stt-key`. Production-лимиты `LV_SERVICE_CPUS` и `LV_MEDIA_CPUS` по умолчанию равны 1.

## Обновление существующего экземпляра

Не выполняйте заново установку или ввод секретов. Сверьте имя проекта и прежние файлы Compose/окружения, запишите ревизию и теги текущих образов. Дождитесь окончания активных заданий, [сделайте копию и проверьте её](#резервная-копия-и-проверка-восстановления) до замены версии. Передайте согласованный комплект исходников, включая `web/public/examples/hash-tables.pdf`. На время переключения версий закройте приём новых запросов: между началом копирования и обновлением не должно появиться заданий, которые может забрать обработчик предыдущей версии. Для сборки из исходников в той же Bash-сессии с функцией `dc`:

```bash
dc config --quiet
dc --profile maintenance --parallel 1 build
dc up -d --no-build --wait --wait-timeout 180
dc ps
```

Сохраните **тома и имя проекта**. Обновляйте `api`, `worker`, `mailer`, `media`, `providers` и `web` согласованно. Не подменяйте локально собираемый `media-openrouter` образом с другой конфигурацией. Если используется доставка готовых образов, выбирайте согласованные теги одной ревизии по принятой схеме развёртывания. `restart` не применит изменённые параметры контейнера. Для аудио, PDF и текста не нужны новые переменные, ручные миграции или очистка кэша. Старые задания без поля `sourceKind` читаются как видео.

Если сервисы не проходят проверку, прекратите новые отправки и проверьте журнал соответствующего сервиса. Не запускайте старый worker на заданиях нового формата. Для отката подготовьте предыдущую согласованную версию и при необходимости восстановите проверенную копию в **отдельные пустые тома**. Учитывайте изменения после снимка и сброс доступа при восстановлении. Не удаляйте исходные тома для отката.

Для прерванного задания нажмите «Повторить» в очереди. Уже сохранённые фрагменты с теми же параметрами не отправятся. Если ответ был потерян до сохранения, повтор может повторно списать оплату за последний запрос; `LV_STT_AMBIGUOUS_RETRIES=0` запрещает автоматический повтор в таком случае.

## Проверка запуска

- [ ] В `dc ps` проверьте `healthy` у edge, web, api, worker, mailer, media и providers.
- [ ] Проверьте HTTP 308 на HTTPS, доверенный сертификат и ответ `{"ok":true}`.

```bash
domain=$(dc exec -T edge printenv LV_DOMAIN)
curl -sSI "http://$domain/"
curl -fsS "https://$domain/api/health"
dc logs --tail 50 edge mailer worker providers
dc exec -T api df -h /data /jobs /tmp
```

- [ ] Зарегистрируйтесь разрешённым email и подтвердите письмо. При проблемах проверьте `dc logs mailer`. После `delivery_failed` почтовый сервис повторяет отправку с растущей задержкой, всего до восьми попыток. При `smtp_rejected code=554` повторов нет. Исправьте причину отказа и запросите новое письмо.
- [ ] Откройте прежнюю заметку и её файлы. Проверьте переход из длинной заметки в подпапку, меню и экспорт. На чистой установке создайте ручную заметку и проверьте её после перезагрузки.
- [ ] В форме нового конспекта нажмите «Попробовать на примере». Убедитесь, что открывается PDF из пяти слайдов, а счётчик попыток и очередь не изменились. Удалите вложение. Эта проверка не вызывает генерацию.
- [ ] Если включена бесплатная модель, откройте «Настройки → Подключения» без личного ключа. Убедитесь, что видны провайдер, модель и остаток попыток. Для отдельного конспекта провайдер выбирается в форме создания.
- [ ] Для генерации через личный OpenRouter откройте «Настройки → Подключения → Свой API», укажите `https://openrouter.ai/api/v1` и ключ. В форме генерации выберите текстовую модель.
- [ ] Только с согласованным бюджетом отправьте PDF или короткий текст: должны отсутствовать этап распознавания и события `stt_chunk` для этого задания. Для короткой записи с речью проверьте расшифровку, экспорт TXT и Markdown и удаление временной записи. Для внешнего STT проверьте `dc logs --no-log-prefix worker | grep stt_chunk`. Запуски могут расходовать средства провайдеров.

## Резервная копия и проверка восстановления

При создании и восстановлении копии проверяются наличие, размеры и сохранённые контрольные суммы вложений. Архив версии 2 дополнительно содержит список файлов с размерами. Приём архивов версии 1 сохранён. Лимит распакованных файлов вместе с манифестом задаёт `LV_BACKUP_MAX_BYTES` (по умолчанию 17 179 869 184 байта, 16 ГиБ). Установите одинаковое значение при создании и восстановлении. Оставьте место для проверки во временном каталоге и записи в пустые тома.

- [ ] Дождитесь завершения заданий. Снимок SQLite, вложений и заданий требует короткой остановки.

```bash
sudo install -d -o 10001 -g 10001 -m 700 /var/backups/lecturevault
snapshot="lecturevault-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
(
  set -e
  trap 'dc up -d --no-build --wait --wait-timeout 180 || exit 1' EXIT
  dc stop --timeout 60
  dc run --rm -T --no-deps -v /var/backups/lecturevault:/backups api \
    python -m backend.manage backup --output "/backups/$snapshot"
)
sudo gzip -t "/var/backups/lecturevault/$snapshot"
```

- [ ] Скопируйте архив на отдельный зашифрованный носитель. Сохраните конфигурацию и операторские секреты отдельно.
- [ ] Восстановите `$snapshot` в новый проект с пустыми томами и проверьте число заметок.

```bash
restore_project="lecturevault-restore-$(date -u +%Y%m%d%H%M%S)"
rdc() { sudo docker compose -p "$restore_project" --env-file .env.production -f compose.yaml -f compose.prod.yaml "$@"; }
rdc build api
rdc run --rm -T --no-deps -e TMPDIR=/backups -v /var/backups/lecturevault:/backups api \
  python -m backend.manage restore --input "/backups/$snapshot"
rdc run --rm -T --no-deps api python -c 'import sqlite3; db=sqlite3.connect("file:/data/lecturevault.sqlite3?mode=ro", uri=True); assert db.execute("PRAGMA integrity_check").fetchone()==("ok",); print("notes:", db.execute("SELECT COUNT(*) FROM notes").fetchone()[0])'
```

Для перехода на восстановленный экземпляр используйте **новый пустой том `profiles`**, выполните `rdc --profile maintenance --parallel 1 build`, настройте секреты и проверьте их через `rdc`. Освободите 80/443 остановкой прежнего проекта, затем выполните `rdc up -d --no-build --wait --wait-timeout 180`. После восстановления пользователи сбрасывают пароли по почте и подключают провайдеров заново. Незавершённые задания получают `RESTORED`, а не запускаются автоматически. Сверьте состояние и расходы у поставщика до повтора.

Архив не зашифрован. В нём есть заметки, история, задания и файлы, включая временные материалы, которые ещё не были удалены на момент снимка. CLI не переносит профили провайдеров и тома секретов. Он заменяет хеши паролей, очищает сессии, токены, приглашения, почтовую очередь и признаки подключений. При восстановлении очистка повторяется. Старые архивы могут содержать эти данные. Ограничьте чтение архива, заранее согласуйте сроки хранения, регулярно проверяйте восстановление и удаляйте просроченные копии по своей политике.

## Объединение старых копий файлов

Необязательная операция для экземпляров со старыми дубликатами PDF, изображений или TXT. Для новых источников она не нужна. Сначала сделайте и проверьте резервную копию. Дождитесь завершения заданий, остановите запись, убедитесь, что выбраны нужный проект и актуальный образ API. Пробный запуск только показывает объём дубликатов:

```bash
dc stop --timeout 60
dc run --rm -T --no-deps api python -m backend.manage deduplicate-storage --dry-run
```

Если результат ожидаемый, во время той же остановки выполните `dc run --rm -T --no-deps api python -m backend.manage deduplicate-storage`. Команда проверяет содержимое и сохраняет идентификаторы вложений. После операции или отказа от неё верните сервисы командой `dc up -d --no-build --wait --wait-timeout 180`, проверьте `dc ps` и откройте несколько документов с файлами.
