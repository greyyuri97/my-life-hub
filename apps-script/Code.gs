/**
 * My Life Hub – cloud sync API
 * Apps Script bound to the Google Sheet "My Life Hub".
 * Deploy as Web app: Execute as Me, Who has access: Anyone.
 */
const TABLES = {
  tasks: { sheet: 'Tasks', cols: ['id', 'date', 'item', 'remark', 'status', 'createdAt', 'updatedAt', 'deleted'] },
  quran: { sheet: 'Quran', cols: ['id', 'date', 'page', 'remark', 'createdAt', 'updatedAt', 'deleted'] },
  dars:  { sheet: 'Dars',  cols: ['id', 'date', 'event', 'note', 'createdAt', 'updatedAt', 'deleted'] },
  personal: { sheet: 'Personal', cols: ['id', 'date', 'note', 'createdAt', 'updatedAt', 'deleted'] },
  recipes: { sheet: 'Resepi', cols: ['id', 'date', 'tag', 'text', 'createdAt', 'updatedAt', 'deleted'] },
  dh: { sheet: 'Task DH', cols: ['id', 'date', 'tag', 'text', 'createdAt', 'updatedAt', 'deleted'] },
  puasa: { sheet: 'Puasa', cols: ['id', 'date', 'status', 'createdAt', 'updatedAt', 'deleted'] }
};
const PRAYERS = ['subuh', 'zohor', 'asar', 'maghrib', 'isyak'];
const TOKEN_TTL = 1800;          // 30 minutes
const MAX_FAILS = 5;
const LOCK_SECS = 300;           // 5 minutes after 5 wrong PINs
const KNOWN = ['Tasks', 'Quran', 'Dars', 'Personal', 'Resepi', 'Task DH', 'Puasa', 'Qadha', 'Meta', 'Settings'];

/* ---------- one-time setup (run from the editor) ---------- */
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABLES).forEach(function (k) { ensureSheet_(ss, TABLES[k].sheet, TABLES[k].cols); });
  const q = ensureSheet_(ss, 'Qadha', ['prayer', 'initial', 'remaining', 'updatedAt']);
  if (q.getLastRow() < 2) {
    q.getRange(2, 1, PRAYERS.length, 4).setNumberFormat('@')
      .setValues(PRAYERS.map(function (p) { return [p, '0', '0', '0']; }));
  }
  const meta = ensureSheet_(ss, 'Meta', ['key', 'value']);
  if (!kvGet_(meta, 'qadhaHistory')) kvSet_(meta, 'qadhaHistory', '[]');
  if (!kvGet_(meta, 'historyUpdatedAt')) kvSet_(meta, 'historyUpdatedAt', '0');
  const st = ensureSheet_(ss, 'Settings', ['key', 'value']);
  if (!kvGet_(st, 'pin')) throw new Error('Set your PIN by hand: Sheet tab Settings, key = pin.');
  ss.getSheets().forEach(function (sh) {
    if (KNOWN.indexOf(sh.getName()) < 0 && sh.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sh);
  });
  bumpRev_();
  return 'Setup complete';
}

/* ---------- web app entry points ---------- */
function doGet(e) {
  const a = (e && e.parameter && e.parameter.action) || '';
  try {
    if (a === 'rev') return json_({ ok: true, rev: getRev_() });
    if (a === 'getAll') return json_({ ok: false, code: 'AUTH', msg: 'PIN required.' });
    return json_({ ok: true, msg: 'My Life Hub API is running' });
  } catch (err) {
    return json_({ ok: false, msg: String(err) });
  }
}

function doPost(e) {
  let b = {};
  try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, msg: 'Bad request' }); }
  try {
    if (b.action === 'auth') return json_(auth_(b.pin));
    if (b.action === 'push') return json_(push_(b));
    if (b.action === 'getAll') {
      if (!checkToken_(b.token)) return json_({ ok: false, code: 'AUTH', msg: 'Please enter your PIN again.' });
      return json_({ ok: true, rev: getRev_(), data: readAll_() });
    }
    return json_({ ok: false, msg: 'Unknown action' });
  } catch (err) {
    return json_({ ok: false, msg: String(err) });
  }
}

/* ---------- PIN + token ---------- */
function auth_(pin) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('pinFails') || 0);
  if (fails >= MAX_FAILS) return { ok: false, code: 'LOCKED', msg: 'Too many wrong attempts. Try again in 5 minutes.' };
  const st = SpreadsheetApp.getActive().getSheetByName('Settings');
  const real = String(kvGet_(st, 'pin') || '').replace(/^'/, '').padStart(4, '0');
  if (String(pin || '') !== real) {
    cache.put('pinFails', String(fails + 1), LOCK_SECS);
    return { ok: false, code: 'PIN', msg: 'Wrong PIN.' };
  }
  cache.remove('pinFails');
  const token = Utilities.getUuid();
  cache.put('tok_' + token, '1', TOKEN_TTL);
  return { ok: true, token: token, ttl: TOKEN_TTL };
}

function checkToken_(tok) {
  if (!tok) return false;
  const c = CacheService.getScriptCache();
  if (!c.get('tok_' + tok)) return false;
  c.put('tok_' + tok, '1', TOKEN_TTL);
  return true;
}

