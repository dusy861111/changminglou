import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db, nowISO, today, DATA_DIR } from './db.mjs';
import { loadEnv } from './env.mjs';

loadEnv();

function loadOrCreate(name, bytes = 32) {
  const path = join(DATA_DIR, name);
  try {
    const value = readFileSync(path, 'utf8').trim();
    if (value) return value;
  } catch {
    // 第一次启动，下面生成
  }
  const value = randomBytes(bytes).toString('base64url');
  writeFileSync(path, value, { mode: 0o600 });
  return value;
}

export const SESSION_SECRET =
  process.env.SESSION_SECRET || loadOrCreate('session-secret');
export const WATCHER_KEY =
  process.env.WATCHER_KEY || loadOrCreate('watcher-key');
export const FREE_SECONDS = Math.max(60, Number(process.env.FREE_SECONDS || 600));

const sign = (value) =>
  createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');

export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

export function setCookie(res, name, value, maxAge = 0) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (maxAge) parts.push(`Max-Age=${maxAge}`);
  if (process.env.COOKIE_SECURE === '1') parts.push('Secure');
  const cookie = parts.join('; ');
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, cookie) : cookie);
}

export function clearCookie(res, name) {
  const cookie = `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, cookie) : cookie);
}

export function issueSession(visitorId) {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const payload = `${visitorId}.${exp}`;
  return `${payload}.${sign(payload)}`;
}

export function verifySession(value) {
  if (!value) return null;
  const parts = String(value).split('.');
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts;
  const expected = sign(`${id}.${exp}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (Number(exp) < Date.now()) return null;
  const visitorId = Number(id);
  return Number.isInteger(visitorId) && visitorId > 0 ? visitorId : null;
}

export function watcherCookie() {
  return sign('watcher');
}

