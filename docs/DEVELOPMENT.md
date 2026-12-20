# Разработка и проверки

[Обзор проекта](../README.md) · [Архитектура](../ARCHITECTURE.md) · [Безопасность](../SECURITY_AND_DOCKER.md) · [Для агентов](../AGENTS.md)

## Среда

Работайте из корня репозитория. Для frontend нужны Node.js 24 и npm с workspaces, для backend — Python 3.12 и `venv`. Для интеграционных тестов нужны Linux с Landlock ABI 3+, Docker Engine и Compose 2.24.4+. Обработчики на несовместимом ядре отказываются запускаться. На хосте для полного набора нужен FFmpeg с `ffprobe`, `libmp3lame` и фильтром `flite` для синтеза тестовой речи. Без FFmpeg часть pytest будет пропущена, а полные браузерные проверки не пройдут. Для ручного просмотра PDF пригодятся `pdfinfo` и `pdftotext` из Poppler.

```bash
npm ci
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements-dev.txt
npx playwright install --with-deps chromium
ffmpeg -hide_banner -filters | grep flite
ffmpeg -hide_banner -encoders | grep libmp3lame
ffprobe -version
```

Установка браузерных системных зависимостей может потребовать повышенных прав. Можно указать готовый исполняемый файл в `CHROMIUM_PATH`. Реальные ключи, профили CLI и внешняя почта для тестов не нужны. Первой сборке Docker нужны доступ к реестрам, исходникам whisper.cpp и моделям; это не платный запрос на генерацию.

## Локальная разработка

