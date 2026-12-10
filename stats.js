// Статистика игроков из БД: npm run stats
import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const p = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.DB_FILE || 'giftboost.db');
const db = new Database(p, { readonly: true });
const d = ts => ts ? new Date(ts * 1000).toISOString().slice(0, 16).replace('T', ' ') : '—';
const rows = db.prepare('SELECT * FROM users ORDER BY deposited DESC, played DESC').all();
console.log(`БД: ${p}\nИгроков: ${rows.length}\n`);
console.table(rows.map(u => ({
  id: u.id, имя: u.name, ник: u.username ? '@' + u.username : '—', баланс: u.bal, пополнил: u.deposited, вывел: u.withdrawn,
  игр: u.played, итог: u.won, лучший: u.best, регистрация: d(u.created), был: d(u.last_seen),
})));
const t = db.prepare('SELECT COALESCE(SUM(deposited),0) dep, COALESCE(SUM(withdrawn),0) wd, COALESCE(SUM(bal),0) bal FROM users').get();
console.log(`Всего пополнено: ${t.dep} ★ · выведено: ${t.wd} ★ · на балансах: ${t.bal} ★`);