export function isWatcher(value) {
  if (!value) return false;
  const expected = watcherCookie();
  const a = Buffer.from(String(value));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function getViewer(req) {
  const cookies = parseCookies(req);
  const watcher = isWatcher(cookies.cml_watcher);
  const visitorId = verifySession(cookies.cml_session);
  const visitor = visitorId
    ? db.prepare('SELECT * FROM visitors WHERE id = ?').get(visitorId)
    : null;
  return { watcher, visitor: visitor || null };
}

export function statusFor(visitor) {
  if (!visitor) return null;
  const paidUntil = visitor.paid_until ? new Date(visitor.paid_until) : null;
  const paid = Boolean(paidUntil && paidUntil > new Date());
  const row = db
    .prepare('SELECT seconds_used FROM visitor_days WHERE visitor_id = ? AND day = ?')
    .get(visitor.id, today());
  const used = Number(row?.seconds_used || 0);
  return {
    paid,
    paidUntil: visitor.paid_until,
    used,
    remaining: Math.max(0, FREE_SECONDS - used),
    freeSeconds: FREE_SECONDS
  };
}

const lastBeat = new Map();

export function addSeconds(visitorId, seconds) {
  const now = Date.now();
  const last = lastBeat.get(visitorId) || 0;
  if (last && now - last < 5000) return;
  lastBeat.set(visitorId, now);

  const value = Math.max(0, Math.min(30, Math.round(Number(seconds) || 0)));
  if (!value) return;
  db.prepare(
    `INSERT INTO visitor_days (visitor_id, day, seconds_used) VALUES (?, ?, ?)
     ON CONFLICT(visitor_id, day) DO UPDATE
     SET seconds_used = seconds_used + excluded.seconds_used`
  ).run(visitorId, today(), value);
  db.prepare('UPDATE visitors SET last_seen_at = ? WHERE id = ?').run(
    nowISO(),
    visitorId
  );
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const VERIFY_HOURS = 24;
const RESEND_SECONDS = 60;

const newToken = () => randomBytes(24).toString('base64url');
const verifyExpiry = () =>
  new Date(Date.now() + VERIFY_HOURS * 3600 * 1000).toISOString();

// 只允许站内相对路径，防止确认后被带去外站
export function sanitizeNext(value) {
  const next = String(value || '').trim();
  if (!next.startsWith('/') || next.startsWith('//')) return '/';
  if (next.length > 200) return '/';
  return next;
}

// 注册：邮箱 + 昵称 + 密码。邮箱需点邮件里的链接确认后才算进门。
// 手机输入法会把字母/数字打成全角，或被自动补上空格；邮箱统一按 NFKC 收。
const normalizeEmail = (value) =>
  String(value || '').normalize('NFKC').trim().toLowerCase();

// 密码本身不改存储；只在比对时多试几种“同一串东西”的写法。
function passwordVariants(input) {
  const raw = String(input || '');
  const variants = [raw];
  const nfkc = raw.normalize('NFKC');
  if (!variants.includes(nfkc)) variants.push(nfkc);
  const trimmed = nfkc.trim();
  if (trimmed && !variants.includes(trimmed)) variants.push(trimmed);
  return variants;
}

export function registerVisitor(input = {}) {
  const email = normalizeEmail(input.email);
  const name = String(input.name || '').trim().slice(0, 40);
  const password = String(input.password || '');

  if (!EMAIL_RE.test(email)) throw new Error('邮箱格式不对');
  if (!name) throw new Error('先给自己起个昵称');
  if (password.length < 6) throw new Error('密码至少 6 位');
  if (db.prepare('SELECT id FROM visitors WHERE email = ?').get(email)) {
    throw new Error('这个邮箱已经注册过');
  }

  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  const token = newToken();
  const next = sanitizeNext(input.next);
  const result = db
    .prepare(
      `INSERT INTO visitors
         (email, name, password_hash, salt, created_at,
          email_verified, verify_token, verify_expires, verify_sent_at, verify_next)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    )
    .run(
      email,
      name,
      hash,
      salt,
      nowISO(),
      token,
      verifyExpiry(),
      nowISO(),
      next
    );

  const visitor = db
    .prepare('SELECT * FROM visitors WHERE id = ?')
    .get(Number(result.lastInsertRowid));
  return { visitor, token };
}

// 点邮件里的链接：token 有效就标记已验证，并作废 token。
export function verifyEmailToken(tokenInput) {
  const token = String(tokenInput || '').trim();
  if (!token) return null;
  const visitor = db
    .prepare('SELECT * FROM visitors WHERE verify_token = ?')
    .get(token);
  if (!visitor) return null;
  if (visitor.verify_expires && visitor.verify_expires < nowISO()) return null;
  const next = sanitizeNext(visitor.verify_next);
  db.prepare(
    `UPDATE visitors
       SET email_verified = 1, verify_token = NULL, verify_expires = NULL, verify_next = NULL
     WHERE id = ?`
  ).run(visitor.id);
  const fresh = db.prepare('SELECT * FROM visitors WHERE id = ?').get(visitor.id);
  fresh.next = next;
  return fresh;
}

// 重发确认邮件：一分钟内最多一封。
export function resendVerification(emailInput) {
  const email = normalizeEmail(emailInput);
  const visitor = db
    .prepare('SELECT * FROM visitors WHERE email = ?')
    .get(email);
  if (!visitor) throw new Error('这个邮箱还没注册');
  if (visitor.email_verified) throw new Error('这个邮箱已经确认过了');
  if (
    visitor.verify_sent_at &&
    Date.now() - Date.parse(visitor.verify_sent_at) < RESEND_SECONDS * 1000
  ) {
    throw new Error('刚发过一封，稍等一分钟再试');
  }
  const token = newToken();
  db.prepare(
    'UPDATE visitors SET verify_token = ?, verify_expires = ?, verify_sent_at = ? WHERE id = ?'
  ).run(token, verifyExpiry(), nowISO(), visitor.id);
  return { visitor, token };
}

const RESET_HOURS = 1;
const resetExpiry = () =>
  new Date(Date.now() + RESET_HOURS * 3600 * 1000).toISOString();

// 忘记密码：邮箱存在才发信；不存在也返回同样的页面，不泄露账号是否存在。
// 一分钟内重复请求不再发新信，但也不报错。
export function beginPasswordReset(emailInput) {
  const email = normalizeEmail(emailInput);
  const visitor = db
    .prepare('SELECT * FROM visitors WHERE email = ?')
    .get(email);
  if (!visitor) return { visitor: null, token: null };

  if (
    visitor.reset_sent_at &&
    Date.now() - Date.parse(visitor.reset_sent_at) < RESEND_SECONDS * 1000
  ) {
    return { visitor, token: null, throttled: true };
  }

  const token = newToken();
  db.prepare(
    'UPDATE visitors SET reset_token = ?, reset_expires = ?, reset_sent_at = ? WHERE id = ?'
  ).run(token, resetExpiry(), nowISO(), visitor.id);
  return { visitor, token };
}

export function findPasswordReset(tokenInput) {
  const token = String(tokenInput || '').trim();
  if (!token) return null;
  const visitor = db
    .prepare('SELECT * FROM visitors WHERE reset_token = ?')
    .get(token);
  if (!visitor) return null;
  if (visitor.reset_expires && visitor.reset_expires < nowISO()) return null;
  return visitor;
}

// 重设密码成功后：旧 token 作废；顺便把邮箱标成已确认（点重置链接已经证明邮箱在手）
export function resetPasswordWithToken(tokenInput, passwordInput) {
  const password = String(passwordInput || '');
  if (password.length < 6) throw new Error('密码至少 6 位');
  const visitor = findPasswordReset(tokenInput);
  if (!visitor) throw new Error('重置链接无效或已过期');

  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  db.prepare(
    `UPDATE visitors
       SET password_hash = ?, salt = ?,
           reset_token = NULL, reset_expires = NULL, reset_sent_at = NULL,
           email_verified = 1, verify_token = NULL, verify_expires = NULL,
           verify_sent_at = NULL, verify_next = NULL,
           last_seen_at = ?
     WHERE id = ?`
  ).run(hash, salt, nowISO(), visitor.id);
  return db
    .prepare('SELECT * FROM visitors WHERE id = ?')
    .get(visitor.id);
}

export function loginVisitor(emailInput, passwordInput) {
  const email = normalizeEmail(emailInput);
  const visitor = db
    .prepare('SELECT * FROM visitors WHERE email = ?')
    .get(email);
  if (!visitor) {
    const tag = createHash('sha256').update(email).digest('hex').slice(0, 8);
    console.log(`登录失败：邮箱未登记 #${tag}`);
    throw new Error('邮箱或密码不对');
  }

  const expected = Buffer.from(visitor.password_hash, 'hex');
  const variants = passwordVariants(passwordInput);
  let matched = -1;
  for (let i = 0; i < variants.length; i += 1) {
    const candidate = scryptSync(variants[i], visitor.salt, 64);
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    ) {
      matched = i;
      break;
    }
  }
  if (matched < 0) {
    console.log(`登录失败：访客 ${visitor.id} 密码不匹配`);
    throw new Error('邮箱或密码不对');
  }
  // 原样没匹配、规范化后匹配上了：说明多半是全角/空白问题，记一条方便排查
  if (matched > 0) {
    console.log(`登录：访客 ${visitor.id} 用规范化后的输入匹配成功（全角/空白）`);
  }

  if (!visitor.email_verified) {
    const unverified = new Error('邮箱还没确认，去邮件里点一下链接');
    unverified.code = 'unverified';
    unverified.email = visitor.email;
    throw unverified;
  }

  db.prepare('UPDATE visitors SET last_seen_at = ? WHERE id = ?').run(
    nowISO(),
    visitor.id
  );
  return visitor;
}

export function getVisitorById(id) {
  return db.prepare('SELECT * FROM visitors WHERE id = ?').get(id) || null;
}

export function createLampCodes(days = 30, count = 1) {
  const out = [];
  const d = Math.max(1, Math.min(3650, Math.round(Number(days) || 30)));
  const n = Math.max(1, Math.min(100, Math.round(Number(count) || 1)));
  for (let i = 0; i < n; i += 1) {
    const code = `LAMP-${randomBytes(4).toString('hex').toUpperCase()}`;
    db.prepare(
      'INSERT INTO lamp_codes (code, days, created_at) VALUES (?, ?, ?)'
    ).run(code, d, nowISO());
    out.push(code);
  }
  return out;
}

export function getPendingLampRequest(visitorId) {
  return (
    db
      .prepare(
        "SELECT * FROM lamp_requests WHERE visitor_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1"
      )
      .get(visitorId) || null
  );
}

export function createLampRequest(visitorId, note, amount = '', days = 30, wxName = '') {
  const visitor = getVisitorById(visitorId);
  if (!visitor) throw new Error('先登录');
  const existing = getPendingLampRequest(visitorId);
  if (existing) return existing;

  const wx = String(wxName || '').trim().slice(0, 40);
  if (wx) {
    // 记住微信昵称，下次添油自动带出；后台靠它和到账通知对账
    db.prepare('UPDATE visitors SET wx_name = ? WHERE id = ?').run(wx, visitorId);
  }

  const result = db
    .prepare(
      `INSERT INTO lamp_requests (visitor_id, note, amount, days, status, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`
    )
    .run(
      visitorId,
      String(note || '').slice(0, 500),
      String(amount || '').slice(0, 50),
      Math.max(1, Math.min(3650, Math.round(Number(days) || 30))),
      nowISO()
    );

  return db
    .prepare('SELECT * FROM lamp_requests WHERE id = ?')
    .get(Number(result.lastInsertRowid));
}

export function listLampRequests(status = 'pending', limit = 50) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  if (status === 'all') {
    return db
      .prepare(
        `SELECT r.*, v.name, v.email
         FROM lamp_requests r JOIN visitors v ON v.id = r.visitor_id
         ORDER BY r.created_at DESC LIMIT ?`
      )
      .all(n);
  }
  return db
    .prepare(
      `SELECT r.*, v.name, v.email
       FROM lamp_requests r JOIN visitors v ON v.id = r.visitor_id
       WHERE r.status = ? ORDER BY r.created_at DESC LIMIT ?`
    )
    .all(status, n);
}