Для интерактивной работы поднимите **свой** локальный стек из [быстрого запуска](../README.md#быстрый-запуск). `compose.yaml` по умолчанию использует имя `lecturevault-service`, именованные тома и loopback-порты 5180 и 8026. Проверьте, что они не заняты другим экземпляром. Если меняете порт приложения, меняйте и `LV_PUBLIC_URL`. Старые тома проекта `lecturevault` автоматически не импортируются. Не копируйте их в новые аккаунты.

```bash
npm run dev                     # http://localhost:5173
npm run build                   # TypeScript + production-сборка в web/dist
npm run preview                 # http://localhost:4173 после build
```

Оба Vite-сервера проксируют `/api` на `http://127.0.0.1:5180` ([конфигурация](../web/vite.config.ts)). Не запускайте их, если там работает пользовательский экземпляр. У каждого origin свои браузерные черновики. Сессия хранится в HttpOnly cookie. Сборка `web` не пересобирает API и обработчики. При изменении Python работайте с нужными образами в отдельном проекте. Секреты и параметры приведены в [примере окружения](../.env.example); про реальные вызовы и списания см. [GENERATION.md](GENERATION.md).

## Проверки из чистой рабочей копии

Для автоматических тестов запускать локальный стек вручную **не нужно**. В чистой оболочке без production-параметров выполните команды последовательно:

```bash
unset TEST_BASE_URL
npm test
npm run test:api
npm run build
npm run test:smoke
npm run test:e2e
.venv/bin/python tests/run_https.py
git diff --check
```

- **Vitest** — `tests/**/*.test.ts`: определение источников, восстановление настроек, ключ отправки, дерево, рендер Markdown, сравнение версий и применимые этапы задания.
- **pytest** — `tests/test_*.py`: временные SQLite и файлы, роли и отзыв доступа, лимиты, вызовы worker, кэш, промпты, резервные копии. Для целевой отладки: `.venv/bin/python -m pytest -q tests/test_sources.py tests/test_remote_speech.py`.
- **Smoke** — три сценария `@smoke`: регистрация и ручная заметка, выдача и отзыв доступа с конфликтом правок, PDF-пример и повторная генерация без STT. Они входят и в полный E2E, их не нужно суммировать.
- **Playwright E2E** — [tests/run_e2e.py](../tests/run_e2e.py) запускает `lecturevault-tests-<pid>` с отдельными сетями, томами и динамическими портами. Используются Mailpit, настоящие API, worker, FFmpeg, локальный Whisper и Poppler. Запросы к совместимой модели обслуживает [локальный адаптер](../tests/model_service.py); для некоторых состояний интерфейса тесты подменяют ответы браузера или используют `mode=mock` только в `LV_ENV=test`. Платные аккаунты не подключаются. Подмена не является оценкой качества конспекта конкретной модели.
- **HTTPS** — [tests/run_https.py](../tests/run_https.py) отдельно собирает production overlay для `lecturevault-https-<pid>`. Caddy с локальным сертификатом, STARTTLS + SMTP AUTH, регистрация, cookie, заголовки, лимиты, FFmpeg → MP3 → тестовый STT с `429` и `Retry-After`, повтор, кэш, общая модель, метрики, резервная копия и восстановление. Это не проверка публичного DNS, сертификата, доставки почты или нагрузки на VPS.

Не задавайте `TEST_BASE_URL` на рабочий сайт. Непустое значение **отключает запуск одноразового стека** в `run_e2e.py`; сценарии создают и удаляют данные, меняют настройки и ожидают тестовый Mailpit. Не запускайте браузерные стеки параллельно: создание и удаление Docker-сетей во время работы Chromium может вызвать `ERR_NETWORK_CHANGED`. Скрипты удаляют только собственные ресурсы в `finally`. При аварийной остановке проверьте имена и метки проекта, не используйте глобальную очистку Docker.

### Точечный запуск и диагностика

```bash
npm run test:e2e -- sources.spec.ts navigation.spec.ts
npm run test:e2e -- --grep 'remote speech access|reader uses rendered headings'
```

Один Playwright worker использует общие тестовые аккаунты. Не оставляйте включённым подключение, блокировку запроса, общий доступ или объёмные деревья, если от них зависят последующие сценарии. Используйте `expect` по наблюдаемому состоянию, а не фиксированные задержки. Журналы сборки — `test-results/lecturevault-tests-*/compose.log` и `test-results/https-*/compose.log`. При сбоях браузера смотрите `test-results/playwright/`, для анализа выполните `npx playwright show-trace <путь-к-trace.zip>`. Трассировки, письма, токены и файл аккаунтов публиковать нельзя.

## Проверка образов без публикации

Чтобы один раз собрать и затем проверить **те же** локальные образы, выберите собственный свободный тег. `--images` требует уже имеющиеся `api`, `media`, `providers`, `web` с суффиксом ревизии. Образ `api` также используют mailer, worker и тестовый сервис. Не переиспользуйте теги работающей установки.

```bash
repo=lecturevault-check
rev="local-$(date +%s)"
docker build -f deploy/Dockerfile.api --target api -t "$repo:api-$rev" .
docker build -f deploy/Dockerfile.api --target media-local -t "$repo:media-$rev" .
docker build -f deploy/Dockerfile.providers -t "$repo:providers-$rev" .
docker build -f deploy/Dockerfile.web -t "$repo:web-$rev" .
npm run test:smoke -- --images "$repo" "$rev"
npm run test:e2e -- --images "$repo" "$rev"
```

Отдельно проверить сборку облегчённого media без моделей и HTTPS-входа можно командами `docker build -f deploy/Dockerfile.api --target media-openrouter -t "$repo:remote-$rev" .` и `docker build -f deploy/Dockerfile.edge -t "$repo:edge-$rev" .`. При смене исходников пересоберите затронутые образы. Скрипт HTTPS сам собирает свой набор.

## Скриншоты

```bash
npm run test:e2e -- --config tests/gallery.config.ts
```

[Сценарий галереи](../tests/gallery.spec.ts) не входит в обычный набор E2E. Он создаёт отдельную учебную библиотеку через API, открывает экраны в Chromium, загружает пример, текст и синтетическую запись через форму, проверяет отсутствие горизонтальной прокрутки страницы. Для готовых образов добавьте `--images "$repo" "$rev"` после `--`. В `test-results/gallery/` попадут PNG с размерами 1440×1000, 1024×960, 768×960 и 390×844. Обычные E2E также сохраняют часть состояний в `test-results/screenshots/public/`.

Перед обновлением [галереи](SCREENSHOTS.md) проверьте подписи, состояние загрузки, маленькие экраны, обе темы, отсутствие персональных данных и секретов. Перенесите **отобранные файлы**, а не весь каталог результатов, в `docs/screenshots/`. Не заменяйте пользовательские референсы `docs/reference/`. Дополнительно проверяйте клавиатуру, открытый мобильный проводник, меню у границ, короткий экран и отказ в доступе: одних скриншотов для этого недостаточно.

## CI

[GitHub Actions](../.github/workflows/deploy.yml) запускается для pull request в `main`, push в `main` и вручную. В первой задаче выполняются Vitest и pytest; вне `refs/heads/main` там же проходит браузерный smoke. В `main` отдельная задача после модульных тестов собирает четыре образа, запускает smoke именно на них и только после успеха публикует теги `api-<SHA>`, `media-<SHA>`, `providers-<SHA>`, `web-<SHA>` в GHCR. Последним обновляется `latest` для web. Это не запуск полного E2E или HTTPS и не команда обновления работающего сервера. [Эксплуатация](VPS.md) описана отдельно.
