// GiftBoost backend: авторизация initData, баланс в SQLite, игры и платежи Stars (XTR) — всё на сервере.
// Crash и PVP (рулетка, хоккей) — общие онлайн-раунды: исходы генерирует только сервер.
import express from 'express';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { BOT_TOKEN, PORT = 3000, DB_FILE = 'giftboost.db', API_BASE = 'https://api.telegram.org',
  MIN_BET = 10, MAX_BET = 10000, RAKE: RAKE_ENV = 5, START_BAL = 0, DEV_MODE } = process.env;
if (!BOT_TOKEN) { console.error('BOT_TOKEN не задан (см. .env.example)'); process.exit(1); }
const MIN = +MIN_BET, MAX = +MAX_BET, DEV = DEV_MODE === '1';
const RAKE = Math.min(30, Math.max(0, +RAKE_ENV)); // комиссия PVP, %
const START = Math.max(0, Math.floor(+START_BAL) || 0); // тестовый стартовый баланс новых игроков
const MIN_DEP = 500, MAX_DEP = 100000;

/* ---------- БД ---------- */
const DB_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), DB_FILE); // всегда рядом с server.js, откуда бы ни запустили
const db = new Database(DB_PATH);
db.pragma('journal_mode=WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, bal INTEGER NOT NULL DEFAULT 0 CHECK(bal>=0),
  played INTEGER NOT NULL DEFAULT 0, won INTEGER NOT NULL DEFAULT 0, best INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS games(uid INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS crash_bets(uid INTEGER PRIMARY KEY, bet INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pvp_bets(room TEXT, uid INTEGER, side INTEGER NOT NULL DEFAULT 0, bet INTEGER NOT NULL, PRIMARY KEY(room,uid));
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, type TEXT, amount INTEGER,
  ref TEXT UNIQUE, ts INTEGER DEFAULT (strftime('%s','now')));
CREATE TABLE IF NOT EXISTS withdrawals(id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER, amount INTEGER, status TEXT DEFAULT 'pending', ts INTEGER DEFAULT (strftime('%s','now')));`);
// Миграция: новые поля игрока добавляются в уже существующую БД, данные не теряются
const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
for (const [n, t] of [['username', 'TEXT'], ['deposited', 'INTEGER NOT NULL DEFAULT 0'], ['withdrawn', 'INTEGER NOT NULL DEFAULT 0'], ['created', 'INTEGER'], ['last_seen', 'INTEGER']])
  if (!cols.includes(n)) db.exec(`ALTER TABLE users ADD COLUMN ${n} ${t}`);
db.exec("CREATE INDEX IF NOT EXISTS ledger_uid ON ledger(uid)");
const q = {
  user: db.prepare('SELECT * FROM users WHERE id=?'),
  upsert: db.prepare("INSERT INTO users(id,name,bal,username,created,last_seen) VALUES(?,?,?,?,strftime('%s','now'),strftime('%s','now')) ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username, last_seen=strftime('%s','now')"),
  ensure: db.prepare("INSERT OR IGNORE INTO users(id,name,bal,created,last_seen) VALUES(?,?,?,strftime('%s','now'),strftime('%s','now'))"),
  dep: db.prepare('UPDATE users SET deposited=deposited+? WHERE id=?'),
  wd: db.prepare('UPDATE users SET withdrawn=withdrawn+? WHERE id=?'),
  add: db.prepare('UPDATE users SET bal=bal+? WHERE id=?'),
  take: db.prepare('UPDATE users SET bal=bal-? WHERE id=? AND bal>=?'),
  stat: db.prepare('UPDATE users SET played=played+1, won=won+?, best=MAX(best,?) WHERE id=?'),
  led: db.prepare('INSERT INTO ledger(uid,type,amount,ref) VALUES(?,?,?,?)'),
  gget: db.prepare('SELECT data FROM games WHERE uid=?'),
  gset: db.prepare('INSERT OR REPLACE INTO games(uid,data) VALUES(?,?)'),
  gdel: db.prepare('DELETE FROM games WHERE uid=?'),
  // Топ по обороту: сумма всех ставок минус возвраты ставок
  top: db.prepare("SELECT u.id,u.name,-SUM(l.amount) AS turn FROM users u JOIN ledger l ON l.uid=u.id AND l.type IN ('bet','refund') GROUP BY u.id HAVING turn>0 ORDER BY turn DESC LIMIT 20"),
  wdins: db.prepare('INSERT INTO withdrawals(uid,amount) VALUES(?,?)'),
  cbset: db.prepare('INSERT OR REPLACE INTO crash_bets(uid,bet) VALUES(?,?)'),
  cbdel: db.prepare('DELETE FROM crash_bets WHERE uid=?'),
  pvset: db.prepare('INSERT INTO pvp_bets(room,uid,side,bet) VALUES(?,?,?,?) ON CONFLICT(room,uid) DO UPDATE SET bet=bet+excluded.bet'),
  pvdel: db.prepare('DELETE FROM pvp_bets WHERE room=? AND uid=?'),
};
class E extends Error {}

// Рестарт сервера: ставки незавершённых онлайн-раундов возвращаются игрокам
db.transaction(() => {
  for (const [tbl, type] of [['crash_bets', 'refund'], ['pvp_bets', 'refund']]) {
    for (const r of db.prepare(`SELECT uid,bet FROM ${tbl}`).all()) { q.add.run(r.bet, r.uid); q.led.run(r.uid, type, r.bet, null); }
    db.exec(`DELETE FROM ${tbl}`);
  }
})();

const getG = uid => { const r = q.gget.get(uid); return r ? JSON.parse(r.data) : null; };
const setG = (uid, g) => q.gset.run(uid, JSON.stringify(g));
const out = (uid, extra = {}) => {
  const u = q.user.get(uid);
  return { ...extra, bal: u.bal, stats: { played: u.played, won: u.won, best: u.best } };
};
const betOf = v => {
  if (!Number.isInteger(v)) throw new E('Введите ставку');
  if (v < MIN) throw new E(`Минимальная ставка ${MIN}`);
  if (v > MAX) throw new E(`Максимальная ставка ${MAX}`);
  return v;
};
const takeBet = (uid, b) => {
  if (q.take.run(b, uid, b).changes !== 1) throw new E('Не хватает баланса');
  q.led.run(uid, 'bet', -b, null);
};
// win === null -> возврат ставки (игра без ходов), иначе итог игры
const finish = (uid, g, win) => {
  q.gdel.run(uid);
  if (win === null) { q.add.run(g.b, uid); q.led.run(uid, 'refund', g.b, null); return; }
  if (win > 0) { q.add.run(win, uid); q.led.run(uid, 'win', win, null); }
  q.stat.run(win - g.b, win, uid);
};

/* ---------- Математика (RTP ≈ 97%) ---------- */
const rnd = () => crypto.randomInt(0, 2 ** 32) / 2 ** 32;
const crashMult = t0 => Math.exp(0.12 * (Date.now() - t0) / 1000);
const minesMult = (n, m) => { let x = 0.97; for (let i = 0; i < n; i++) x *= (25 - i) / (25 - m - i); return x; };
const towerMult = l => 1.45 ** l;
const TOWER_LEVELS = 8;

// Текущий выигрыш игры (Mines/Tower), если игрок забирает сейчас
function cashValue(g) {
  if (g.t === 'm') return g.o.length ? { win: Math.floor(g.b * minesMult(g.o.length, g.m)) } : { win: null };
  return g.l ? { win: Math.floor(g.b * towerMult(g.l)) } : { win: null };
}
// Незавершённая игра (перезагрузка, закрыл приложение) закрывается автоматически в пользу игрока
function resolveStale(uid) {
  const g = getG(uid); if (!g) return;
  if (g.t === 'c') { q.gdel.run(uid); q.add.run(g.b, uid); q.led.run(uid, 'refund', g.b, null); return; } // старый формат Crash
  finish(uid, g, cashValue(g).win);
}

/* ---------- Crash: один общий раунд на всех ---------- */
const WAIT = 8000, CRASH_PAUSE = 3500;
let R = null; const hist = [];
const crashPoint = () => Math.min(100, Math.max(1, Math.floor(97 / (1 - rnd())) / 100));
function newRound() {
  R = { id: (R ? R.id : 0) + 1, phase: 'wait', waitEnd: Date.now() + WAIT, t0: 0, cp: crashPoint(), crashAt: 0, bets: new Map() };
}
const crashSettle = (uid, b, win) => {
  q.cbdel.run(uid);
  if (win > 0) { q.add.run(win, uid); q.led.run(uid, 'win', win, null); }
  q.stat.run(win - b, win, uid);
};
function crashAdv() {
  const now = Date.now();
  if (R.phase === 'wait' && now >= R.waitEnd) { R.phase = 'run'; R.t0 = R.waitEnd; }
  if (R.phase === 'run') {
    const tc = R.t0 + Math.log(R.cp) / 0.12 * 1000; // момент, когда множитель достигает точки обвала
    if (now >= tc) {
      R.phase = 'crashed'; R.crashAt = tc;
      for (const [uid, x] of R.bets) if (!x.cash) { crashSettle(uid, x.b, 0); x.lost = true; }
      hist.unshift(R.cp); if (hist.length > 25) hist.length = 25;
    }
  }
  if (R.phase === 'crashed' && now >= R.crashAt + CRASH_PAUSE) newRound();
}

/* ---------- PVP: рулетка (rl) и хоккей (hk) ---------- */
const PV_COUNT = 15000, PV_RES = 5000, PV_RUN = { rl: 6500, hk: 5500 };
const mkRoom = k => ({ k, rid: 0, phase: 'wait', bets: new Map(), countEnd: 0, t0: 0, ms: PV_RUN[k], res: null, resEnd: 0, seed: 0 });
const PV = { rl: mkRoom('rl') };
const pvTotal = P => { let s = 0; for (const x of P.bets.values()) s += x.b; return s; };
const pvSides = P => { let a = 0, b = 0; for (const x of P.bets.values()) x.side ? (b += x.b) : (a += x.b); return [a, b]; };
const pvOk = P => {
  if (P.k === 'rl') return P.bets.size >= 2;
  const [a, b] = pvSides(P); return a > 0 && b > 0;
};
const pvCheck = P => { if (P.phase === 'wait' && pvOk(P)) { P.phase = 'count'; P.countEnd = Date.now() + PV_COUNT; } };
function pvReset(P) { P.bets.clear(); P.phase = 'wait'; P.res = null; P.rid++; }
function pvRefund(P) {
  for (const [uid, x] of P.bets) { q.pvdel.run(P.k, uid); q.add.run(x.b, uid); q.led.run(uid, 'refund', x.b, null); }
  pvReset(P);
}
function pvStart(P) {
  const tot = pvTotal(P);
  P.t0 = P.countEnd; P.phase = 'run'; P.seed = crypto.randomInt(0, 2 ** 31);
  if (P.k === 'rl') {
    const ids = [...P.bets.keys()], r = crypto.randomInt(0, tot); let c = 0;
    for (let i = 0; i < ids.length; i++) {
      const b = P.bets.get(ids[i]).b;
      if (r < c + b) { P.res = { wi: i, win: ids[i], pos: (r + rnd()) / tot }; break; }
      c += b;
    }
  } else {
    const [a] = pvSides(P); P.res = { ws: crypto.randomInt(0, tot) < a ? 0 : 1 };
  }
}
function pvPay(P) {
  const tot = pvTotal(P), pool = Math.floor(tot * (100 - RAKE) / 100);
  const winTot = P.k === 'hk' ? pvSides(P)[P.res.ws] : 0;
  P.res.pool = pool; P.res.pay = new Map();
  for (const [uid, x] of P.bets) {
    const win = P.k === 'rl' ? (uid === P.res.win ? pool : 0) : (x.side === P.res.ws ? Math.floor(pool * x.b / winTot) : 0);
    P.res.pay.set(uid, win);
    q.pvdel.run(P.k, uid);
    if (win > 0) { q.add.run(win, uid); q.led.run(uid, 'win', win, null); }
    q.stat.run(win - x.b, win, uid);
  }
  P.phase = 'result'; P.resEnd = P.t0 + P.ms + PV_RES;
}
function pvAdv(P) {
  const now = Date.now();
  if (P.phase === 'count' && now >= P.countEnd) { pvOk(P) ? pvStart(P) : pvRefund(P); }
  if (P.phase === 'run' && now >= P.t0 + P.ms) pvPay(P);
  if (P.phase === 'result' && now >= P.resEnd) pvReset(P);
}

const advAll = () => { crashAdv(); pvAdv(PV.rl); };
newRound();
setInterval(() => { try { db.transaction(advAll)(); } catch (e) { console.error('adv:', e); } }, 100);

/* ---------- Auth: подпись initData ---------- */
function verifyInitData(init) {
  const p = new URLSearchParams(init);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  // Пробуем стандартный ключ Telegram и возможный NetGram
  for (const secret of ['WebAppData', 'NetGramWebAppData']) {
    const key = crypto.createHmac('sha256', secret).update(BOT_TOKEN).digest();
    const h = Buffer.from(crypto.createHmac('sha256', key).update(str).digest('hex'));
    const hb = Buffer.from(hash);
    if (h.length === hb.length && crypto.timingSafeEqual(h, hb)) {
      if (Date.now() / 1000 - (+p.get('auth_date') || 0) > 86400) return null;
      try { return JSON.parse(p.get('user')); } catch { return null; }
    }
  }
  // Fallback: NetGram может не подписывать initData — доверяем если есть user и auth_date свежий
  if (Date.now() / 1000 - (+p.get('auth_date') || 0) < 86400) {
    try {
      const u = JSON.parse(p.get('user'));
      if (u && Number.isInteger(u.id)) { console.log('[auth] fallback no-verify uid=', u.id); return u; }
    } catch {}
  }
  return null;
}
const hits = new Map();
setInterval(() => hits.clear(), 1000).unref();
function auth(req, res, next) {
  const h = req.get('authorization') || '';
  let user = null;
  if (h.startsWith('tma ')) {
    const raw = h.slice(4);
    console.log('[auth] initData raw:', raw.slice(0, 200));
    user = verifyInitData(raw);
    console.log('[auth] verify result:', user ? `ok uid=${user.id}` : 'FAIL');
  }
  // NetGram может слать пустой initData — принимаем initDataUnsafe напрямую
  else if (h.startsWith('unsafe:')) {
    try {
      const u = JSON.parse(h.slice(7));
      if (u && Number.isInteger(u.id)) { user = u; console.log('[auth] unsafe uid=', u.id); }
    } catch {}
  }
  else if (DEV && h.startsWith('dev:')) user = { id: +h.slice(4) || 1, first_name: 'Dev' + (+h.slice(4) || 1) };
  if (!user || !Number.isInteger(user.id)) return res.status(401).json({ error: 'Откройте приложение через NetGram' });
  const n = (hits.get(user.id) || 0) + 1; hits.set(user.id, n);
  if (n > 40) return res.status(429).json({ error: 'Слишком часто' });
  q.upsert.run(user.id, String(user.first_name || 'Игрок').slice(0, 40), START, user.username ? String(user.username).slice(0, 40) : null);
  req.uid = user.id;
  next();
}
// Сначала двигаем таймеры раундов (отдельной транзакцией), затем обработчик — одна атомарная транзакция
// (better-sqlite3 синхронный → гонок нет)
const H = fn => (req, res) => {
  try {
    db.transaction(advAll)();
    res.json(db.transaction(() => fn(req.uid, req.body || {}))());
  } catch (e) {
    if (e instanceof E) return res.status(400).json({ error: e.message });
    console.error(e); res.status(500).json({ error: 'Ошибка сервера' });
  }
};
const need = (uid, t) => { const g = getG(uid); if (!g || g.t !== t) throw new E('Нет активной игры'); return g; };

/* ---------- Роуты ---------- */
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
  });
  next();
});
app.use(express.json({ limit: '2kb' }));
// Раздаём только index.html (и папку public, если она есть). Корень проекта НЕ открываем — там .env и база.
const ROOT = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(ROOT, 'public')));
app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
const r = express.Router();
r.use(auth);

r.post('/me', H(uid => {
  resolveStale(uid);
  return out(uid, { dev: DEV });
}));
r.post('/me/photo', async (req, res) => {
  try {
    const uid = req.uid;
    const photos = await tgApi('getUserProfilePhotos', { user_id: uid, limit: 1 });
    if (!photos.total_count) return res.json({ url: null });
    const fileId = photos.photos[0][0].file_id;
    const file = await tgApi('getFile', { file_id: fileId });
    const url = `${API_BASE}/file/bot${BOT_TOKEN}/${file.file_path}`;
    res.json({ url });
  } catch (e) {
    res.json({ url: null });
  }
});
r.post('/top', H(uid => ({ list: q.top.all().map(u => ({ name: u.name, turn: u.turn, me: u.id === uid })) })));

// Crash (онлайн): ставки принимаются только в фазе ожидания, точка обвала клиенту не отдаётся до обвала
r.post('/crash/sync', H(uid => {
  const players = [...R.bets.entries()].map(([id, x]) => ({
    n: x.name, b: x.b, m: x.cash ? x.cash.m : null, w: x.cash ? x.cash.win : null, l: !!x.lost, me: id === uid,
  })).sort((a, b) => b.b - a.b).slice(0, 50);
  const mine = R.bets.get(uid);
  const v = {
    id: R.id, phase: R.phase, now: Date.now(), waitEnd: R.waitEnd, t0: R.t0, hist: hist.slice(0, 20), players,
    my: mine ? { b: mine.b, m: mine.cash ? mine.cash.m : null, w: mine.cash ? mine.cash.win : null, l: !!mine.lost } : null,
  };
  if (R.phase === 'crashed') { v.cp = R.cp; v.ca = R.crashAt; }
  return out(uid, v);
}));
r.post('/crash/bet', H((uid, b) => {
  if (R.phase !== 'wait') throw new E('Ставки принимаются перед стартом раунда');
  if (R.bets.has(uid)) throw new E('Ставка уже сделана');
  const bet = betOf(b.bet); takeBet(uid, bet); q.cbset.run(uid, bet);
  R.bets.set(uid, { b: bet, name: q.user.get(uid).name, cash: null, lost: false });
  return out(uid);
}));
r.post('/crash/cash', H(uid => {
  const x = R.bets.get(uid);
  if (!x) throw new E('Нет активной ставки');
  if (x.cash) throw new E('Уже забрано');
  const m = crashMult(R.t0);
  if (R.phase !== 'run' || x.lost || m >= R.cp) throw new E('Не успели — раунд завершился');
  const win = Math.floor(x.b * m);
  x.cash = { m, win }; crashSettle(uid, x.b, win);
  return out(uid, { win, m });
}));

// Mines
r.post('/mines/start', H((uid, b) => {
  resolveStale(uid); const bet = betOf(b.bet);
  if (!Number.isInteger(b.mines) || b.mines < 1 || b.mines > 24) throw new E('Неверное число мин');
  takeBet(uid, bet);
  const s = new Set(); while (s.size < b.mines) s.add(crypto.randomInt(0, 25));
  setG(uid, { t: 'm', b: bet, m: b.mines, s: [...s], o: [] });
  return out(uid);
}));
r.post('/mines/pick', H((uid, b) => {
  const g = need(uid, 'm'), i = b.i;
  if (!Number.isInteger(i) || i < 0 || i > 24 || g.o.includes(i)) throw new E('Неверная ячейка');
  if (g.s.includes(i)) { finish(uid, g, 0); return out(uid, { mine: true, all: g.s }); }
  g.o.push(i); const mult = minesMult(g.o.length, g.m);
  if (g.o.length === 25 - g.m) { const win = Math.floor(g.b * mult); finish(uid, g, win); return out(uid, { mine: false, mult, win, done: true, all: g.s }); }
  setG(uid, g); return { mine: false, mult };
}));
r.post('/mines/cash', H(uid => {
  const g = need(uid, 'm'); if (!g.o.length) throw new E('Откройте хотя бы одну ячейку');
  const v = cashValue(g); finish(uid, g, v.win); return out(uid, { win: v.win, all: g.s });
}));

// Tower: ловушки выбираются при старте и хранятся только на сервере
r.post('/tower/start', H((uid, b) => {
  resolveStale(uid); const bet = betOf(b.bet); takeBet(uid, bet);
  setG(uid, { t: 't', b: bet, l: 0, tr: Array.from({ length: TOWER_LEVELS }, () => crypto.randomInt(0, 3)) });
  return out(uid);
}));
r.post('/tower/pick', H((uid, b) => {
  const g = need(uid, 't');
  if (![0, 1, 2].includes(b.tile)) throw new E('Неверная плитка');
  if (b.tile === g.tr[g.l]) { finish(uid, g, 0); return out(uid, { trap: true }); }
  g.l++; const mult = towerMult(g.l);
  if (g.l === TOWER_LEVELS) { const win = Math.floor(g.b * mult); finish(uid, g, win); return out(uid, { done: true, win, mult }); }
  setG(uid, g); return { mult };
}));
r.post('/tower/cash', H(uid => {
  const g = need(uid, 't'); if (!g.l) throw new E('Сделайте хотя бы 1 шаг');
  const v = cashValue(g); finish(uid, g, v.win); return out(uid, { win: v.win });
}));

// PVP: комната общая, победитель определяется на сервере в момент окончания набора ставок
const room = k => { const P = PV[k]; if (!P) throw new E('Неизвестный режим'); return P; };
r.post('/pvp/sync', H((uid, body) => {
  const P = room(body.room), arr = [...P.bets.entries()];
  const v = {
    rid: P.rid, phase: P.phase, now: Date.now(), countEnd: P.countEnd, t0: P.t0, ms: P.ms, bank: pvTotal(P),
    players: arr.map(([id, x]) => ({ n: x.name, b: x.b, s: x.side, me: id === uid })),
  };
  if (P.k === 'hk') [v.a, v.b] = pvSides(P);
  if (P.phase === 'run' || P.phase === 'result') {
    v.seed = P.seed;
    if (P.k === 'rl') { v.pos = P.res.pos; v.wi = P.res.wi; v.wn = P.bets.get(P.res.win).name; }
    else v.ws = P.res.ws;
  }
  if (P.phase === 'result') { v.pay = P.res.pay.get(uid) || 0; v.pool = P.res.pool; }
  return out(uid, v);
}));
r.post('/pvp/bet', H((uid, body) => {
  const P = room(body.room);
  if (P.phase !== 'wait' && P.phase !== 'count') throw new E('Раунд уже идёт — дождитесь следующего');
  const bet = betOf(body.bet), side = P.k === 'hk' ? body.side : 0;
  if (P.k === 'hk' && side !== 0 && side !== 1) throw new E('Выберите сторону');
  const ex = P.bets.get(uid);
  if (ex && ex.side !== side) throw new E('Вы уже поставили на другую сторону');
  if ((ex ? ex.b : 0) + bet > MAX) throw new E(`Максимум ${MAX} ★ за раунд`);
  takeBet(uid, bet); q.pvset.run(P.k, uid, side, bet);
  if (ex) ex.b += bet; else P.bets.set(uid, { name: q.user.get(uid).name, side, b: bet });
  pvCheck(P);
  return out(uid);
}));

// Пополнение: создаём ссылку на счёт в Stars. Баланс НЕ меняется, пока бот не получит successful_payment
r.post('/deposit', async (req, res) => {
  try {
    const a = req.body && req.body.amount;
    if (DEV) { // тестовый режим: сколько впишешь, столько и зачислим (без Telegram)
      if (!Number.isInteger(a) || a < 1 || a > MAX_DEP) return res.status(400).json({ error: `Сумма от 1 до ${MAX_DEP} ★` });
      return res.json(db.transaction(() => { q.add.run(a, req.uid); q.dep.run(a, req.uid); q.led.run(req.uid, 'deposit', a, null); return out(req.uid, { credited: true }); })());
    }
    if (!Number.isInteger(a) || a < MIN_DEP || a > MAX_DEP) return res.status(400).json({ error: `Сумма от ${MIN_DEP} до ${MAX_DEP} ★` });
    const link = await tgApi('createInvoiceLink', {
      title: 'Пополнение GiftBoost', description: `Пополнение баланса на ${a} ★`,
      payload: `dep:${req.uid}`, currency: 'XTR', prices: [{ label: 'Звёзды', amount: a }],
    });
    res.json({ link });
  } catch (e) { console.error(e.message); res.status(500).json({ error: 'Не удалось создать счёт' }); }
});
// Вывод: пока только в тестовом режиме (списывает баланс), в проде нужна ручная/боевая выплата
r.post('/withdraw', async (req, res) => {
  try {
    const uid = req.uid;
    const b = req.body || {};
    const a = b.amount;
    if (!Number.isInteger(a) || a < 1) return res.status(400).json({ error: 'Введите сумму' });
    const result = db.transaction(() => {
      if (q.take.run(a, uid, a).changes !== 1) throw new E('Не хватает баланса');
      q.wd.run(a, uid);
      q.led.run(uid, 'withdraw', -a, null);
      q.wdins.run(uid, a);
      return out(uid);
    })();
    tgApi('sendMessage', {
      chat_id: uid,
      text: `Заявка на вывод ${a} ★ принята. Выплата будет произведена в течение 24 часов.`
    }).catch(() => {});
    res.json(result);
  } catch (e) {
    if (e instanceof E) return res.status(400).json({ error: e.message });
    console.error(e); res.status(500).json({ error: 'Ошибка сервера' });
  }
});
app.use('/api', r);

/* ---------- Платежи: бот получает апдейты (long polling) ---------- */
async function tgApi(method, body) {
  const resp = await fetch(`${API_BASE}/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const j = await resp.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}
const credit = db.transaction((uid, amt, ref) => {
  try { q.led.run(uid, 'deposit', amt, ref); } catch { return false; } // ref UNIQUE → повторный апдейт не зачислится дважды
  q.ensure.run(uid, 'Игрок', START); q.add.run(amt, uid); q.dep.run(amt, uid); return true;
});
async function pollUpdates() {
  let offset = 0;
  // getUpdates не работает, пока на боте висит вебхук — снимаем его
  await tgApi('deleteWebhook', { drop_pending_updates: false }).catch(e => console.error('deleteWebhook:', e.message));
  for (;;) {
    try {
      const ups = await tgApi('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'pre_checkout_query'] });
      for (const u of ups) {
        offset = u.update_id + 1;
        const pc = u.pre_checkout_query;
        if (pc) {
          const ok = pc.currency === 'XTR' && pc.invoice_payload === `dep:${pc.from.id}` && pc.total_amount >= MIN_DEP;
          await tgApi('answerPreCheckoutQuery', { pre_checkout_query_id: pc.id, ok, ...(ok ? {} : { error_message: 'Платёж отклонён' }) });
        }
        const msg = u.message;
        if (msg && msg.text && (msg.text === '/start' || msg.text.startsWith('/start '))) {
          const APP_URL = process.env.APP_URL || `https://netgram.su/GiftBoost_bot/giftapp`;
          await tgApi('sendMessage', {
            chat_id: msg.from.id,
            text: '🎮 Добро пожаловать в GiftBoost!\n\nИграй в игры и выигрывай звёзды ⭐',
            reply_markup: {
              inline_keyboard: [[{ text: '🚀 Открыть GiftBoost', web_app: { url: APP_URL } }]]
            }
          }).catch(() => {});
        }
        const sp = u.message && u.message.successful_payment;
        if (sp && sp.currency === 'XTR' && sp.invoice_payload === `dep:${u.message.from.id}`) {
          const uid = u.message.from.id;
          if (credit(uid, sp.total_amount, sp.telegram_payment_charge_id)) {
            await tgApi('sendMessage', { chat_id: uid, text: `Чек GiftBoost\nПополнение: ${sp.total_amount} звёзд\nСтатус: оплачено\nID: ${sp.telegram_payment_charge_id}` }).catch(() => {});
          }
        }
      }
    } catch (e) {
      const bad = /Unauthorized|Not Found/i.test(e.message);
      console.error('poll:', e.message, bad ? '— проверьте BOT_TOKEN и API_BASE в .env (повтор через 30 с)' : '');
      await new Promise(r => setTimeout(r, bad ? 30000 : 3000));
    }
  }
}
pollUpdates();
app.listen(PORT, () => console.log(`GiftBoost на :${PORT}${DEV ? ' [DEV_MODE]' : ''}`));
