const fs = require('fs');
const path = require('path');
const { CONFIG } = require('./config');
const { timingSafeEqualStr } = require('./crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const ANALYSIS_TTL_MS = 15 * 60 * 1000;

function actorKeyFor(email, deviceId, ip) {
  return email ? `u:${email.toLowerCase()}` : `g:${deviceId}:${ip}`;
}

function isProActive(user, now = Date.now()) {
  return Boolean(user && typeof user.proExpiresAt === 'number' && user.proExpiresAt > now);
}

function buildQuotaSnapshot({ email, user, guestUsed, dailyOcrUsed, now = Date.now() }) {
  const pro = isProActive(user, now);
  if (email && user) {
    const freeTotal = typeof user.freeTotal === 'number' ? user.freeTotal : CONFIG.userFreeBonus;
    const used = Math.max(0, user.used || 0);
    const ocrLimit = CONFIG.maxDailyOcr;
    const ocrRemaining = Math.max(0, ocrLimit - dailyOcrUsed);
    return {
      loggedIn: true,
      email: user.email,
      nickname: user.nickname || '',
      plan: pro ? 'pro' : 'free',
      proExpiresAt: pro ? new Date(user.proExpiresAt).toISOString() : null,
      remaining: pro ? 999999 : Math.max(0, freeTotal - used),
      freeTotal,
      dailyOcrUsed,
      dailyOcrLimit: ocrLimit,
      dailyOcrRemaining: ocrRemaining
    };
  }
  const freeTotal = CONFIG.guestTrialCount;
  const ocrLimit = CONFIG.maxDailyOcrGuest;
  return {
    loggedIn: false,
    email: null,
    nickname: '',
    plan: 'guest',
    proExpiresAt: null,
    remaining: Math.max(0, freeTotal - guestUsed),
    freeTotal,
    dailyOcrUsed,
    dailyOcrLimit: ocrLimit,
    dailyOcrRemaining: Math.max(0, ocrLimit - dailyOcrUsed)
  };
}

// ============================================================================
// DRIVER 1: SQLite (Node 22+ built-in node:sqlite, zero native dependencies)
// ============================================================================
function createSqliteStore(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      nickname TEXT DEFAULT '',
      free_total INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      pro_expires_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS guests (
      key TEXT PRIMARY KEY,
      used INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ocr_daily (
      key TEXT PRIMARY KEY,
      used INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS otps (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL,
      sent_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      reset_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vip_cards (
      code TEXT PRIMARY KEY,
      days INTEGER NOT NULL,
      redeemed_by TEXT,
      redeemed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS analysis_sessions (
      session_key TEXT PRIMARY KEY,
      charged INTEGER NOT NULL DEFAULT 1,
      refunded INTEGER NOT NULL DEFAULT 0,
      stage1_state TEXT,
      stage2_state TEXT,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS virtual_orders (
      out_trade_no TEXT PRIMARY KEY,
      wx_order_id TEXT UNIQUE,
      email TEXT NOT NULL,
      openid TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      days INTEGER NOT NULL,
      goods_price INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      paid_at INTEGER
    );
  `);

  // Safe migration for existing SQLite databases created before nickname column
  try { db.exec("ALTER TABLE users ADD COLUMN nickname TEXT DEFAULT ''"); } catch {}

  function withTx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function rowToUser(row) {
    if (!row) return null;
    return {
      email: row.email,
      nickname: row.nickname || '',
      freeTotal: row.free_total,
      used: row.used,
      proExpiresAt: row.pro_expires_at || null,
      createdAt: row.created_at
    };
  }

  function readGuestUsed(deviceId, ip) {
    const dev = db.prepare('SELECT used FROM guests WHERE key = ?').get(`d:${deviceId}`);
    const ipRow = db.prepare('SELECT used FROM guests WHERE key = ?').get(`i:${ip}`);
    return Math.max(dev ? dev.used : 0, ipRow ? ipRow.used : 0);
  }

  function incGuestUsed(deviceId, ip, delta) {
    const now = Date.now();
    for (const k of [`d:${deviceId}`, `i:${ip}`]) {
      const row = db.prepare('SELECT used FROM guests WHERE key = ?').get(k);
      const next = Math.max(0, (row ? row.used : 0) + delta);
      if (row) {
        db.prepare('UPDATE guests SET used = ?, updated_at = ? WHERE key = ?').run(next, now, k);
      } else {
        db.prepare('INSERT INTO guests (key, used, updated_at) VALUES (?, ?, ?)').run(k, next, now);
      }
    }
  }

  function readOcrUsed(email, deviceId, ip, dateKey) {
    if (email) {
      const r = db.prepare('SELECT used FROM ocr_daily WHERE key = ?').get(`u:${email.toLowerCase()}:${dateKey}`);
      return r ? r.used : 0;
    }
    const d = db.prepare('SELECT used FROM ocr_daily WHERE key = ?').get(`d:${deviceId}:${dateKey}`);
    const i = db.prepare('SELECT used FROM ocr_daily WHERE key = ?').get(`i:${ip}:${dateKey}`);
    return Math.max(d ? d.used : 0, i ? i.used : 0);
  }

  function incOcrUsed(email, deviceId, ip, dateKey, delta) {
    const keys = email ? [`u:${email.toLowerCase()}:${dateKey}`] : [`d:${deviceId}:${dateKey}`, `i:${ip}:${dateKey}`];
    for (const k of keys) {
      const row = db.prepare('SELECT used FROM ocr_daily WHERE key = ?').get(k);
      const next = Math.max(0, (row ? row.used : 0) + delta);
      if (row) db.prepare('UPDATE ocr_daily SET used = ? WHERE key = ?').run(next, k);
      else db.prepare('INSERT INTO ocr_daily (key, used) VALUES (?, ?)').run(k, next);
    }
  }

  function snapshotSync({ email, deviceId, ip, dateKey }) {
    const cleanEmail = email ? email.toLowerCase() : null;
    const user = cleanEmail ? rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail)) : null;
    const guestUsed = cleanEmail ? 0 : readGuestUsed(deviceId, ip);
    const dailyOcrUsed = readOcrUsed(cleanEmail, deviceId, ip, dateKey);
    return buildQuotaSnapshot({ email: cleanEmail, user, guestUsed, dailyOcrUsed });
  }

  return {
    driverName: 'sqlite',
    close() { try { db.close(); } catch {} },

    async getUser(email) {
      return rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase()));
    },

    async getOrCreateUser(email, defaultFreeTotal = CONFIG.userFreeBonus) {
      const clean = String(email).toLowerCase();
      return withTx(() => {
        const existing = rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(clean));
        if (existing) return { user: existing, isNew: false };
        const now = Date.now();
        db.prepare('INSERT INTO users (email, free_total, used, pro_expires_at, created_at) VALUES (?, ?, 0, NULL, ?)')
          .run(clean, defaultFreeTotal, now);
        return {
          user: { email: clean, freeTotal: defaultFreeTotal, used: 0, proExpiresAt: null, createdAt: now },
          isNew: true
        };
      });
    },

    async getQuotaSnapshot(params) {
      return snapshotSync(params);
    },

    async reserveAnalysisCredit({ email, deviceId, ip, dateKey, analysisId, slot = 'single' }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      return withTx(() => {
        const now = Date.now();
        db.prepare('DELETE FROM analysis_sessions WHERE expires_at < ?').run(now);

        const user = cleanEmail ? rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail)) : null;
        if (cleanEmail && !user) {
          return { ok: false, code: 'NEED_LOGIN', error: '账号不存在，请重新登录', quota: snapshotSync({ email: null, deviceId, ip, dateKey }) };
        }

        if (isProActive(user, now)) {
          return { ok: true, charged: false, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
        }

        const isPaired = (slot === 'stage1' || slot === 'stage2') && Boolean(analysisId);
        const sessionKey = isPaired ? `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}` : null;

        if (isPaired) {
          const sess = db.prepare('SELECT * FROM analysis_sessions WHERE session_key = ?').get(sessionKey);
          if (sess && sess.charged === 1 && sess.refunded === 0) {
            const col = slot === 'stage1' ? 'stage1_state' : 'stage2_state';
            const curState = sess[col];
            // Allow complementary slot (null) or retrying a previously failed slot for free!
            if (!curState || curState === 'failed') {
              db.prepare(`UPDATE analysis_sessions SET ${col} = 'pending', expires_at = ? WHERE session_key = ?`)
                .run(now + ANALYSIS_TTL_MS, sessionKey);
              return { ok: true, charged: false, sharedSlot: true, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
            }
          }
        }

        const snapBefore = snapshotSync({ email: cleanEmail, deviceId, ip, dateKey });
        if (snapBefore.remaining <= 0) {
          return {
            ok: false,
            code: cleanEmail ? 'NEED_PRO' : 'NEED_LOGIN',
            error: cleanEmail
              ? '免费解析次数已用完，输入卡密即可解锁 Pro 无限次解析'
              : '游客免费体验次数已用完，登录邮箱立即再领 3 次免费解析！',
            quota: snapBefore
          };
        }

        if (cleanEmail) {
          db.prepare('UPDATE users SET used = used + 1 WHERE email = ?').run(cleanEmail);
        } else {
          incGuestUsed(deviceId, ip, 1);
        }

        if (isPaired) {
          const s1 = slot === 'stage1' ? 'pending' : null;
          const s2 = slot === 'stage2' ? 'pending' : null;
          db.prepare(`
            INSERT INTO analysis_sessions (session_key, charged, refunded, stage1_state, stage2_state, expires_at)
            VALUES (?, 1, 0, ?, ?, ?)
            ON CONFLICT(session_key) DO UPDATE SET charged = 1, refunded = 0, stage1_state = ?, stage2_state = ?, expires_at = ?
          `).run(sessionKey, s1, s2, now + ANALYSIS_TTL_MS, s1, s2, now + ANALYSIS_TTL_MS);
        }

        return { ok: true, charged: true, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
      });
    },

    async markAnalysisSlotDone({ email, deviceId, ip, analysisId, slot }) {
      if ((slot !== 'stage1' && slot !== 'stage2') || !analysisId) return;
      const cleanEmail = email ? email.toLowerCase() : null;
      const sessionKey = `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}`;
      const col = slot === 'stage1' ? 'stage1_state' : 'stage2_state';
      withTx(() => {
        db.prepare(`UPDATE analysis_sessions SET ${col} = 'done' WHERE session_key = ?`).run(sessionKey);
      });
    },

    async refundAnalysisCredit({ email, deviceId, ip, analysisId, slot = 'single', wasCharged = false }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      return withTx(() => {
        const user = cleanEmail ? rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail)) : null;
        if (isProActive(user)) return { refunded: false };

        if ((slot === 'stage1' || slot === 'stage2') && analysisId) {
          const sessionKey = `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}`;
          const sess = db.prepare('SELECT * FROM analysis_sessions WHERE session_key = ?').get(sessionKey);
          if (!sess) return { refunded: false };
          const col = slot === 'stage1' ? 'stage1_state' : 'stage2_state';
          const otherCol = slot === 'stage1' ? 'stage2_state' : 'stage1_state';
          db.prepare(`UPDATE analysis_sessions SET ${col} = 'failed' WHERE session_key = ?`).run(sessionKey);
          const otherState = sess[otherCol];
          if (sess.charged === 1 && sess.refunded === 0 && otherState !== 'done' && otherState !== 'pending') {
            db.prepare('UPDATE analysis_sessions SET refunded = 1 WHERE session_key = ?').run(sessionKey);
            if (cleanEmail) db.prepare('UPDATE users SET used = MAX(0, used - 1) WHERE email = ?').run(cleanEmail);
            else incGuestUsed(deviceId, ip, -1);
            return { refunded: true };
          }
          return { refunded: false };
        }

        if (!wasCharged) return { refunded: false };
        if (cleanEmail) db.prepare('UPDATE users SET used = MAX(0, used - 1) WHERE email = ?').run(cleanEmail);
        else incGuestUsed(deviceId, ip, -1);
        return { refunded: true };
      });
    },

    async reserveDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const limit = cleanEmail ? CONFIG.maxDailyOcr : CONFIG.maxDailyOcrGuest;
      return withTx(() => {
        const used = readOcrUsed(cleanEmail, deviceId, ip, dateKey);
        if (used >= limit) {
          return { ok: false, used, limit, remaining: 0 };
        }
        incOcrUsed(cleanEmail, deviceId, ip, dateKey, 1);
        return { ok: true, used: used + 1, limit, remaining: Math.max(0, limit - used - 1) };
      });
    },

    async refundDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      withTx(() => {
        incOcrUsed(cleanEmail, deviceId, ip, dateKey, -1);
      });
    },

    async checkAndStoreOtp({ email, ip, codeHash, ttlSec, cooldownSec, ipHourlyLimit }) {
      const clean = String(email).toLowerCase();
      return withTx(() => {
        const now = Date.now();
        const existingOtp = db.prepare('SELECT * FROM otps WHERE email = ?').get(clean);
        if (existingOtp && now - existingOtp.sent_at < cooldownSec * 1000) {
          const waitSec = Math.ceil((cooldownSec * 1000 - (now - existingOtp.sent_at)) / 1000);
          return { ok: false, statusCode: 429, error: `发送太频繁，请 ${waitSec} 秒后再试` };
        }

        const ipKey = `otp_ip:${ip}`;
        const rl = db.prepare('SELECT * FROM rate_limits WHERE key = ?').get(ipKey);
        if (rl && rl.reset_at > now) {
          if (rl.count >= ipHourlyLimit) {
            return { ok: false, statusCode: 429, error: '当前网络请求验证码次数过多，请稍后再试' };
          }
          db.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').run(ipKey);
        } else {
          db.prepare(`
            INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
            ON CONFLICT(key) DO UPDATE SET count = 1, reset_at = ?
          `).run(ipKey, now + 3600 * 1000, now + 3600 * 1000);
        }

        db.prepare(`
          INSERT INTO otps (email, code_hash, attempts, expires_at, sent_at)
          VALUES (?, ?, 0, ?, ?)
          ON CONFLICT(email) DO UPDATE SET code_hash = ?, attempts = 0, expires_at = ?, sent_at = ?
        `).run(clean, codeHash, now + ttlSec * 1000, now, codeHash, now + ttlSec * 1000, now);

        return { ok: true };
      });
    },

    async verifyAndConsumeOtp({ email, codeHash, maxAttempts }) {
      const clean = String(email).toLowerCase();
      return withTx(() => {
        const now = Date.now();
        const row = db.prepare('SELECT * FROM otps WHERE email = ?').get(clean);
        if (!row) return { ok: false, error: '请先获取邮箱验证码' };
        if (row.expires_at <= now) {
          db.prepare('DELETE FROM otps WHERE email = ?').run(clean);
          return { ok: false, error: '验证码已过期，请重新获取' };
        }
        if (row.attempts >= maxAttempts) {
          db.prepare('DELETE FROM otps WHERE email = ?').run(clean);
          return { ok: false, error: '验证码错误次数过多，请重新获取' };
        }
        if (!timingSafeEqualStr(row.code_hash, codeHash)) {
          const nextAttempts = row.attempts + 1;
          if (nextAttempts >= maxAttempts) {
            db.prepare('DELETE FROM otps WHERE email = ?').run(clean);
            return { ok: false, error: '验证码错误次数过多，请重新获取' };
          }
          db.prepare('UPDATE otps SET attempts = ? WHERE email = ?').run(nextAttempts, clean);
          return { ok: false, error: `验证码错误（还可尝试 ${maxAttempts - nextAttempts} 次）` };
        }
        db.prepare('DELETE FROM otps WHERE email = ?').run(clean);
        return { ok: true };
      });
    },

    async seedVipCards(cards) {
      const now = Date.now();
      return withTx(() => {
        let added = 0;
        for (const c of cards) {
          const code = String(c.code || '').trim().toUpperCase();
          const days = Math.max(1, parseInt(c.days || 30, 10) || 30);
          if (!code) continue;
          const exists = db.prepare('SELECT code FROM vip_cards WHERE code = ?').get(code);
          if (!exists) {
            db.prepare('INSERT INTO vip_cards (code, days, created_at) VALUES (?, ?, ?)').run(code, days, now);
            added++;
          }
        }
        return added;
      });
    },

    async redeemVipCard({ email, code, envCardDays }) {
      const cleanEmail = String(email).toLowerCase();
      const cleanCode = String(code).trim().toUpperCase();
      return withTx(() => {
        const now = Date.now();
        const user = rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail));
        if (!user) return { ok: false, error: '账号不存在，请重新登录' };

        let card = db.prepare('SELECT * FROM vip_cards WHERE code = ?').get(cleanCode);
        if (!card && envCardDays) {
          db.prepare('INSERT INTO vip_cards (code, days, created_at) VALUES (?, ?, ?)').run(cleanCode, envCardDays, now);
          card = db.prepare('SELECT * FROM vip_cards WHERE code = ?').get(cleanCode);
        }
        if (!card) return { ok: false, error: '卡密不存在或格式有误' };
        if (card.redeemed_by) return { ok: false, error: '该卡密已被使用' };

        const base = Math.max(now, user.proExpiresAt || 0);
        const newExpires = base + card.days * DAY_MS;

        db.prepare('UPDATE vip_cards SET redeemed_by = ?, redeemed_at = ? WHERE code = ?').run(cleanEmail, now, cleanCode);
        db.prepare('UPDATE users SET pro_expires_at = ? WHERE email = ?').run(newExpires, cleanEmail);

        return { ok: true, days: card.days, proExpiresAt: new Date(newExpires).toISOString() };
      });
    },

    async updateUserNickname(email, nickname) {
      const cleanEmail = String(email).toLowerCase();
      const cleanName = String(nickname || '').trim().slice(0, 24);
      return withTx(() => {
        const user = rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail));
        if (!user) return { ok: false, error: '账号不存在，请重新登录' };
        db.prepare('UPDATE users SET nickname = ? WHERE email = ?').run(cleanName, cleanEmail);
        return { ok: true, nickname: cleanName };
      });
    },

    async createVirtualOrder({ outTradeNo, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email).toLowerCase();
      const now = Date.now();
      return withTx(() => {
        db.prepare(`
          INSERT OR REPLACE INTO virtual_orders
          (out_trade_no, wx_order_id, email, openid, plan_id, product_id, days, goods_price, status, created_at, paid_at)
          VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
        `).run(outTradeNo, cleanEmail, openid, planId, productId, days, goodsPrice, now);
        return { outTradeNo, email: cleanEmail, openid, planId, productId, days, goodsPrice, status: 'pending', createdAt: now };
      });
    },

    async getVirtualOrder(outTradeNo) {
      const r = db.prepare('SELECT * FROM virtual_orders WHERE out_trade_no = ?').get(String(outTradeNo || ''));
      if (!r) return null;
      return {
        outTradeNo: r.out_trade_no,
        wxOrderId: r.wx_order_id || null,
        email: r.email,
        openid: r.openid,
        planId: r.plan_id,
        productId: r.product_id,
        days: r.days,
        goodsPrice: r.goods_price,
        status: r.status,
        createdAt: r.created_at,
        paidAt: r.paid_at || null
      };
    },

    async fulfillVirtualOrder({ outTradeNo, wxOrderId, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email || (openid ? `wx:${openid}` : '')).toLowerCase();
      const cleanWxOrder = wxOrderId ? String(wxOrderId) : null;
      return withTx(() => {
        const now = Date.now();
        if (cleanWxOrder) {
          const dupWx = db.prepare('SELECT * FROM virtual_orders WHERE wx_order_id = ?').get(cleanWxOrder);
          if (dupWx && dupWx.status === 'paid') {
            return { ok: true, alreadyFulfilled: true, days: dupWx.days, outTradeNo: dupWx.out_trade_no };
          }
        }
        const existing = outTradeNo ? db.prepare('SELECT * FROM virtual_orders WHERE out_trade_no = ?').get(outTradeNo) : null;
        if (existing && existing.status === 'paid') {
          return { ok: true, alreadyFulfilled: true, days: existing.days, outTradeNo: existing.out_trade_no };
        }

        const targetEmail = (existing && existing.email) || cleanEmail;
        const grantDays = Math.max(1, Number(days || (existing && existing.days) || 30));
        let user = rowToUser(db.prepare('SELECT * FROM users WHERE email = ?').get(targetEmail));
        if (!user) {
          db.prepare('INSERT INTO users (email, nickname, free_total, used, pro_expires_at, created_at) VALUES (?, ?, ?, 0, NULL, ?)')
            .run(targetEmail, '', CONFIG.userFreeBonus, now);
          user = { email: targetEmail, nickname: '', freeTotal: CONFIG.userFreeBonus, used: 0, proExpiresAt: null, createdAt: now };
        }

        const base = Math.max(now, user.proExpiresAt || 0);
        const newExpires = base + grantDays * DAY_MS;
        db.prepare('UPDATE users SET pro_expires_at = ? WHERE email = ?').run(newExpires, targetEmail);

        if (existing) {
          db.prepare("UPDATE virtual_orders SET status = 'paid', wx_order_id = COALESCE(?, wx_order_id), paid_at = ? WHERE out_trade_no = ?")
            .run(cleanWxOrder, now, existing.out_trade_no);
        } else {
          const orderKey = outTradeNo || cleanWxOrder || `WX${now}`;
          db.prepare(`
            INSERT INTO virtual_orders
            (out_trade_no, wx_order_id, email, openid, plan_id, product_id, days, goods_price, status, created_at, paid_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)
          `).run(orderKey, cleanWxOrder, targetEmail, openid || '', planId || 'month', productId || '', grantDays, goodsPrice || 0, now, now);
        }

        return { ok: true, alreadyFulfilled: false, days: grantDays, proExpiresAt: new Date(newExpires).toISOString() };
      });
    }
  };
}

// ============================================================================
// DRIVER 2: Atomic JSON File Store (Universal Node 18/20/22 single-node fallback)
// ============================================================================
function createFileStore(filePath) {
  let jsonPath = filePath.endsWith('.db') ? filePath.replace(/\.db$/, '.json') : filePath;
  try {
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  } catch {
    jsonPath = '/tmp/toudidazi.json';
    try { fs.mkdirSync(path.dirname(jsonPath), { recursive: true }); } catch {}
  }

  let state = {
    users: {},
    guests: {},
    ocrDaily: {},
    otps: {},
    rateLimits: {},
    vipCards: {},
    sessions: {},
    virtualOrders: {}
  };

  function load() {
    try {
      if (fs.existsSync(jsonPath)) {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = {
            users: parsed.users || {},
            guests: parsed.guests || {},
            ocrDaily: parsed.ocrDaily || {},
            otps: parsed.otps || {},
            rateLimits: parsed.rateLimits || {},
            vipCards: parsed.vipCards || {},
            sessions: parsed.sessions || {},
            virtualOrders: parsed.virtualOrders || {}
          };
        }
      }
    } catch {}
  }

  function persist() {
    try {
      const tmp = `${jsonPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
      fs.renameSync(tmp, jsonPath);
    } catch {}
  }

  load();

  let lock = Promise.resolve();
  function exclusive(fn) {
    const run = lock.then(() => fn());
    lock = run.catch(() => {});
    return run;
  }

  function readGuestUsed(deviceId, ip) {
    return Math.max(state.guests[`d:${deviceId}`] || 0, state.guests[`i:${ip}`] || 0);
  }
  function incGuestUsed(deviceId, ip, delta) {
    for (const k of [`d:${deviceId}`, `i:${ip}`]) {
      state.guests[k] = Math.max(0, (state.guests[k] || 0) + delta);
    }
  }
  function readOcrUsed(email, deviceId, ip, dateKey) {
    if (email) return state.ocrDaily[`u:${email}:${dateKey}`] || 0;
    return Math.max(state.ocrDaily[`d:${deviceId}:${dateKey}`] || 0, state.ocrDaily[`i:${ip}:${dateKey}`] || 0);
  }
  function incOcrUsed(email, deviceId, ip, dateKey, delta) {
    const keys = email ? [`u:${email}:${dateKey}`] : [`d:${deviceId}:${dateKey}`, `i:${ip}:${dateKey}`];
    for (const k of keys) state.ocrDaily[k] = Math.max(0, (state.ocrDaily[k] || 0) + delta);
  }
  function snapshotSync({ email, deviceId, ip, dateKey }) {
    const cleanEmail = email ? email.toLowerCase() : null;
    const user = cleanEmail ? (state.users[cleanEmail] || null) : null;
    const guestUsed = cleanEmail ? 0 : readGuestUsed(deviceId, ip);
    const dailyOcrUsed = readOcrUsed(cleanEmail, deviceId, ip, dateKey);
    return buildQuotaSnapshot({ email: cleanEmail, user, guestUsed, dailyOcrUsed });
  }

  return {
    driverName: 'file',
    close() {},

    async getUser(email) {
      return state.users[String(email).toLowerCase()] || null;
    },

    async getOrCreateUser(email, defaultFreeTotal = CONFIG.userFreeBonus) {
      const clean = String(email).toLowerCase();
      return exclusive(() => {
        if (state.users[clean]) return { user: state.users[clean], isNew: false };
        const user = { email: clean, freeTotal: defaultFreeTotal, used: 0, proExpiresAt: null, createdAt: Date.now() };
        state.users[clean] = user;
        persist();
        return { user, isNew: true };
      });
    },

    async getQuotaSnapshot(params) {
      return snapshotSync(params);
    },

    async reserveAnalysisCredit({ email, deviceId, ip, dateKey, analysisId, slot = 'single' }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      return exclusive(() => {
        const now = Date.now();
        for (const [k, s] of Object.entries(state.sessions)) {
          if (s.expiresAt < now) delete state.sessions[k];
        }
        const user = cleanEmail ? (state.users[cleanEmail] || null) : null;
        if (cleanEmail && !user) {
          return { ok: false, code: 'NEED_LOGIN', error: '账号不存在，请重新登录', quota: snapshotSync({ email: null, deviceId, ip, dateKey }) };
        }
        if (isProActive(user, now)) {
          return { ok: true, charged: false, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
        }

        const isPaired = (slot === 'stage1' || slot === 'stage2') && Boolean(analysisId);
        const sessionKey = isPaired ? `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}` : null;
        if (isPaired) {
          const sess = state.sessions[sessionKey];
          if (sess && sess.charged && !sess.refunded && (!sess[slot] || sess[slot] === 'failed')) {
            sess[slot] = 'pending';
            sess.expiresAt = now + ANALYSIS_TTL_MS;
            persist();
            return { ok: true, charged: false, sharedSlot: true, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
          }
        }

        const snapBefore = snapshotSync({ email: cleanEmail, deviceId, ip, dateKey });
        if (snapBefore.remaining <= 0) {
          return {
            ok: false,
            code: cleanEmail ? 'NEED_PRO' : 'NEED_LOGIN',
            error: cleanEmail
              ? '免费解析次数已用完，输入卡密即可解锁 Pro 无限次解析'
              : '游客免费体验次数已用完，登录邮箱立即再领 3 次免费解析！',
            quota: snapBefore
          };
        }

        if (cleanEmail) user.used += 1;
        else incGuestUsed(deviceId, ip, 1);

        if (isPaired) {
          state.sessions[sessionKey] = {
            charged: true,
            refunded: false,
            stage1: slot === 'stage1' ? 'pending' : null,
            stage2: slot === 'stage2' ? 'pending' : null,
            expiresAt: now + ANALYSIS_TTL_MS
          };
        }
        persist();
        return { ok: true, charged: true, quota: snapshotSync({ email: cleanEmail, deviceId, ip, dateKey }) };
      });
    },

    async markAnalysisSlotDone({ email, deviceId, ip, analysisId, slot }) {
      if ((slot !== 'stage1' && slot !== 'stage2') || !analysisId) return;
      const cleanEmail = email ? email.toLowerCase() : null;
      const sessionKey = `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}`;
      return exclusive(() => {
        if (state.sessions[sessionKey]) {
          state.sessions[sessionKey][slot] = 'done';
          persist();
        }
      });
    },

    async refundAnalysisCredit({ email, deviceId, ip, analysisId, slot = 'single', wasCharged = false }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      return exclusive(() => {
        const user = cleanEmail ? (state.users[cleanEmail] || null) : null;
        if (isProActive(user)) return { refunded: false };

        if ((slot === 'stage1' || slot === 'stage2') && analysisId) {
          const sessionKey = `${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}`;
          const sess = state.sessions[sessionKey];
          if (!sess) return { refunded: false };
          sess[slot] = 'failed';
          const other = slot === 'stage1' ? 'stage2' : 'stage1';
          if (sess.charged && !sess.refunded && sess[other] !== 'done' && sess[other] !== 'pending') {
            sess.refunded = true;
            if (cleanEmail && user) user.used = Math.max(0, user.used - 1);
            else incGuestUsed(deviceId, ip, -1);
            persist();
            return { refunded: true };
          }
          persist();
          return { refunded: false };
        }
        if (!wasCharged) return { refunded: false };
        if (cleanEmail && user) user.used = Math.max(0, user.used - 1);
        else incGuestUsed(deviceId, ip, -1);
        persist();
        return { refunded: true };
      });
    },

    async reserveDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const limit = cleanEmail ? CONFIG.maxDailyOcr : CONFIG.maxDailyOcrGuest;
      return exclusive(() => {
        const used = readOcrUsed(cleanEmail, deviceId, ip, dateKey);
        if (used >= limit) return { ok: false, used, limit, remaining: 0 };
        incOcrUsed(cleanEmail, deviceId, ip, dateKey, 1);
        persist();
        return { ok: true, used: used + 1, limit, remaining: Math.max(0, limit - used - 1) };
      });
    },

    async refundDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      return exclusive(() => {
        incOcrUsed(cleanEmail, deviceId, ip, dateKey, -1);
        persist();
      });
    },

    async checkAndStoreOtp({ email, ip, codeHash, ttlSec, cooldownSec, ipHourlyLimit }) {
      const clean = String(email).toLowerCase();
      return exclusive(() => {
        const now = Date.now();
        const existing = state.otps[clean];
        if (existing && now - existing.sentAt < cooldownSec * 1000) {
          const waitSec = Math.ceil((cooldownSec * 1000 - (now - existing.sentAt)) / 1000);
          return { ok: false, statusCode: 429, error: `发送太频繁，请 ${waitSec} 秒后再试` };
        }
        const rl = state.rateLimits[`otp_ip:${ip}`];
        if (rl && rl.resetAt > now) {
          if (rl.count >= ipHourlyLimit) return { ok: false, statusCode: 429, error: '当前网络请求验证码次数过多，请稍后再试' };
          rl.count += 1;
        } else {
          state.rateLimits[`otp_ip:${ip}`] = { count: 1, resetAt: now + 3600 * 1000 };
        }
        state.otps[clean] = { codeHash, attempts: 0, expiresAt: now + ttlSec * 1000, sentAt: now };
        persist();
        return { ok: true };
      });
    },

    async verifyAndConsumeOtp({ email, codeHash, maxAttempts }) {
      const clean = String(email).toLowerCase();
      return exclusive(() => {
        const now = Date.now();
        const row = state.otps[clean];
        if (!row) return { ok: false, error: '请先获取邮箱验证码' };
        if (row.expiresAt <= now) { delete state.otps[clean]; persist(); return { ok: false, error: '验证码已过期，请重新获取' }; }
        if (row.attempts >= maxAttempts) { delete state.otps[clean]; persist(); return { ok: false, error: '验证码错误次数过多，请重新获取' }; }
        if (!timingSafeEqualStr(row.codeHash, codeHash)) {
          row.attempts += 1;
          if (row.attempts >= maxAttempts) {
            delete state.otps[clean];
            persist();
            return { ok: false, error: '验证码错误次数过多，请重新获取' };
          }
          persist();
          return { ok: false, error: `验证码错误（还可尝试 ${maxAttempts - row.attempts} 次）` };
        }
        delete state.otps[clean];
        persist();
        return { ok: true };
      });
    },

    async seedVipCards(cards) {
      return exclusive(() => {
        let added = 0;
        const now = Date.now();
        for (const c of cards) {
          const code = String(c.code || '').trim().toUpperCase();
          const days = Math.max(1, parseInt(c.days || 30, 10) || 30);
          if (code && !state.vipCards[code]) {
            state.vipCards[code] = { code, days, redeemedBy: null, redeemedAt: null, createdAt: now };
            added++;
          }
        }
        if (added > 0) persist();
        return added;
      });
    },

    async redeemVipCard({ email, code, envCardDays }) {
      const cleanEmail = String(email).toLowerCase();
      const cleanCode = String(code).trim().toUpperCase();
      return exclusive(() => {
        const now = Date.now();
        const user = state.users[cleanEmail];
        if (!user) return { ok: false, error: '账号不存在，请重新登录' };
        let card = state.vipCards[cleanCode];
        if (!card && envCardDays) {
          card = { code: cleanCode, days: envCardDays, redeemedBy: null, redeemedAt: null, createdAt: now };
          state.vipCards[cleanCode] = card;
        }
        if (!card) return { ok: false, error: '卡密不存在或格式有误' };
        if (card.redeemedBy) return { ok: false, error: '该卡密已被使用' };
        const base = Math.max(now, user.proExpiresAt || 0);
        const newExpires = base + card.days * DAY_MS;
        card.redeemedBy = cleanEmail;
        card.redeemedAt = now;
        user.proExpiresAt = newExpires;
        persist();
        return { ok: true, days: card.days, proExpiresAt: new Date(newExpires).toISOString() };
      });
    },

    async updateUserNickname(email, nickname) {
      const cleanEmail = String(email).toLowerCase();
      const cleanName = String(nickname || '').trim().slice(0, 24);
      return exclusive(() => {
        const user = state.users[cleanEmail];
        if (!user) return { ok: false, error: '账号不存在，请重新登录' };
        user.nickname = cleanName;
        persist();
        return { ok: true, nickname: cleanName };
      });
    },

    async createVirtualOrder({ outTradeNo, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email).toLowerCase();
      const now = Date.now();
      return exclusive(() => {
        const order = {
          outTradeNo,
          wxOrderId: null,
          email: cleanEmail,
          openid,
          planId,
          productId,
          days,
          goodsPrice,
          status: 'pending',
          createdAt: now,
          paidAt: null
        };
        state.virtualOrders[outTradeNo] = order;
        persist();
        return order;
      });
    },

    async getVirtualOrder(outTradeNo) {
      return state.virtualOrders[String(outTradeNo || '')] || null;
    },

    async fulfillVirtualOrder({ outTradeNo, wxOrderId, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email || (openid ? `wx:${openid}` : '')).toLowerCase();
      const cleanWxOrder = wxOrderId ? String(wxOrderId) : null;
      return exclusive(() => {
        const now = Date.now();
        if (cleanWxOrder) {
          const dupWx = Object.values(state.virtualOrders).find(o => o && o.wxOrderId === cleanWxOrder && o.status === 'paid');
          if (dupWx) return { ok: true, alreadyFulfilled: true, days: dupWx.days, outTradeNo: dupWx.outTradeNo };
        }
        const existing = outTradeNo ? state.virtualOrders[outTradeNo] : null;
        if (existing && existing.status === 'paid') {
          return { ok: true, alreadyFulfilled: true, days: existing.days, outTradeNo: existing.outTradeNo };
        }

        const targetEmail = (existing && existing.email) || cleanEmail;
        const grantDays = Math.max(1, Number(days || (existing && existing.days) || 30));
        let user = state.users[targetEmail];
        if (!user) {
          user = { email: targetEmail, nickname: '', freeTotal: CONFIG.userFreeBonus, used: 0, proExpiresAt: null, createdAt: now };
          state.users[targetEmail] = user;
        }
        const base = Math.max(now, user.proExpiresAt || 0);
        const newExpires = base + grantDays * DAY_MS;
        user.proExpiresAt = newExpires;

        if (existing) {
          existing.status = 'paid';
          if (cleanWxOrder) existing.wxOrderId = cleanWxOrder;
          existing.paidAt = now;
        } else {
          const orderKey = outTradeNo || cleanWxOrder || `WX${now}`;
          state.virtualOrders[orderKey] = {
            outTradeNo: orderKey,
            wxOrderId: cleanWxOrder,
            email: targetEmail,
            openid: openid || '',
            planId: planId || 'month',
            productId: productId || '',
            days: grantDays,
            goodsPrice: goodsPrice || 0,
            status: 'paid',
            createdAt: now,
            paidAt: now
          };
        }
        persist();
        return { ok: true, alreadyFulfilled: false, days: grantDays, proExpiresAt: new Date(newExpires).toISOString() };
      });
    }
  };
}

// ============================================================================
// DRIVER 3: Upstash Redis REST (Distributed atomic store for Vercel & Aliyun FC)
// ============================================================================
function createUpstashStore(restUrl, restToken) {
  const PREFIX = 'tdz:';

  async function cmd(...args) {
    const res = await fetch(restUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8000)
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Upstash Redis 错误: ${data.error || res.status}`);
    }
    return data.result;
  }

  async function getJson(key) {
    const raw = await cmd('GET', PREFIX + key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  async function readGuestUsed(deviceId, ip) {
    const [d, i] = await Promise.all([
      cmd('GET', `${PREFIX}guest:d:${deviceId}`),
      cmd('GET', `${PREFIX}guest:i:${ip}`)
    ]);
    return Math.max(parseInt(d || '0', 10) || 0, parseInt(i || '0', 10) || 0);
  }

  async function readOcrUsed(email, deviceId, ip, dateKey) {
    if (email) {
      const v = await cmd('GET', `${PREFIX}ocr:u:${email}:${dateKey}`);
      return parseInt(v || '0', 10) || 0;
    }
    const [d, i] = await Promise.all([
      cmd('GET', `${PREFIX}ocr:d:${deviceId}:${dateKey}`),
      cmd('GET', `${PREFIX}ocr:i:${ip}:${dateKey}`)
    ]);
    return Math.max(parseInt(d || '0', 10) || 0, parseInt(i || '0', 10) || 0);
  }

  async function getQuotaSnapshot({ email, deviceId, ip, dateKey }) {
    const cleanEmail = email ? email.toLowerCase() : null;
    const [user, guestUsed, dailyOcrUsed] = await Promise.all([
      cleanEmail ? getJson(`user:${cleanEmail}`) : Promise.resolve(null),
      cleanEmail ? Promise.resolve(0) : readGuestUsed(deviceId, ip),
      readOcrUsed(cleanEmail, deviceId, ip, dateKey)
    ]);
    return buildQuotaSnapshot({ email: cleanEmail, user, guestUsed, dailyOcrUsed });
  }

  // Atomic Lua script for paired/single credit reservation
  const RESERVE_LUA = `
    local actorType = ARGV[1]
    local userKey = KEYS[1]
    local devKey = KEYS[2]
    local ipKey = KEYS[3]
    local sessKey = KEYS[4]
    local now = tonumber(ARGV[2])
    local limit = tonumber(ARGV[3])
    local slot = ARGV[4]
    local isPaired = ARGV[5] == '1'
    local sessTtl = tonumber(ARGV[6])

    if actorType == 'user' then
      local raw = redis.call('GET', userKey)
      if not raw then return {'ERR', 'NO_USER'} end
      local u = cjson.decode(raw)
      if u.proExpiresAt and tonumber(u.proExpiresAt) > now then
        return {'OK', 'PRO'}
      end
      if isPaired then
        local sRaw = redis.call('GET', sessKey)
        if sRaw then
          local s = cjson.decode(sRaw)
          if s.charged and not s.refunded and (not s[slot] or s[slot] == 'failed') then
            s[slot] = 'pending'
            redis.call('SET', sessKey, cjson.encode(s), 'EX', sessTtl)
            return {'OK', 'SHARED'}
          end
        end
      end
      local freeTotal = tonumber(u.freeTotal or limit)
      local used = tonumber(u.used or 0)
      if used >= freeTotal then return {'ERR', 'NEED_PRO'} end
      u.used = used + 1
      redis.call('SET', userKey, cjson.encode(u))
      if isPaired then
        local ns = { charged = true, refunded = false }
        ns[slot] = 'pending'
        redis.call('SET', sessKey, cjson.encode(ns), 'EX', sessTtl)
      end
      return {'OK', 'CHARGED'}
    else
      if isPaired then
        local sRaw = redis.call('GET', sessKey)
        if sRaw then
          local s = cjson.decode(sRaw)
          if s.charged and not s.refunded and (not s[slot] or s[slot] == 'failed') then
            s[slot] = 'pending'
            redis.call('SET', sessKey, cjson.encode(s), 'EX', sessTtl)
            return {'OK', 'SHARED'}
          end
        end
      end
      local dUsed = tonumber(redis.call('GET', devKey) or '0')
      local iUsed = tonumber(redis.call('GET', ipKey) or '0')
      if math.max(dUsed, iUsed) >= limit then return {'ERR', 'NEED_LOGIN'} end
      redis.call('INCR', devKey)
      redis.call('INCR', ipKey)
      redis.call('EXPIRE', devKey, 90 * 86400)
      redis.call('EXPIRE', ipKey, 90 * 86400)
      if isPaired then
        local ns = { charged = true, refunded = false }
        ns[slot] = 'pending'
        redis.call('SET', sessKey, cjson.encode(ns), 'EX', sessTtl)
      end
      return {'OK', 'CHARGED'}
    end
  `;

  const REFUND_LUA = `
    local actorType = ARGV[1]
    local userKey = KEYS[1]
    local devKey = KEYS[2]
    local ipKey = KEYS[3]
    local sessKey = KEYS[4]
    local slot = ARGV[2]
    local isPaired = ARGV[3] == '1'
    local wasCharged = ARGV[4] == '1'

    local function doRefund()
      if actorType == 'user' then
        local raw = redis.call('GET', userKey)
        if raw then
          local u = cjson.decode(raw)
          u.used = math.max(0, tonumber(u.used or 0) - 1)
          redis.call('SET', userKey, cjson.encode(u))
        end
      else
        local d = math.max(0, tonumber(redis.call('GET', devKey) or '0') - 1)
        local i = math.max(0, tonumber(redis.call('GET', ipKey) or '0') - 1)
        redis.call('SET', devKey, tostring(d), 'EX', 90 * 86400)
        redis.call('SET', ipKey, tostring(i), 'EX', 90 * 86400)
      end
    end

    if isPaired then
      local sRaw = redis.call('GET', sessKey)
      if not sRaw then return 0 end
      local s = cjson.decode(sRaw)
      s[slot] = 'failed'
      local other = (slot == 'stage1') and 'stage2' or 'stage1'
      if s.charged and not s.refunded and s[other] ~= 'done' and s[other] ~= 'pending' then
        s.refunded = true
        redis.call('SET', sessKey, cjson.encode(s), 'KEEPTTL')
        doRefund()
        return 1
      end
      redis.call('SET', sessKey, cjson.encode(s), 'KEEPTTL')
      return 0
    end
    if not wasCharged then return 0 end
    doRefund()
    return 1
  `;

  const REDEEM_LUA = `
    local userKey = KEYS[1]
    local cardKey = KEYS[2]
    local cleanEmail = ARGV[1]
    local now = tonumber(ARGV[2])
    local envDays = tonumber(ARGV[3] or '0')
    local dayMs = 86400000

    local uRaw = redis.call('GET', userKey)
    if not uRaw then return {'ERR', '账号不存在，请重新登录'} end
    local u = cjson.decode(uRaw)

    local cRaw = redis.call('GET', cardKey)
    local card
    if cRaw then
      card = cjson.decode(cRaw)
    elseif envDays > 0 then
      card = { days = envDays, redeemedBy = cjson.null }
    else
      return {'ERR', '卡密不存在或格式有误'}
    end

    if card.redeemedBy and card.redeemedBy ~= cjson.null and card.redeemedBy ~= '' then
      return {'ERR', '该卡密已被使用'}
    end

    local curExp = tonumber(u.proExpiresAt or 0) or 0
    local base = math.max(now, curExp)
    local newExp = base + tonumber(card.days) * dayMs
    card.redeemedBy = cleanEmail
    card.redeemedAt = now
    u.proExpiresAt = newExp

    redis.call('SET', cardKey, cjson.encode(card))
    redis.call('SET', userKey, cjson.encode(u))
    return {'OK', tostring(card.days), tostring(newExp)}
  `;

  return {
    driverName: 'upstash',
    close() {},

    async getUser(email) {
      return getJson(`user:${String(email).toLowerCase()}`);
    },

    async getOrCreateUser(email, defaultFreeTotal = CONFIG.userFreeBonus) {
      const clean = String(email).toLowerCase();
      const key = `${PREFIX}user:${clean}`;
      const newUser = { email: clean, freeTotal: defaultFreeTotal, used: 0, proExpiresAt: null, createdAt: Date.now() };
      const setRes = await cmd('SET', key, JSON.stringify(newUser), 'NX');
      if (setRes === 'OK') return { user: newUser, isNew: true };
      const existing = await getJson(`user:${clean}`);
      return { user: existing || newUser, isNew: false };
    },

    getQuotaSnapshot,

    async reserveAnalysisCredit({ email, deviceId, ip, dateKey, analysisId, slot = 'single' }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const isPaired = (slot === 'stage1' || slot === 'stage2') && Boolean(analysisId);
      const sessKey = `${PREFIX}sess:${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId || 'none'}`;
      const res = await cmd(
        'EVAL',
        RESERVE_LUA,
        4,
        `${PREFIX}user:${cleanEmail || 'none'}`,
        `${PREFIX}guest:d:${deviceId}`,
        `${PREFIX}guest:i:${ip}`,
        sessKey,
        cleanEmail ? 'user' : 'guest',
        String(Date.now()),
        String(cleanEmail ? CONFIG.userFreeBonus : CONFIG.guestTrialCount),
        slot,
        isPaired ? '1' : '0',
        String(Math.floor(ANALYSIS_TTL_MS / 1000))
      );
      const quota = await getQuotaSnapshot({ email: cleanEmail, deviceId, ip, dateKey });
      if (res[0] !== 'OK') {
        const code = res[1] === 'NEED_PRO' ? 'NEED_PRO' : 'NEED_LOGIN';
        return {
          ok: false,
          code,
          error: code === 'NEED_PRO'
            ? '免费解析次数已用完，输入卡密即可解锁 Pro 无限次解析'
            : '游客免费体验次数已用完，登录邮箱立即再领 3 次免费解析！',
          quota
        };
      }
      return {
        ok: true,
        charged: res[1] === 'CHARGED',
        sharedSlot: res[1] === 'SHARED',
        quota
      };
    },

    async markAnalysisSlotDone({ email, deviceId, ip, analysisId, slot }) {
      if ((slot !== 'stage1' && slot !== 'stage2') || !analysisId) return;
      const cleanEmail = email ? email.toLowerCase() : null;
      const sessKey = `${PREFIX}sess:${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId}`;
      const lua = `
        local raw = redis.call('GET', KEYS[1])
        if not raw then return 0 end
        local s = cjson.decode(raw)
        s[ARGV[1]] = 'done'
        redis.call('SET', KEYS[1], cjson.encode(s), 'KEEPTTL')
        return 1
      `;
      await cmd('EVAL', lua, 1, sessKey, slot);
    },

    async refundAnalysisCredit({ email, deviceId, ip, analysisId, slot = 'single', wasCharged = false }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const isPaired = (slot === 'stage1' || slot === 'stage2') && Boolean(analysisId);
      const sessKey = `${PREFIX}sess:${actorKeyFor(cleanEmail, deviceId, ip)}:${analysisId || 'none'}`;
      const r = await cmd(
        'EVAL',
        REFUND_LUA,
        4,
        `${PREFIX}user:${cleanEmail || 'none'}`,
        `${PREFIX}guest:d:${deviceId}`,
        `${PREFIX}guest:i:${ip}`,
        sessKey,
        cleanEmail ? 'user' : 'guest',
        slot,
        isPaired ? '1' : '0',
        wasCharged ? '1' : '0'
      );
      return { refunded: r === 1 };
    },

    async reserveDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const limit = cleanEmail ? CONFIG.maxDailyOcr : CONFIG.maxDailyOcrGuest;
      const keys = cleanEmail
        ? [`${PREFIX}ocr:u:${cleanEmail}:${dateKey}`]
        : [`${PREFIX}ocr:d:${deviceId}:${dateKey}`, `${PREFIX}ocr:i:${ip}:${dateKey}`];
      const lua = `
        local limit = tonumber(ARGV[1])
        local maxVal = 0
        for i=1,#KEYS do
          local v = tonumber(redis.call('GET', KEYS[i]) or '0')
          if v > maxVal then maxVal = v end
        end
        if maxVal >= limit then return {0, maxVal} end
        for i=1,#KEYS do
          redis.call('INCR', KEYS[i])
          redis.call('EXPIRE', KEYS[i], 172800)
        end
        return {1, maxVal + 1}
      `;
      const [okFlag, used] = await cmd('EVAL', lua, keys.length, ...keys, String(limit));
      return { ok: okFlag === 1, used, limit, remaining: Math.max(0, limit - used) };
    },

    async refundDailyOcr({ email, deviceId, ip, dateKey }) {
      const cleanEmail = email ? email.toLowerCase() : null;
      const keys = cleanEmail
        ? [`${PREFIX}ocr:u:${cleanEmail}:${dateKey}`]
        : [`${PREFIX}ocr:d:${deviceId}:${dateKey}`, `${PREFIX}ocr:i:${ip}:${dateKey}`];
      const lua = `
        for i=1,#KEYS do
          local v = tonumber(redis.call('GET', KEYS[i]) or '0')
          if v > 0 then redis.call('DECR', KEYS[i]) end
        end
        return 1
      `;
      await cmd('EVAL', lua, keys.length, ...keys);
    },

    async checkAndStoreOtp({ email, ip, codeHash, ttlSec, cooldownSec, ipHourlyLimit }) {
      const clean = String(email).toLowerCase();
      const cdKey = `${PREFIX}otp_cd:${clean}`;
      const rlKey = `${PREFIX}otp_ip:${ip}`;
      const otpKey = `${PREFIX}otp:${clean}`;

      const cdTtl = await cmd('TTL', cdKey);
      if (typeof cdTtl === 'number' && cdTtl > 0) {
        return { ok: false, statusCode: 429, error: `发送太频繁，请 ${cdTtl} 秒后再试` };
      }

      const ipCount = await cmd('INCR', rlKey);
      if (ipCount === 1) await cmd('EXPIRE', rlKey, 3600);
      if (ipCount > ipHourlyLimit) {
        return { ok: false, statusCode: 429, error: '当前网络请求验证码次数过多，请稍后再试' };
      }

      await Promise.all([
        cmd('SET', otpKey, JSON.stringify({ codeHash, attempts: 0 }), 'EX', ttlSec),
        cmd('SET', cdKey, '1', 'EX', cooldownSec)
      ]);
      return { ok: true };
    },

    async verifyAndConsumeOtp({ email, codeHash, maxAttempts }) {
      const clean = String(email).toLowerCase();
      const otpKey = `${PREFIX}otp:${clean}`;
      const row = await getJson(`otp:${clean}`);
      if (!row) return { ok: false, error: '验证码不存在或已过期，请重新获取' };
      if (row.attempts >= maxAttempts) {
        await cmd('DEL', otpKey);
        return { ok: false, error: '验证码错误次数过多，请重新获取' };
      }
      if (!timingSafeEqualStr(row.codeHash, codeHash)) {
        const nextAttempts = (row.attempts || 0) + 1;
        if (nextAttempts >= maxAttempts) {
          await cmd('DEL', otpKey);
          return { ok: false, error: '验证码错误次数过多，请重新获取' };
        }
        await cmd('SET', otpKey, JSON.stringify({ codeHash: row.codeHash, attempts: nextAttempts }), 'KEEPTTL');
        return { ok: false, error: `验证码错误（还可尝试 ${maxAttempts - nextAttempts} 次）` };
      }
      await cmd('DEL', otpKey);
      return { ok: true };
    },

    async seedVipCards(cards) {
      let added = 0;
      const now = Date.now();
      for (const c of cards) {
        const code = String(c.code || '').trim().toUpperCase();
        const days = Math.max(1, parseInt(c.days || 30, 10) || 30);
        if (!code) continue;
        const ok = await cmd(
          'SET',
          `${PREFIX}card:${code}`,
          JSON.stringify({ code, days, redeemedBy: null, redeemedAt: null, createdAt: now }),
          'NX'
        );
        if (ok === 'OK') added++;
      }
      return added;
    },

    async redeemVipCard({ email, code, envCardDays }) {
      const cleanEmail = String(email).toLowerCase();
      const cleanCode = String(code).trim().toUpperCase();
      const res = await cmd(
        'EVAL',
        REDEEM_LUA,
        2,
        `${PREFIX}user:${cleanEmail}`,
        `${PREFIX}card:${cleanCode}`,
        cleanEmail,
        String(Date.now()),
        String(envCardDays || 0)
      );
      if (res[0] !== 'OK') return { ok: false, error: res[1] || '兑换失败' };
      return {
        ok: true,
        days: parseInt(res[1], 10),
        proExpiresAt: new Date(parseInt(res[2], 10)).toISOString()
      };
    },

    async updateUserNickname(email, nickname) {
      const cleanEmail = String(email).toLowerCase();
      const cleanName = String(nickname || '').trim().slice(0, 24);
      const user = await getJson(`user:${cleanEmail}`);
      if (!user) return { ok: false, error: '账号不存在，请重新登录' };
      user.nickname = cleanName;
      await cmd('SET', `${PREFIX}user:${cleanEmail}`, JSON.stringify(user));
      return { ok: true, nickname: cleanName };
    },

    async createVirtualOrder({ outTradeNo, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email).toLowerCase();
      const now = Date.now();
      const order = {
        outTradeNo,
        wxOrderId: null,
        email: cleanEmail,
        openid,
        planId,
        productId,
        days,
        goodsPrice,
        status: 'pending',
        createdAt: now,
        paidAt: null
      };
      await cmd('SET', `${PREFIX}vorder:${outTradeNo}`, JSON.stringify(order));
      return order;
    },

    async getVirtualOrder(outTradeNo) {
      return getJson(`vorder:${String(outTradeNo || '')}`);
    },

    async fulfillVirtualOrder({ outTradeNo, wxOrderId, email, openid, planId, productId, days, goodsPrice }) {
      const cleanEmail = String(email || (openid ? `wx:${openid}` : '')).toLowerCase();
      const cleanWxOrder = wxOrderId ? String(wxOrderId) : null;
      const now = Date.now();

      const existing = outTradeNo ? await getJson(`vorder:${outTradeNo}`) : null;
      if (existing && existing.status === 'paid') {
        return { ok: true, alreadyFulfilled: true, days: existing.days, outTradeNo: existing.outTradeNo };
      }

      const orderKey = (existing && existing.outTradeNo) || outTradeNo || cleanWxOrder || `WX${now}`;
      // Atomic idempotency locks for distributed serverless environments
      if (cleanWxOrder) {
        const lockWx = await cmd('SET', `${PREFIX}vorder_wx:${cleanWxOrder}`, orderKey, 'NX');
        if (lockWx !== 'OK') {
          return { ok: true, alreadyFulfilled: true, days: Number(days || (existing && existing.days) || 30), outTradeNo: orderKey };
        }
      }
      const lockOrder = await cmd('SET', `${PREFIX}vorder_paid:${orderKey}`, String(now), 'NX');
      if (lockOrder !== 'OK') {
        return { ok: true, alreadyFulfilled: true, days: Number(days || (existing && existing.days) || 30), outTradeNo: orderKey };
      }

      const targetEmail = (existing && existing.email) || cleanEmail;
      const grantDays = Math.max(1, Number(days || (existing && existing.days) || 30));
      let user = await getJson(`user:${targetEmail}`);
      if (!user) {
        user = { email: targetEmail, nickname: '', freeTotal: CONFIG.userFreeBonus, used: 0, proExpiresAt: null, createdAt: now };
      }
      const base = Math.max(now, user.proExpiresAt || 0);
      const newExpires = base + grantDays * DAY_MS;
      user.proExpiresAt = newExpires;
      await cmd('SET', `${PREFIX}user:${targetEmail}`, JSON.stringify(user));

      const updatedOrder = Object.assign(
        {
          outTradeNo: orderKey,
          wxOrderId: cleanWxOrder,
          email: targetEmail,
          openid: openid || '',
          planId: planId || 'month',
          productId: productId || '',
          days: grantDays,
          goodsPrice: goodsPrice || 0,
          createdAt: now
        },
        existing || {},
        {
          status: 'paid',
          wxOrderId: cleanWxOrder || (existing && existing.wxOrderId) || null,
          paidAt: now
        }
      );
      await cmd('SET', `${PREFIX}vorder:${orderKey}`, JSON.stringify(updatedOrder));
      return { ok: true, alreadyFulfilled: false, days: grantDays, proExpiresAt: new Date(newExpires).toISOString() };
    }
  };
}

// ============================================================================
// Factory: Auto-select best driver for current deployment environment
// ============================================================================
function createStore(options = {}) {
  const driver = (options.driver || CONFIG.storageDriver || 'auto').toLowerCase();
  const upstashUrl = options.upstashUrl ?? CONFIG.upstashUrl;
  const upstashToken = options.upstashToken ?? CONFIG.upstashToken;
  const dataFile = options.dataFile ?? CONFIG.dataFile;

  if (driver === 'upstash' || (driver === 'auto' && upstashUrl && upstashToken)) {
    if (!upstashUrl || !upstashToken) {
      throw new Error('STORAGE_DRIVER=upstash 需要配置 UPSTASH_REDIS_REST_URL 和 UPSTASH_REDIS_REST_TOKEN');
    }
    return createUpstashStore(upstashUrl, upstashToken);
  }

  if (CONFIG.isServerless && process.env.NODE_ENV !== 'test') {
    console.warn(
      '[STORAGE WARNING] 检测到 Serverless 环境但未配置 Upstash Redis，当前降级为临时本地存储，冷启动或扩容后数据将丢失！强烈建议配置 UPSTASH_REDIS_REST_URL 与 UPSTASH_REDIS_REST_TOKEN。'
    );
  }

  if (driver === 'sqlite' || driver === 'auto') {
    try {
      return createSqliteStore(dataFile);
    } catch (err) {
      if (driver === 'sqlite') throw err;
      // Node 18/20 fallback to atomic JSON file store
    }
  }

  return createFileStore(dataFile);
}

let defaultStore = null;
function getStore() {
  if (!defaultStore) defaultStore = createStore();
  return defaultStore;
}

module.exports = {
  createStore,
  getStore,
  createSqliteStore,
  createFileStore,
  createUpstashStore
};