export function confirmLampRequest(requestId) {
  const request = db
    .prepare('SELECT * FROM lamp_requests WHERE id = ?')
    .get(Number(requestId));
  if (!request) throw new Error('没有这笔添油');
  if (request.status !== 'pending') throw new Error('这笔已经处理过了');

  const visitor = getVisitorById(request.visitor_id);
  if (!visitor) throw new Error('访客不存在');

  const now = new Date();
  const current = visitor.paid_until ? new Date(visitor.paid_until) : null;
  const base = current && current > now ? current : now;
  const until = new Date(
    base.getTime() + request.days * 86400000
  ).toISOString();

  db.prepare('UPDATE visitors SET paid_until = ? WHERE id = ?').run(
    until,
    request.visitor_id
  );
  db.prepare(
    "UPDATE lamp_requests SET status = 'confirmed', decided_at = ? WHERE id = ?"
  ).run(nowISO(), request.id);

  return {
    request,
    until,
    days: request.days,
    visitor: { id: visitor.id, name: visitor.name, email: visitor.email }
  };
}

// 兜底：守夜人收到钱但访客没走登记流程时，直接给指定访客加灯油
export function grantLampDays(visitorId, days = 30) {
  const visitor = getVisitorById(visitorId);
  if (!visitor) throw new Error('访客不存在');
  const n = Math.max(1, Math.min(3650, Math.round(Number(days) || 30)));
  const now = new Date();
  const current = visitor.paid_until ? new Date(visitor.paid_until) : null;
  const base = current && current > now ? current : now;
  const until = new Date(base.getTime() + n * 86400000).toISOString();
  db.prepare('UPDATE visitors SET paid_until = ? WHERE id = ?').run(
    until,
    visitorId
  );
  return {
    until,
    days: n,
    visitor: { id: visitor.id, name: visitor.name, email: visitor.email }
  };
}

