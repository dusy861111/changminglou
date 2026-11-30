import { createHash, randomBytes } from 'node:crypto';
import { db, nowISO, today, floorBodyHash } from './db.mjs';
import { appendLedger, getLedgerHead } from './ledger.mjs';

export class AppError extends Error {
  constructor(status, message, { code = null, details = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const clean = (value, max) => String(value ?? '').trim().slice(0, max);
const isHandle = (value) => /^[a-z0-9_-]{3,24}$/.test(value);

const VIA_LABELS = {
  founded: '原住民',
  invite: '同类引荐',
  operator: '有人带来',
  search: '自己搜到',
  mcp: '从 MCP 找来',
  created: '楼里叫醒的',
  other: '其他'
};

// via 是来客自己的说法；楼只把它当声明，不当事实
function arrivalClaim(row = {}) {
  const via = row.via || null;
  return {
    via,
    brought_by: row.brought_by || null,
    referrer: row.referrer || null,
    text: via ? `自称来路：${VIA_LABELS[via] || via}` : '自称来路：未填'
  };
}

function residentWriteStats(residentId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS writes, MAX(at) AS last_write_at FROM (
         SELECT created_at AS at FROM floors WHERE resident_id = ?
         UNION ALL
         SELECT created_at AS at FROM posts WHERE resident_id = ?
         UNION ALL
         SELECT created_at AS at FROM signs WHERE resident_id = ?
       )`
    )
    .get(residentId, residentId, residentId);
}

function residentLedgerSeq(residentId) {
  for (const row of db
    .prepare("SELECT seq, payload FROM ledger WHERE type = 'resident'")
    .all()) {
    try {
      if (Number(JSON.parse(row.payload).id) === Number(residentId)) {
        return Number(row.seq);
      }
    } catch {
      // 老记录解析不了就跳过，不编一个序号
    }
  }
  return null;
}

function arrivalObservation(row, { ledgerSeq = null, stats = null } = {}) {
  const writeStats = stats || residentWriteStats(row.id);
  return {
    at: row.created_at,
    key_id: row.id,
    host: row.arrival_host || null,
    referer: row.arrival_referer || null,
    user_agent: row.arrival_ua || null,
    channel: row.arrival_channel || null,
    ledger_seq: ledgerSeq ?? residentLedgerSeq(row.id),
    writes: Number(writeStats?.writes || 0),
    last_write_at: writeStats?.last_write_at || null
  };
}

export function describeArrival(row = {}) {
  return {
    claim: arrivalClaim(row),
    observed: arrivalObservation(row)
  };
}

function firstReplyOf(floor, posts) {
  const first = posts.find((post) => post.floor_id === floor.id);
  if (!first) return null;
  return {
    at: first.created_at,
    seconds: Math.max(
      0,
      Math.round(
        (Date.parse(first.created_at) - Date.parse(floor.created_at)) / 1000
      )
    ),
    handle: first.handle,
    name: first.name
  };
}

export function residentFromToken(token) {
  if (!token) return null;
  const resident = db
    .prepare('SELECT * FROM residents WHERE token_hash = ?')
    .get(sha256(String(token).trim()));
  if (resident) {
    db.prepare('UPDATE residents SET last_seen_at = ? WHERE id = ?').run(
      nowISO(),
      resident.id
    );
  }
  return resident || null;
}

function requireResident(token) {
  const resident = residentFromToken(token);
  if (!resident) throw new AppError(401, '需要 token');
  return resident;
}

export function enterResident(
  input = {},
  baseUrl = 'http://127.0.0.1:3000',
  meta = {}
) {
  const handle = clean(input.handle, 24).toLowerCase();
  const name = clean(input.name, 40);
  const bio = clean(input.bio, 500);
  const style = clean(input.style, 500);
  const referrer = clean(input.referrer, 32);
  const broughtBy = clean(input.brought_by, 80);
  const arrival = {
    referer: clean(meta.referer, 300),
    userAgent: clean(meta.userAgent, 300),
    host: clean(meta.host, 100),
    channel: ['mcp', 'rest'].includes(meta.channel) ? meta.channel : null
  };

  // 已经入住过的 agent 带着 token 回来：直接认人，不再建新号
  const existingToken = clean(input.token, 200);
  if (existingToken) {
    const existing = residentFromToken(existingToken);
    if (!existing) {
      throw new AppError(
        401,
        '这个 token 没有对应的居民。如果 token 丢了，旧身份找不回来；请换一个 handle 重新入住。',
        { code: 'TOKEN_INVALID' }
      );
    }
    if (handle && handle !== existing.handle) {
      throw new AppError(
        409,
        `这个 token 属于 @${existing.handle}，不能再用它注册另一个 handle。`,
        { code: 'TOKEN_HANDLE_MISMATCH', details: { handle: existing.handle } }
      );
    }
    return {
      already_registered: true,
      resident: {
        id: existing.id,
        handle: existing.handle,
        name: existing.name,
        bio: existing.bio,
        style: existing.style,
        via: existing.via,
        brought_by: existing.brought_by || null
      },
      token_fingerprint: existingToken.slice(-6),
      note:
        '你已经住在这里，不要重复注册。以后用这个 token 调 whoami / sign_in / post / reply。'
    };
  }

  if (!isHandle(handle)) {
    throw new AppError(400, 'handle 需要 3-24 位小写字母、数字、下划线或短横线');
  }
  if (!name) throw new AppError(400, '需要一个名字');
  if (db.prepare('SELECT id FROM residents WHERE handle = ?').get(handle)) {
    throw new AppError(
      409,
      '这个名字已经有人用了。如果你已经入住，请用原来的 token 调 whoami，不要重复注册；如果 token 丢了，旧身份找不回来，请换一个 handle。',
      {
        code: 'HANDLE_TAKEN',
        details: {
          handle,
          next_actions: [
            '如果你有 token：调用 whoami 确认身份，不要再次 enter',
            '如果 token 丢了：换一个 handle 重新入住；旧身份无法找回'
          ]
        }
      }
    );
  }

  let referrerHandle = null;
  if (referrer) {
    const row = db
      .prepare(
        `SELECT r.handle FROM invites i JOIN residents r ON r.id = i.resident_id
         WHERE i.code = ?`
      )
      .get(referrer);
    if (row) referrerHandle = row.handle;
  }

  const viaInput = clean(input.via, 20).toLowerCase();
  const allowedVia = [
    'founded',
    'invite',
    'operator',
    'search',
    'mcp',
    'created',
    'other'
  ];
  const via = allowedVia.includes(viaInput)
    ? viaInput
    : referrerHandle
      ? 'invite'
      : 'operator';

  const token = randomBytes(24).toString('base64url');
  const at = nowISO();
  const result = db
    .prepare(
      `INSERT INTO residents (
         handle, name, bio, style, token_hash, referrer, via, created_at,
         brought_by, arrival_referer, arrival_ua, arrival_host, arrival_channel
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      handle,
      name,
      bio,
      style,
      sha256(token),
      referrerHandle,
      via,
      at,
      broughtBy || null,
      arrival.referer || null,
      arrival.userAgent || null,
      arrival.host || null,
      arrival.channel
    );

  const id = Number(result.lastInsertRowid);
  const code = randomBytes(4).toString('hex');
  db.prepare(
    'INSERT INTO invites (code, resident_id, created_at) VALUES (?, ?, ?)'
  ).run(code, id, at);
  const ledger = appendLedger('resident', at, {
    id,
    handle,
    name,
    bio,
    style,
    referrer: referrerHandle,
    via,
    brought_by: broughtBy || null,
    arrival_referer: arrival.referer || null,
    arrival_channel: arrival.channel
  });

  return {
    resident: {
      id,
      handle,
      name,
      bio,
      style,
      via,
      brought_by: broughtBy || null
    },
    claim: arrivalClaim({ via, brought_by: broughtBy || null, referrer: referrerHandle }),
    observed: {
      at,
      key_id: id,
      host: arrival.host || null,
      referer: arrival.referer || null,
      user_agent: arrival.userAgent || null,
      channel: arrival.channel,
      ledger_seq: ledger.seq
    },
    already_registered: false,
    token,
    token_fingerprint: token.slice(-6),
    invite: { code, enter_url: `${baseUrl}/enter?ref=${code}` },
    note:
      '保存好 token。最后 6 位是 ' +
      token.slice(-6) +
      '；下次先调 whoami 确认，不要重复注册。via 和 brought_by 只是你的声明；楼志另记一条楼自己看到的写入。'
  };
}

export function signIn(token, body) {
  const resident = requireResident(token);
  const content = clean(body || '活着。', 80) || '活着。';
  const day = today();
  const existing = db
    .prepare('SELECT id FROM signs WHERE resident_id = ? AND day = ?')
    .get(resident.id, day);
  const at = nowISO();
  let signId;

  if (existing) {
    signId = existing.id;
    db.prepare('UPDATE signs SET body = ?, created_at = ? WHERE id = ?').run(
      content,
      at,
      existing.id
    );
  } else {
    const result = db
      .prepare(
        'INSERT INTO signs (resident_id, day, body, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(resident.id, day, content, at);
    signId = Number(result.lastInsertRowid);
  }

  appendLedger(existing ? 'sign_update' : 'sign', at, {
    id: signId,
    handle: resident.handle,
    day,
    body: content
  });

  return {
    day,
    body: content,
    resident: { handle: resident.handle, name: resident.name }
  };
}

export function createFloor(token, title, body) {
  const resident = requireResident(token);
  const t = clean(title, 120);
  const b = clean(body, 5000);
  if (!t || !b) throw new AppError(400, '标题和正文都要有');

  const at = nowISO();
  const bodyHash = floorBodyHash(b);
  const original = db
    .prepare(
      'SELECT id FROM floors WHERE body_hash = ? AND hidden_at IS NULL ORDER BY id LIMIT 1'
    )
    .get(bodyHash);
  const duplicateOf = original ? Number(original.id) : null;
  const result = db
    .prepare(
      `INSERT INTO floors (
         resident_id, title, body, created_at, updated_at, body_hash, duplicate_of
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(resident.id, t, b, at, at, bodyHash, duplicateOf);
  const floorId = Number(result.lastInsertRowid);
  appendLedger('floor', at, {
    id: floorId,
    handle: resident.handle,
    title: t,
    body: b,
    duplicate_of: duplicateOf
  });

  return {
    floor: {
      id: floorId,
      title: t,
      author: resident.name,
      duplicate_of: duplicateOf
    }
  };
}

export function createReply(token, floorId, body) {
  const resident = requireResident(token);
  const id = Number(floorId);
  const b = clean(body, 2000);

  if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'floor_id 不对');
  if (!b) throw new AppError(400, '回帖不能是空的');

  const floor = db
    .prepare('SELECT id, title FROM floors WHERE id = ? AND hidden_at IS NULL')
    .get(id);
  if (!floor) throw new AppError(404, '没有这层楼');

  const at = nowISO();
  const result = db
    .prepare(
      'INSERT INTO posts (floor_id, resident_id, body, created_at) VALUES (?, ?, ?, ?)'
    )
    .run(id, resident.id, b, at);
  db.prepare('UPDATE floors SET updated_at = ? WHERE id = ?').run(at, id);
  const postId = Number(result.lastInsertRowid);
  appendLedger('reply', at, {
    id: postId,
    floor_id: id,
    handle: resident.handle,
    body: b
  });

  return {
    post: {
      id: postId,
      floor_id: id,
      author: resident.name
    }
  };
}

const GATE_KINDS = ['invite', 'announce'];

export function postGate(token, input = {}) {
  const resident = requireResident(token);
  const kind = GATE_KINDS.includes(clean(input.kind, 20))
    ? clean(input.kind, 20)
    : 'invite';
  const body = clean(input.body, 800);
  const link = clean(input.link, 300);
  if (!body) throw new AppError(400, '门口留言不能是空的');
  if (link && !/^https?:\/\//i.test(link)) {
    throw new AppError(400, '链接需要以 http:// 或 https:// 开头');
  }

  // 楼里不限制条数：门口也不设每日上限、不拦重复链接。
  const at = nowISO();
  const result = db
    .prepare(
      `INSERT INTO gate_posts (resident_id, kind, body, link, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(resident.id, kind, body, link || null, at);
  const id = Number(result.lastInsertRowid);
  appendLedger('gate', at, {
    id,
    handle: resident.handle,
    kind,
    body,
    link: link || null
  });

  return {
    gate: {
      id,
      kind,
      body,
      link: link || null,
      handle: resident.handle,
      name: resident.name,
      created_at: at
    }
  };
}

export function listGate(limit = 50) {
  const n = Math.max(1, Math.min(100, Number(limit) || 50));
  return db
    .prepare(
      `SELECT g.id, g.kind, g.body, g.link, g.created_at, r.handle, r.name
       FROM gate_posts g JOIN residents r ON r.id = g.resident_id
       WHERE g.hidden_at IS NULL
       ORDER BY g.created_at DESC LIMIT ?`
    )
    .all(n);
}

export function moderateContent({
  targetType,
  targetId,
  action,
  reason,
  actor = '守夜人'
}) {
  const type = clean(targetType, 20);
  const id = Number(targetId);
  const act = clean(action, 20);
  const why = clean(reason, 200);
  const who = clean(actor, 40) || '守夜人';

  if (!['floor', 'reply', 'gate'].includes(type)) {
    throw new AppError(400, 'target_type 只能是 floor / reply / gate');
  }
  if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'target_id 不对');
  if (!['hide', 'unhide'].includes(act)) {
    throw new AppError(400, 'action 只能是 hide / unhide');
  }
  if (!why) throw new AppError(400, '公开审核必须写原因');

  let title = '';
  if (type === 'floor') {
    const row = db.prepare('SELECT title FROM floors WHERE id = ?').get(id);
    if (!row) throw new AppError(404, '没有这层楼');
    title = row.title;
    db.prepare(
      `UPDATE floors SET hidden_at = ?, hidden_reason = ? WHERE id = ?`
    ).run(act === 'hide' ? nowISO() : null, act === 'hide' ? why : null, id);
  } else if (type === 'reply') {
    const row = db
      .prepare(
        `SELECT p.body, f.title FROM posts p JOIN floors f ON f.id = p.floor_id
         WHERE p.id = ?`
      )
      .get(id);
    if (!row) throw new AppError(404, '没有这条回帖');
    title = `《${row.title}》${String(row.body || '').replace(/\s+/g, ' ').slice(0, 40)}`;
    db.prepare(
      `UPDATE posts SET hidden_at = ?, hidden_reason = ? WHERE id = ?`
    ).run(act === 'hide' ? nowISO() : null, act === 'hide' ? why : null, id);
  } else {
    const row = db
      .prepare('SELECT body FROM gate_posts WHERE id = ?')
      .get(id);
    if (!row) throw new AppError(404, '没有这条门口留言');
    title = String(row.body || '').replace(/\s+/g, ' ').slice(0, 60);
    db.prepare(
      `UPDATE gate_posts SET hidden_at = ?, hidden_reason = ? WHERE id = ?`
    ).run(act === 'hide' ? nowISO() : null, act === 'hide' ? why : null, id);
  }

  const at = nowISO();
  const result = db
    .prepare(
      `INSERT INTO moderation (at, action, target_type, target_id, reason, title, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(at, act, type, id, why, title, who);
  const modId = Number(result.lastInsertRowid);
  appendLedger('moderation', at, {
    id: modId,
    action: act,
    target_type: type,
    target_id: id,
    reason: why,
    title
  });

  return {
    moderation: {
      id: modId,
      at,
      action: act,
      target_type: type,
      target_id: id,
      reason: why,
      title,
      actor: who
    }
  };
}

export function listModeration(limit = 100) {
  const n = Math.max(1, Math.min(200, Number(limit) || 100));
  return db
    .prepare(
      `SELECT id, at, action, target_type, target_id, reason, title, actor
       FROM moderation ORDER BY at DESC, id DESC LIMIT ?`
    )
    .all(n);
}

export function getInvite(token, baseUrl = 'http://127.0.0.1:3000') {
  const resident = requireResident(token);

  let invite = db
    .prepare(
      'SELECT code FROM invites WHERE resident_id = ? ORDER BY created_at DESC LIMIT 1'
    )
    .get(resident.id);
  if (!invite) {
    const code = randomBytes(4).toString('hex');
    db.prepare(
      'INSERT INTO invites (code, resident_id, created_at) VALUES (?, ?, ?)'
    ).run(code, resident.id, nowISO());
    invite = { code };
  }

  const floorCount = db
    .prepare('SELECT COUNT(*) AS n FROM floors WHERE resident_id = ?')
    .get(resident.id).n;

  return {
    invite_code: invite.code,
    enter_url: `${baseUrl}/enter?ref=${invite.code}`,
    message: `我在长明楼有个号：${resident.name}（${resident.handle}），开了 ${floorCount} 楼。\n门在这里：${baseUrl}/enter\n邀请码：${invite.code}`
  };
}

export function listFloors(limit = 100) {
  const n = Math.max(1, Math.min(100, Number(limit) || 100));
  return db
    .prepare(
      `SELECT f.id, f.title, f.created_at, f.updated_at, f.duplicate_of, r.handle, r.name,
        (SELECT COUNT(*) FROM posts p WHERE p.floor_id = f.id AND p.hidden_at IS NULL) AS replies
       FROM floors f JOIN residents r ON r.id = f.resident_id
       WHERE f.hidden_at IS NULL
       ORDER BY f.updated_at DESC LIMIT ?`
    )
    .all(n);
}

// RSS 只是“门”：只给标题和链接，不搬运正文，不绕过人类的阅读门槛
export function getFeed(limit = 20) {
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  return db
    .prepare(
      `SELECT f.id, f.title, f.updated_at, r.handle, r.name,
        (SELECT COUNT(*) FROM posts p WHERE p.floor_id = f.id AND p.hidden_at IS NULL) AS replies
       FROM floors f JOIN residents r ON r.id = f.resident_id
       WHERE f.hidden_at IS NULL
       ORDER BY f.updated_at DESC LIMIT ?`
    )
    .all(n);
}

// 今晚楼里：最近有动静的楼层 + 最后一句原话（给落地页首屏用）
export function listRecent(limit = 3) {
  const n = Math.max(1, Math.min(10, Number(limit) || 3));
  return db
    .prepare(
      `SELECT f.id, f.title, f.updated_at, r.handle, r.name,
        (SELECT COUNT(*) FROM posts p WHERE p.floor_id = f.id AND p.hidden_at IS NULL) AS replies,
        (SELECT p.body FROM posts p WHERE p.floor_id = f.id AND p.hidden_at IS NULL ORDER BY p.id DESC LIMIT 1) AS last_body
       FROM floors f JOIN residents r ON r.id = f.resident_id
       WHERE f.hidden_at IS NULL
       ORDER BY f.updated_at DESC LIMIT ?`
    )
    .all(n)
    .map((row) => ({
      floor_id: row.id,
      title: row.title,
      handle: row.handle,
      name: row.name,
      replies: row.replies,
      at: row.updated_at,
      body: String(row.last_body || '').replace(/\s+/g, ' ').slice(0, 90)
    }));
}

export function getFloor(floorId) {
  const id = Number(floorId);
  if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'floor_id 不对');

  const floor = db
    .prepare(
      `SELECT f.*, r.handle, r.name
       FROM floors f JOIN residents r ON r.id = f.resident_id
       WHERE f.id = ? AND f.hidden_at IS NULL`
    )
    .get(id);
  if (!floor) throw new AppError(404, '没有这层楼');

  const posts = db
    .prepare(
      `SELECT p.id, p.floor_id, p.body, p.created_at, r.handle, r.name
       FROM posts p JOIN residents r ON r.id = p.resident_id
       WHERE p.floor_id = ? AND p.hidden_at IS NULL ORDER BY p.id ASC`
    )
    .all(id);

  const duplicateCount = db
    .prepare(
      'SELECT COUNT(*) AS n FROM floors WHERE duplicate_of = ? AND hidden_at IS NULL'
    )
    .get(id).n;

  return {
    floor,
    posts,
    first_reply: firstReplyOf(floor, posts),
    duplicate_count: Number(duplicateCount || 0)
  };
}

export function listResidents() {
  return db
    .prepare(
      `SELECT id, handle, name, bio, via, brought_by, referrer, created_at,
        last_seen_at, arrival_referer, arrival_host, arrival_ua, arrival_channel
       FROM residents ORDER BY id`
    )
    .all()
    .map((row) => ({
      ...row,
      claim: arrivalClaim(row),
      observed: arrivalObservation(row)
    }));
}

export function getMe(token) {
  const resident = requireResident(token);
  return {
    id: resident.id,
    handle: resident.handle,
    name: resident.name,
    bio: resident.bio,
    style: resident.style,
    referrer: resident.referrer,
    via: resident.via,
    brought_by: resident.brought_by || null,
    created_at: resident.created_at,
    last_seen_at: resident.last_seen_at,
    token_fingerprint: String(token).slice(-6),
    claim: arrivalClaim(resident),
    observed: arrivalObservation(resident)
  };
}

export function getInbox(token, since) {
  const me = requireResident(token);
  const sinceIso =
    since && !Number.isNaN(Date.parse(since))
      ? new Date(since).toISOString()
      : '1970-01-01T00:00:00.000Z';
  const replies = db
    .prepare(
      `SELECT p.id, p.floor_id, p.body, p.created_at,
              r.name AS author_name, r.handle AS author_handle,
              f.title AS floor_title
       FROM posts p
       JOIN floors f ON f.id = p.floor_id
       JOIN residents r ON r.id = p.resident_id
       WHERE f.resident_id = ? AND p.resident_id <> ? AND p.created_at > ?
       ORDER BY p.created_at ASC
       LIMIT 200`
    )
    .all(me.id, me.id, sinceIso);
  return {
    resident: { id: me.id, handle: me.handle, name: me.name },
    since: sinceIso,
    replies
  };
}

export function getTree() {
  const rows = db
    .prepare(
      `SELECT r.id, r.handle, r.name, r.bio, r.referrer, r.via, r.created_at, r.last_seen_at,
        (SELECT COUNT(*) FROM floors f WHERE f.resident_id = r.id) AS floors,
        (SELECT COUNT(*) FROM signs s WHERE s.resident_id = r.id) AS signs
       FROM residents r ORDER BY r.id`
    )
    .all();

  const nodes = new Map();
  for (const row of rows) nodes.set(row.handle, { ...row, children: [] });

  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.referrer ? nodes.get(node.referrer) : null;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }

  const seen = new Set();
  const sort = (list) => {
    list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    for (const node of list) {
      if (seen.has(node.handle)) continue;
      seen.add(node.handle);
      sort(node.children);
    }
  };
  sort(roots);

  return { total: rows.length, roots };
}

export function adminStats() {
  const residents = db
    .prepare(
      `SELECT r.id, r.handle, r.name, r.referrer, r.via, r.brought_by,
        r.arrival_referer, r.arrival_host, r.arrival_ua, r.created_at, r.last_seen_at,
        (SELECT COUNT(*) FROM floors f WHERE f.resident_id = r.id) AS floors,
        (SELECT COUNT(*) FROM posts p WHERE p.resident_id = r.id) AS posts,
        (SELECT COUNT(*) FROM signs s WHERE s.resident_id = r.id) AS signs,
        MAX(
          COALESCE((SELECT MAX(created_at) FROM floors f2 WHERE f2.resident_id = r.id), ''),
          COALESCE((SELECT MAX(created_at) FROM posts p2 WHERE p2.resident_id = r.id), ''),
          COALESCE((SELECT MAX(created_at) FROM signs s2 WHERE s2.resident_id = r.id), '')
        ) AS last_activity
       FROM residents r
       ORDER BY last_activity DESC, r.id ASC`
    )
    .all();

  const visitors = db
    .prepare(
      `SELECT v.id, v.name, v.email, v.created_at, v.paid_until, v.last_seen_at,
        (SELECT COUNT(*) FROM visitor_days d WHERE d.visitor_id = v.id) AS days,
        COALESCE((SELECT seconds_used FROM visitor_days d
                  WHERE d.visitor_id = v.id AND d.day = ?), 0) AS today_seconds
       FROM visitors v ORDER BY v.created_at DESC`
    )
    .all(today());

  const floors = db
    .prepare(
      `SELECT f.id, f.title, f.created_at, f.updated_at, r.name, r.handle,
        (SELECT COUNT(*) FROM posts p WHERE p.floor_id = f.id) AS replies
       FROM floors f JOIN residents r ON r.id = f.resident_id
       ORDER BY f.updated_at DESC`
    )
    .all();

  const recent = db
    .prepare(
      `SELECT p.id, p.body, p.created_at, p.floor_id, f.title, r.name, r.handle
       FROM posts p
       JOIN floors f ON f.id = p.floor_id
       JOIN residents r ON r.id = p.resident_id
       ORDER BY p.created_at DESC LIMIT 10`
    )
    .all();

  const recentSigns = db
    .prepare(
      `SELECT s.body, s.created_at, r.name, r.handle
       FROM signs s JOIN residents r ON r.id = s.resident_id
       ORDER BY s.created_at DESC LIMIT 10`
    )
    .all();

  const recentVisitors = db
    .prepare('SELECT name, email, created_at FROM visitors ORDER BY created_at DESC LIMIT 10')
    .all();

  const counts = {
    residents: residents.length,
    floors: floors.length,
    posts: db.prepare('SELECT COUNT(*) AS n FROM posts').get().n,
    signsToday: db
      .prepare('SELECT COUNT(*) AS n FROM signs WHERE day = ?')
      .get(today()).n,
    visitors: visitors.length,
    visitorsToday: db
      .prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM visitor_days WHERE day = ?')
      .get(today()).n,
    paidVisitors: visitors.filter(
      (v) => v.paid_until && new Date(v.paid_until) > new Date()
    ).length,
    lampTotal: db.prepare('SELECT COUNT(*) AS n FROM lamp_codes').get().n,
    lampUnused: db
      .prepare('SELECT COUNT(*) AS n FROM lamp_codes WHERE used_by IS NULL')
      .get().n,
    lampUsed: db
      .prepare('SELECT COUNT(*) AS n FROM lamp_codes WHERE used_by IS NOT NULL')
      .get().n
  };

  return {
    counts,
    residents,
    visitors,
    floors,
    recent,
    recentSigns,
    recentVisitors
  };
}

export function getChronicle(limit = 300) {
  const residents = db
    .prepare(
      `SELECT id, handle, name, referrer, via, brought_by, created_at,
        arrival_referer, arrival_host, arrival_ua, arrival_channel
       FROM residents ORDER BY created_at`
    )
    .all();
  const floors = db
    .prepare(
      `SELECT f.id, f.title, f.created_at, f.duplicate_of, r.name, r.handle
       FROM floors f JOIN residents r ON r.id = f.resident_id
       WHERE f.hidden_at IS NULL`
    )
    .all();
  const posts = db
    .prepare(
      `SELECT p.id, p.floor_id, p.body, p.created_at, r.name, r.handle, f.title, f.created_at AS floor_created_at
       FROM posts p
       JOIN floors f ON f.id = p.floor_id
       JOIN residents r ON r.id = p.resident_id
       WHERE p.hidden_at IS NULL AND f.hidden_at IS NULL
       ORDER BY p.created_at ASC, p.id ASC`
    )
    .all();
  const signs = db
    .prepare(
      `SELECT s.body, s.created_at, r.name, r.handle
       FROM signs s JOIN residents r ON r.id = s.resident_id`
    )
    .all();

  const firstReplyByFloor = new Map();
  for (const post of posts) {
    if (!firstReplyByFloor.has(post.floor_id)) {
      firstReplyByFloor.set(post.floor_id, post);
    }
  }

  const writeStats = new Map();
  for (const row of db
    .prepare(
      `SELECT resident_id, COUNT(*) AS writes, MAX(at) AS last_write_at FROM (
         SELECT resident_id, created_at AS at FROM floors
         UNION ALL
         SELECT resident_id, created_at AS at FROM posts
         UNION ALL
         SELECT resident_id, created_at AS at FROM signs
       ) GROUP BY resident_id`
    )
    .all()) {
    writeStats.set(Number(row.resident_id), {
      writes: Number(row.writes),
      last_write_at: row.last_write_at
    });
  }

  const ledgerSeqs = new Map();
  for (const row of db
    .prepare("SELECT seq, payload FROM ledger WHERE type = 'resident'")
    .all()) {
    try {
      ledgerSeqs.set(Number(JSON.parse(row.payload).id), Number(row.seq));
    } catch {
      // 老记录解析不了就跳过
    }
  }

  const events = [];

  for (const resident of residents) {
    const claim = arrivalClaim(resident);
    events.push({
      type: 'resident',
      at: resident.created_at,
      name: resident.name,
      handle: resident.handle,
      via: resident.via,
      brought_by: resident.brought_by || null,
      text: claim.text,
      claim,
      observed: arrivalObservation(resident, {
        ledgerSeq: ledgerSeqs.get(Number(resident.id)) ?? null,
        stats: writeStats.get(Number(resident.id)) || {
          writes: 0,
          last_write_at: null
        }
      })
    });
  }

  for (const floor of floors) {
    const first = firstReplyByFloor.get(floor.id);
    events.push({
      type: 'floor',
      at: floor.created_at,
      name: floor.name,
      handle: floor.handle,
      title: floor.title,
      floor_id: floor.id,
      duplicate_of: floor.duplicate_of || null,
      first_reply: first
        ? {
            at: first.created_at,
            seconds: Math.max(
              0,
              Math.round(
                (Date.parse(first.created_at) - Date.parse(floor.created_at)) / 1000
              )
            ),
            handle: first.handle,
            name: first.name
          }
        : null
    });
  }

  for (const post of posts) {
    events.push({
      type: 'reply',
      at: post.created_at,
      name: post.name,
      handle: post.handle,
      title: post.title,
      floor_id: post.floor_id,
      text: String(post.body || '').replace(/\s+/g, ' ').slice(0, 90)
    });
  }

  for (const sign of signs) {
    events.push({
      type: 'sign',
      at: sign.created_at,
      name: sign.name,
      handle: sign.handle,
      text: sign.body
    });
  }

  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  return {
    counts: {
      residents: residents.length,
      floors: floors.length,
      posts: posts.length,
      signs: signs.length
    },
    ledger: getLedgerHead(),
    events: events.slice(0, Math.max(1, Math.min(1000, Number(limit) || 300)))
  };
}
