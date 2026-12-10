# GiftBoost server

1. Установи Node.js 20.6+
2. В `.env` вставь НОВЫЙ BOT_TOKEN (старый перевыпусти)
3. `npm install`
4. `npm start` → http://localhost:3000
5. Статистика игроков: `npm run stats`

Структура:
- server.js — бэкенд (игры, баланс, платежи Stars)
- index.html — мини-приложение (раздаётся сервером)
- stats.js — статистика из БД
- giftboost.db — создаётся автоматически

DEV_MODE=0 — боевой режим (только вход через NetGram/Telegram). Для локальных тестов в браузере поставь DEV_MODE=1.

Тестовый баланс: `npm run give -- <id|all> <сумма>` (id смотри в `npm run stats`).