export function rejectLampRequest(requestId) {
  const request = db
    .prepare('SELECT * FROM lamp_requests WHERE id = ?')
    .get(Number(requestId));
  if (!request) throw new Error('没有这笔添油');
  if (request.status !== 'pending') throw new Error('这笔已经处理过了');
  db.prepare(
    "UPDATE lamp_requests SET status = 'rejected', decided_at = ? WHERE id = ?"
  ).run(nowISO(), request.id);
  return request;
}

export function redeemLampCode(codeInput, visitorId) {
  const code = String(codeInput || '').trim().toUpperCase();
  const row = db.prepare('SELECT * FROM lamp_codes WHERE code = ?').get(code);
  if (!row) throw new Error('没有这个灯油码');
  if (row.used_by) throw new Error('这个灯油码已经用过了');

  const visitor = getVisitorById(visitorId);
  if (!visitor) throw new Error('先登录');

  const now = new Date();
  const current = visitor.paid_until ? new Date(visitor.paid_until) : null;
  const base = current && current > now ? current : now;
  const until = new Date(base.getTime() + row.days * 86400000).toISOString();

  db.prepare('UPDATE visitors SET paid_until = ? WHERE id = ?').run(
    until,
    visitorId
  );
  db.prepare(
    'UPDATE lamp_codes SET used_by = ?, used_at = ? WHERE code = ?'
  ).run(visitorId, nowISO(), code);

  return { until, days: row.days };
}
