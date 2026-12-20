# LectureVault на компьютере и телефоне

[Открыть приложение](https://lecturevault.irval.me/) · [Как пользоваться](../USER_FLOW.md) · [Дизайн-система](../DESIGN.md)

Здесь 35 снимков работающего приложения в Chromium, не макеты. [Сценарий съёмки](../tests/gallery.spec.ts) открывает 15 экранов и состояний на четырёх ширинах в отдельном проекте Docker Compose. Запись синтезирована локально; ответы вместо платной модели дал [тестовый API](../tests/model_service.py). Слайды в заметке получены из [настоящего PDF](../web/public/examples/hash-tables.pdf). У нового пользователя этих заметок нет.

| Меню папки | Пример перед отправкой | Страница PDF в конспекте |
| --- | --- | --- |
| [![Команды папки над кнопкой у нижнего края](screenshots/folder-menu-390.png)](screenshots/folder-menu-390.png) | [![Пять слайдов и предупреждение о стоимости](screenshots/example-390.png)](screenshots/example-390.png) | [![Мобильная версия конспекта со слайдом](screenshots/slides-390.png)](screenshots/slides-390.png) |

## Сравнить ширины

Откройте PNG в исходном размере. На узком экране оглавление переносится из правой панели в статью, а настройки конспекта выстраиваются в одну колонку.

| Экран | 1440×1000 | 1024×960 | 768×960 | 390×844 |
| --- | --- | --- | --- | --- |
| Библиотека и недавние заметки | [1440](screenshots/library-1440.png) | [1024](screenshots/library-1024.png) | [768](screenshots/library-768.png) | [390](screenshots/library-390.png) |
| Новый конспект: выбор источника | [1440](screenshots/generation-1440.png) | [1024](screenshots/generation-1024.png) | [768](screenshots/generation-768.png) | [390](screenshots/generation-390.png) |
| Чтение: формулы, таблица, код | [1440](screenshots/reader-1440.png) | [1024](screenshots/reader-1024.png) | [768](screenshots/reader-768.png) | [390](screenshots/reader-390.png) |
| Конспект по презентации | [1440](screenshots/slides-1440.png) | [1024](screenshots/slides-1024.png) | [768](screenshots/slides-768.png) | [390](screenshots/slides-390.png) |

## От первого входа до редактирования

[Регистрация](screenshots/register-390.png) → [пустая библиотека](screenshots/empty-390.png) → [подключения для генерации](screenshots/connections-1440.png). Для создания заметки вручную последний шаг не нужен.

| Состояние | Компьютер | Телефон |
| --- | --- | --- |
| Действия владельца папки | [1440](screenshots/folder-menu-1440.png) | [390](screenshots/folder-menu-390.png) |
| «Попробовать на примере» до запуска генерации | [1440](screenshots/example-1440.png) | [390](screenshots/example-390.png) |
| Вставленный текст | [1440](screenshots/text-1440.png) | [390](screenshots/text-390.png) |
| MP3 и PDF, светлая тема | [1440](screenshots/audio-pdf-1440.png) | [390](screenshots/audio-pdf-390.png) |
| Очередь с тремя типами заданий | [1440](screenshots/queue-1440.png) | [390](screenshots/queue-390.png) |
| Закреплённая ссылка на папку после прокрутки | [1440](screenshots/scrolled-1440.png) | [390](screenshots/scrolled-390.png) |
| Меню заметки в середине статьи | [1440](screenshots/reader-menu-1440.png) | [390](screenshots/reader-menu-390.png) |
| Визуальный редактор | [1440](screenshots/editor-1440.png) | [390](screenshots/editor-390.png) |

[![Редактирование заметки о хеш-таблицах в Milkdown](screenshots/editor-1440.png)](screenshots/editor-1440.png)

[Как воспроизвести съёмку всех 60 снимков](DEVELOPMENT.md#скриншоты)
