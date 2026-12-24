<img src="docs/assets/evd.webp" width="100%" alt="EVD · Домашний кинотеатр с видом на кольца планеты">

# Edge Video Deck

Домашняя видеотека с плеером в браузере. Начните фильм на телефоне, отправьте его на телевизор с той же секунды и используйте телефон как пульт. Для просмотра с друзьями откройте комнату с общим плеером и чатом.

[![Последний коммит](https://img.shields.io/github/last-commit/XRS0/Evd?style=flat-square&labelColor=102042&color=2855D5)](https://github.com/XRS0/Evd/commits/main/)
[![Коммиты за месяц](https://img.shields.io/github/commit-activity/m/XRS0/Evd?style=flat-square&label=commits&labelColor=102042&color=2855D5)](https://github.com/XRS0/Evd/pulse)
[![Языки](https://img.shields.io/github/languages/count/XRS0/Evd?style=flat-square&labelColor=102042&color=2855D5)](https://github.com/XRS0/Evd#как-устроен-evd)
[![Размер репозитория](https://img.shields.io/github/repo-size/XRS0/Evd?style=flat-square&labelColor=102042&color=2855D5)](https://github.com/XRS0/Evd)

[Быстрый старт](#быстрый-старт) · [Руководство](docs/guide.md) · [Установка в локальной сети](docs/guide.md#домашний-сервер) · [Архитектура](backend/ARCHITECTURE.md)

## Как смотреть

- **[На телевизоре](docs/guide.md#запуск-на-другом-устройстве-и-пульт)**. Войдите в один аккаунт на обоих устройствах. На ТВ включите «Режим ТВ», на телефоне нажмите «На другом устройстве». С пульта можно сменить озвучку и перейти к следующей серии.
- **[Вместе](docs/guide.md#совместный-просмотр)**. Создайте комнату в Watch Together и отправьте ссылку друзьям. Организатор выбирает, кто может ставить фильм на паузу и перематывать его. Громкость каждый настраивает у себя.
- **[На разных устройствах](docs/guide.md#плеер)**. История и список «Смотреть позже» привязаны к профилю. Если сеть пропала, плеер сохранит позицию локально и передаст её серверу после подключения.

## Быстрый старт

Для запуска на Linux понадобятся Docker и Docker Compose. Вариант ниже открывает интерфейс только на `127.0.0.1:3000` и публикует порт Transmission `51413` для TCP и UDP. В стандартную сборку входят загрузчик YouTube и Cloudflare WARP.

```bash
git clone https://github.com/XRS0/Evd.git
cd Evd
mkdir -p videos
docker compose -f compose.production.yml up -d --build --wait
```

Откройте [localhost:3000](http://localhost:3000), создайте профиль и положите видео в `videos/`. Можно также загрузить файл в браузере, выбрать серии [из торрента](docs/guide.md#торренты) или добавить [ролик с YouTube](docs/guide.md#загрузка-с-youtube) с нужным качеством, звуком и субтитрами.

> [!IMPORTANT]
> Библиотека общая. Любой, кто может зарегистрироваться, получает доступ к файлам и очереди загрузок. Ограничьте доступ доверенной сетью и для первого запуска используйте отдельную папку с копиями видео.

## Как устроен EVD

| Компонент | За что отвечает |
| --- | --- |
| [Веб-клиент](frontend/src) | React и TypeScript. Каталог, плеер, чат и пульт |
| [Основной сервер](backend/cmd/server) | Сеансы, комнаты, Transmission и выдача видео напрямую, через HLS или MP4 |
| [Product API](backend/cmd/product-server) | Каталог, история, обложки и правила управления комнатой |
| [Companion](backend/cmd/companion) | Команды между устройствами по SSE и проверка файлов при импорте |
| [Загрузчик](youtube-downloader) | Получение доступных дорожек и подготовка MP4 через yt-dlp и FFmpeg |

## Проверки

В версии `v0.1.0` прошли **258** тестов бэкенда, **24** теста загрузчика и **137** тестов клиента. В число проверок Go входят подтесты и интеграционный тест с FFmpeg.

```bash
(cd backend && EVD_FFMPEG_INTEGRATION=1 go test ./...)
(cd youtube-downloader && go test ./...)
(cd frontend && npm ci && npm run lint && npm test && npm run build)
```

[Локальная разработка](docs/guide.md#backend) · [Дизайн-система](frontend/DESIGN.md) · [Обновление и откат](docs/guide.md#обновление-и-откат) · [Git Flow](GIT_FLOW.md)
