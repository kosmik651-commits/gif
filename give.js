// Выдать баланс для тестов: npm run give -- <id|all> <сумма>
// Примеры: npm run give -- 123456789 5000   |   npm run give -- all 1000
// ID игроков смотри в `npm run stats`. Сервер можно не останавливать.
import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const [who, amtRaw] = process.argv.slice(2), amt = Number(amtRaw);
if (!who || !Number.isInteger(amt) || amt < 1) { console.error('Использование: npm run give -- <id|all> <сумма>'); process.exit(1); }
const p = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.DB_FILE || 'giftboost.db');
const db = new Database(p);
db.pragma('busy_timeout=5000');
const ids = who === 'all' ? db.prepare('SELECT id FROM users').all().map(r => r.id) : [Number(who)];
const give = db.transaction(() => {
  let n = 0;
  for (const id of ids) {
    if (db.prepare('UPDATE users SET bal=bal+? WHERE id=?').run(amt, id).changes) {
      db.prepare("INSERT INTO ledger(uid,type,amount,ref) VALUES(?,'gift',?,NULL)").run(id, amt); n++;
    }
  }
  return n;
});
const n = give();
console.log(n ? `Выдано ${amt} ★ игрокам: ${n}` : 'Игрок не найден. Сначала открой приложение, потом смотри id в `npm run stats`.');