/* ---------- writes ---------- */
function push_(b) {
  if (!checkToken_(b.token)) return { ok: false, code: 'AUTH', msg: 'Please enter your PIN again.' };
  const ops = Array.isArray(b.ops) ? b.ops.slice(0, 500) : [];
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActive();
    Object.keys(TABLES).forEach(function (key) {
      const recs = ops.filter(function (o) { return o && o.type === 'upsert' && o.table === key && o.rec && o.rec.id; })
                      .map(function (o) { return o.rec; });
      if (recs.length) upsertRows_(ss, key, recs);
    });

    const qOps = ops.filter(function (o) { return o && o.type === 'qadha' && PRAYERS.indexOf(o.prayer) >= 0; });
    if (qOps.length) {
      const sh = ss.getSheetByName('Qadha');
      const v = sh.getDataRange().getDisplayValues();
      qOps.forEach(function (o) {
        for (let i = 1; i < v.length; i++) {
          if (v[i][0] !== o.prayer) continue;
          if (Number(v[i][3]) > Number(o.updatedAt)) return;
          const row = [o.prayer,
            String(Math.max(0, parseInt(o.initial, 10) || 0)),
            String(Math.max(0, parseInt(o.remaining, 10) || 0)),
            String(Number(o.updatedAt) || Date.now())];
          sh.getRange(i + 1, 1, 1, 4).setNumberFormat('@').setValues([row]);
          v[i] = row;
          return;
        }
      });
    }

    const hOps = ops.filter(function (o) { return o && o.type === 'history' && Array.isArray(o.history); });
    if (hOps.length) {
      const h = hOps[hOps.length - 1];
      const meta = ss.getSheetByName('Meta');
      if (Number(kvGet_(meta, 'historyUpdatedAt')) <= Number(h.updatedAt)) {
        kvSet_(meta, 'qadhaHistory', JSON.stringify(h.history.slice(-20)));
        kvSet_(meta, 'historyUpdatedAt', String(Number(h.updatedAt) || Date.now()));
      }
    }

    SpreadsheetApp.flush();
    const rev = bumpRev_();
    return { ok: true, rev: rev, data: readAll_() };
  } finally {
    lock.releaseLock();
  }
}

function upsertRows_(ss, key, recs) {
  const t = TABLES[key];
  const sh = ss.getSheetByName(t.sheet) || ensureSheet_(ss, t.sheet, t.cols);
  const last = {};
  recs.forEach(function (r) { last[String(r.id)] = r; });   // same id twice in one batch: keep the latest
  const v = sh.getDataRange().getDisplayValues();
  const idx = {};
  for (let i = 1; i < v.length; i++) if (v[i][0]) idx[v[i][0]] = i;
  const ui = t.cols.indexOf('updatedAt');
  const appends = [];
  Object.keys(last).forEach(function (id) {
    const r = last[id];
    const row = t.cols.map(function (c) { return c === 'deleted' ? (r.deleted ? '1' : '') : safe_(r[c]); });
    const i = idx[id];
    if (i !== undefined) {
      if (Number(v[i][ui]) > Number(r.updatedAt)) return;        // a newer edit already saved
      sh.getRange(i + 1, 1, 1, t.cols.length).setNumberFormat('@').setValues([row]);
    } else {
      appends.push(row);
    }
  });
  if (appends.length) {
    const start = sh.getLastRow() + 1;
    sh.getRange(start, 1, appends.length, t.cols.length).setNumberFormat('@').setValues(appends);
  }
}

/* ---------- reads ---------- */
function readTable_(key) {
  const t = TABLES[key];
  const sh = SpreadsheetApp.getActive().getSheetByName(t.sheet);
  if (!sh) return [];
  const v = sh.getDataRange().getDisplayValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    if (!v[i][0]) continue;
    const o = {};
    t.cols.forEach(function (c, j) { o[c] = unq_(v[i][j]); });
    if (o.deleted === '1') continue;
    delete o.deleted;
    out.push(o);
  }
  return out;
}

function readAll_() {
  const ss = SpreadsheetApp.getActive();
  const qv = ss.getSheetByName('Qadha').getDataRange().getDisplayValues();
  const qadha = {};
  for (let i = 1; i < qv.length; i++) {
    if (qv[i][0]) qadha[qv[i][0]] = { initial: Number(qv[i][1]) || 0, remaining: Number(qv[i][2]) || 0 };
  }
  let history = [];
  try { history = JSON.parse(kvGet_(ss.getSheetByName('Meta'), 'qadhaHistory') || '[]'); } catch (e) { history = []; }
  return { tasks: readTable_('tasks'), quran: readTable_('quran'), dars: readTable_('dars'), personal: readTable_('personal'), recipes: readTable_('recipes'), dh: readTable_('dh'), puasa: readTable_('puasa'), qadha: qadha, history: history };
}

/* ---------- helpers ---------- */
function ensureSheet_(ss, name, cols) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  sh.getRange(1, 1, sh.getMaxRows(), cols.length).setNumberFormat('@');
  sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}
function kvGet_(sh, key) {
  const v = sh.getDataRange().getDisplayValues();
  for (let i = 1; i < v.length; i++) if (v[i][0] === key) return unq_(v[i][1]);
  return '';
}
function kvSet_(sh, key, val) {
  const v = sh.getDataRange().getDisplayValues();
  for (let i = 1; i < v.length; i++) {
    if (v[i][0] === key) { sh.getRange(i + 1, 2).setNumberFormat('@').setValue(safe_(val)); return; }
  }
  sh.getRange(sh.getLastRow() + 1, 1, 1, 2).setNumberFormat('@').setValues([[key, safe_(val)]]);
}
function safe_(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;     // stop text being read as a formula
}
function unq_(s) { return String(s).replace(/^'/, ''); }
function getRev_() { return Number(PropertiesService.getScriptProperties().getProperty('rev') || 0); }
function bumpRev_() {
  const r = getRev_() + 1;
  PropertiesService.getScriptProperties().setProperty('rev', String(r));
  return r;
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
