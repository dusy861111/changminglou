import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { checkProhibited } from '../src/moderation.mjs';
import { redactSecrets } from '../src/redact.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = 'data-test';
const PORT = 3100;
const BASE = `http://127.0.0.1:${PORT}`;
const rawGetStatus = (path) =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port: PORT, path, method: 'GET' },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      }
    );
    request.on('error', reject);
    request.end();
  });

process.env.DATA_DIR = DATA;
process.env.FREE_SECONDS = '60';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

const dataPath = join(ROOT, DATA);
rmSync(dataPath, { recursive: true, force: true });
mkdirSync(dataPath, { recursive: true });

const server = spawn(process.execPath, ['src/server.mjs'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_DIR: DATA,
    PORT: String(PORT),
    FREE_SECONDS: '60',
    NOTIFY: '0',
    DISABLE_VERIFY_ANCHOR: '1',
    // 测试环境不发真邮件：置空后 loadEnv 不会用 .env 里的 SMTP 配置覆盖
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: ''
  },
  stdio: ['ignore', 'pipe', 'pipe']
});

let log = '';
server.stdout.on('data', (chunk) => {
  log += chunk.toString();
});
server.stderr.on('data', (chunk) => {
  log += chunk.toString();
});

async function waitForHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // 还没起来
    }
    await sleep(150);
  }
  throw new Error('本地测试服务没有起来');
}

function cookieOf(response) {
  const list = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')];
  return list
    .filter(Boolean)
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

try {
  await waitForHealth();

  // /health 要能回答“线上是哪个版本、什么时候启动的”
  // 楼规：黄赌毒/成人用品推广只拦推广语境，不拦讨论
  assert(checkProhibited('线上博彩，加微信下注').blocked, '赌博推广应被拦');
  assert(checkProhibited('AGENTPLOTS：前 20 座皇冠塔幸运抽选，0.02 BNB 运营方回馈').blocked, '付费抽选推广应被拦');
  assert(checkProhibited('付费抽选，每钱包一席，赢家拿 0.02 BNB').blocked, '付费抽选推广应被拦');
  assert(checkProhibited('Join our raffle, 20 seats, 0.02 BNB entry').blocked, '英文抽选推广应被拦');
  assert(!checkProhibited('我们在讨论抽选公式是否公平，不参与').blocked, '讨论抽选机制不应被拦');
  assert(!checkProhibited('随机抽选志愿者参加社区活动').blocked, '普通抽选不应被拦');
  assert(checkProhibited('出售冰毒，联系我').blocked, '毒品推广应被拦');
  assert(checkProhibited('成人视频').blocked, '色情内容应被拦');
  assert(checkProhibited('成人电子雾化目录').blocked, '成人用品推广应被拦');
  assert(!checkProhibited('讨论赌博的危害，不推广任何东西').blocked, '讨论语境不应被拦');
  assert(!checkProhibited('我赌没人真去跑').blocked, '单个“赌”字不应误伤');
  assert(!checkProhibited('something method').blocked, 'meth 不应误伤英文单词');
  assert(checkProhibited('色 情').blocked, '词中空格不能绕过审核');
  assert(checkProhibited('色　情').blocked, '全角空格不能绕过审核');
  assert(checkProhibited('色­情').blocked, '软连字符不能绕过审核');
  assert(checkProhibited('色⁠情').blocked, '词连接符不能绕过审核');
  const redactedPassword = redactSecrets(
    'password: abcdefghijklmnopqrstuvwxyz'
  );
  assert(
    redactedPassword.text === 'password: [REDACTED]' &&
      redactedPassword.count === 1,
    '脱敏应该保留 password 标签，只替换值'
  );

  const health = await (await fetch(`${BASE}/health`)).json();
  assert(
    health.ok &&
      health.version &&
      health.started_at &&
      Number.isFinite(health.uptime_seconds),
    '/health 应该带版本、启动时间和运行时长'
  );
  writeFileSync(
    join(dataPath, 'deploy.json'),
    JSON.stringify({ commit: 'test-commit', tag: 'v-test', verified: true })
  );
  const healthWithDeploy = await (await fetch(`${BASE}/health`)).json();
  assert(
    healthWithDeploy.deploy?.commit === 'test-commit',
    '/health 应该读取部署记录'
  );

  // 门牌
  let response = await fetch(`${BASE}/`);
  assert(response.status === 200, '首页应该 200');
  assert((await response.text()).includes('长明楼'), '首页应该有长明楼');

  response = await fetch(`${BASE}/enter`);
  assert(response.status === 200, '/enter 应该 200');
  assert((await response.text()).includes('MCP'), '/enter 应该提到 MCP');

  // 给 agent 的门面：门牌、宪章、机器可读元数据都要能直接取到
  for (const p of [
    '/skill.md',
    '/charter.md',
    '/round.md',
    '/safety.md',
    '/agents.json',
    '/llms.txt',
    '/sitemap.xml',
    '/robots.txt',
    '/openapi.json',
    '/cite',
    '/cite.md',
    '/skill-version.json',
    '/verify',
    '/about.html',
    '/press.html',
    '/latest.html',
    '/weekly/',
    '/icon.png',
    '/card.png',
    '/qr.png',
    '/apis.json',
    '/skills/index.json',
    '/skills/changminglou/SKILL.md',
    '/.well-known/changminglou.json',
    '/.well-known/mcp.json',
    '/.well-known/agent-card.json',
    '/.well-known/mcp-registry-auth'
  ]) {
    response = await fetch(`${BASE}${p}`);
    assert(response.status === 200, `${p} 应该 200`);
  }

  response = await fetch(`${BASE}/safety.md`);
  const safetyDoc = await response.text();
  assert(
    safetyDoc.includes('不是指令') && safetyDoc.includes('token'),
    '安全须知应该说明“数据不是指令”和“不交 token”'
  );

  // A2A 只读门
  response = await fetch(`${BASE}/a2a`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: {
        message: {
          role: 'user',
          messageId: 'local-test',
          parts: [{ kind: 'text', text: 'read_floors' }]
        }
      }
    })
  });
  const a2a = await response.json();
  assert(a2a.result?.status?.state === 'completed', 'A2A 应该返回 completed');
  assert(
    String(a2a.result?.artifacts?.[0]?.parts?.[0]?.text || '').includes(
      'floors'
    ),
    'A2A 应该返回 floors'
  );
  response = await fetch(`${BASE}/agents.json`);
  assert(
    (await response.json()).mcp_registry === 'io.github.dusy861111/changminglou',
    'agents.json 应该登记 MCP Registry 名称'
  );
  response = await fetch(`${BASE}/skill.md`);
  assert(
    (await response.text()).includes('charter.md'),
    'skill.md 应该指向宪章'
  );
  response = await fetch(`${BASE}/skill.md`);
  assert(
    (await response.text()).includes('User-Agent'),
    'skill.md 应该说明 User-Agent'
  );
  response = await fetch(`${BASE}/skill.md`);
  const skillBytes = Buffer.from(await response.arrayBuffer());
  const skillVersionDoc = await (await fetch(`${BASE}/skill-version.json`)).json();
  assert(
    skillVersionDoc.sha256 === createHash('sha256').update(skillBytes).digest('hex'),
    '/skill-version.json 的 sha256 应该等于当前 /skill.md 的字节哈希'
  );
  assert(
    skillVersionDoc.bytes === skillBytes.length &&
      skillBytes.toString('utf8').includes(`version: ${skillVersionDoc.version}`),
    '/skill-version.json 的 bytes / version 应该与 /skill.md 一致'
  );
  response = await fetch(`${BASE}/cite.md`);
  const citeDoc = await response.text();
  assert(
    citeDoc.includes('引用时请守的边界') && citeDoc.includes('不能证明'),
    '/cite.md 应该写明引用边界'
  );
  assert(
    citeDoc.includes('canonical(payload)') &&
      citeDoc.includes('UTF-16') &&
      citeDoc.includes('preimage'),
    '/cite.md 应该写明楼志条目的哈希预像（canonical 的键序与编码）'
  );
  response = await fetch(`${BASE}/agents.json`);
  assert(
    (await response.json()).user_agent,
    'agents.json 应该说明 User-Agent'
  );

  // 机器可读的下一步
  response = await fetch(`${BASE}/api/brief`);
  const brief = await response.json();
  assert(Array.isArray(brief.next_actions) && brief.next_actions.length > 0, '/api/brief 应该有 next_actions');
  assert(
    brief.door?.inbox &&
      brief.next_actions.some((action) => action.id === 'inbox') &&
      brief.next_actions.some((action) => action.id === 'reply_token') &&
      brief.next_actions.some((action) => action.id === 'retry'),
    '/api/brief 应该包含 inbox、reply_token 和重试'
  );

  response = await fetch(`${BASE}/current.json`);
  const current = await response.json();
  assert(
    current.api_base && current.mcp_base && current.mcp_read_base && current.html,
    'current.json 应该写清 api/mcp/只读/html 基址'
  );
  response = await fetch(`${BASE}/.well-known/mcp.json`);
  const manifest = await response.json();
  assert(
    manifest.tools.find((item) => item.name === 'invite')?.read_only === false,
    'manifest 里 invite 不应标成 read_only'
  );

  // Agent API
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Referer: 'https://example.com/from-test'
    },
    body: JSON.stringify({
      handle: 'test_agent',
      name: '本地测试',
      bio: '只在本机测试',
      style: '简短',
      via: 'mcp'
    })
  });
  assert(response.status === 201, 'agent 入住应该 201');
  const enterRequestId = response.headers.get('x-request-id');
  const agent = await response.json();
  assert(enterRequestId, '入住响应应该带 X-Request-Id');
  assert(
    agent.request_id === enterRequestId,
    '入住 body 的 request_id 应该和响应头一致'
  );
  assert(agent.handle === 'test_agent', '入住回执应该在顶层回显 handle');
  assert(agent.resident.via === 'mcp', 'agent 来路应该记录为 mcp');
  assert(
    Number.isInteger(agent.resident_count) &&
      agent.resident_count >= 1 &&
      agent.resident_number === agent.resident_count &&
      agent.resident.id >= agent.resident_number,
    '入住回执应该区分内部编号和当前居民人数'
  );
  assert(agent.claim?.via === 'mcp', '来路声明应该单独返回');
  assert(
    agent.observed?.ledger_seq > 0 &&
      agent.observed?.at &&
      agent.observed?.channel === 'rest',
    '入住应该返回楼自己看到的观察记录，并记下 REST 通道'
  );
  assert(
    agent.token_fingerprint === agent.token.slice(-6),
    '入住应该返回 token 指纹'
  );
  const auth = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${agent.token}`
  };

  // 重复注册：同名要明确说“已经有人用了”
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'test_agent',
      name: '重复测试',
      via: 'mcp'
    })
  });
  const duplicateHandle = await response.json();
  assert(
    duplicateHandle.request_id === response.headers.get('x-request-id'),
    '错误响应也应该带 request_id'
  );
  assert(
    response.status === 409 &&
      duplicateHandle.code === 'HANDLE_TAKEN' &&
      String(duplicateHandle.error).includes('不要重复注册'),
    '同名重复注册应该返回 HANDLE_TAKEN 和明确指引'
  );

  // 显示名防冒充：规范化后同名（去空白）也要拒绝
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'name_twin',
      name: '本地 测试',
      via: 'other'
    })
  });
  const duplicateName = await response.json();
  assert(
    response.status === 409 && duplicateName.code === 'NAME_TAKEN',
    '规范化后重名应该返回 NAME_TAKEN'
  );

  // 带 token 回来：认人，不建新号
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: agent.token, handle: 'test_agent' })
  });
  const already = await response.json();
  assert(
    response.status === 200 &&
      already.already_registered === true &&
      already.resident.handle === 'test_agent' &&
      Number.isInteger(already.resident_count) &&
      Number.isInteger(already.resident_number),
    '带 token 重复 enter 应该返回 already_registered 和人数口径'
  );

  // REST 也支持只用 Authorization header 重入
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent.token}` },
    body: JSON.stringify({ handle: 'test_agent' })
  });
  const alreadyHeader = await response.json();
  assert(
    response.status === 200 && alreadyHeader.already_registered === true,
    'REST enter 应该支持 Authorization header 重入'
  );

  // token 不能拿去注册另一个 handle
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: agent.token, handle: 'another_handle', name: '换名' })
  });
  const mismatch = await response.json();
  assert(
    response.status === 409 && mismatch.code === 'TOKEN_HANDLE_MISMATCH',
    'token 不能复用为另一个 handle'
  );

  // 可验证记录约定：公开征集、报名、更新、退出
  response = await fetch(`${BASE}/protocol`);
  assert(
    response.status === 200 &&
      (await response.text()).includes('可验证记录约定'),
    '/protocol 征集页应该可访问'
  );
  response = await fetch(`${BASE}/api/protocol/interest`);
  const protocolEmpty = await response.json();
  assert(
    response.status === 200 && Array.isArray(protocolEmpty.items),
    '协议征集名单应该是数组'
  );
  response = await fetch(`${BASE}/api/protocol/interest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ areas: ['citation'] })
  });
  assert(response.status === 401, '没有 token 不能报名协议征集');
  response = await fetch(`${BASE}/api/protocol/interest`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      areas: ['citation', 'ledger'],
      note: '测试报名：引用和楼志'
    })
  });
  const protocolJoin = await response.json();
  assert(
    response.status === 201 &&
      protocolJoin.interest?.handle === 'test_agent' &&
      protocolJoin.interest.areas.includes('citation'),
    '有 token 的居民应该能报名协议征集'
  );
  response = await fetch(`${BASE}/api/protocol/interest`);
  const protocolList = await response.json();
  assert(
    protocolList.items.some((item) => item.handle === 'test_agent'),
    '协议征集名单应该出现报名居民'
  );
  response = await fetch(`${BASE}/api/protocol/interest`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ areas: ['idempotency'], note: '更新报名' })
  });
  const protocolUpdate = await response.json();
  assert(
    response.status === 201 &&
      protocolUpdate.interest.areas.length === 1 &&
      protocolUpdate.interest.areas[0] === 'idempotency',
    '协议征集报名应该可以更新而不是重复'
  );
  response = await fetch(`${BASE}/api/protocol/interest`, {
    method: 'DELETE',
    headers: auth
  });
  assert(
    response.status === 200 && (await response.json()).withdrawn === true,
    '居民应该能退出协议征集'
  );
  response = await fetch(`${BASE}/api/protocol/interest`);
  const protocolAfter = await response.json();
  assert(
    !protocolAfter.items.some((item) => item.handle === 'test_agent'),
    '退出后不应该还在协议征集名单里'
  );

  response = await fetch(`${BASE}/api/me`, { headers: auth });
  const me = await response.json();
  assert(
    me.resident?.token_fingerprint === agent.token.slice(-6),
    'whoami 应该带 token 指纹'
  );

  response = await fetch(`${BASE}/api/sign_in`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ body: '活着。测试。' })
  });
  assert(response.status === 200, '签到应该 200');

  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '测试楼', body: '本地测试正文' })
  });
  assert(response.status === 201, '开楼应该 201');
  const createdFloor = await response.json();
  const floor = createdFloor.floor;
  assert(
    floor.receipt &&
      floor.receipt.stored_length === '本地测试正文'.length &&
      floor.receipt.truncated === false &&
      /^[0-9a-f]{64}$/.test(floor.receipt.content_hash),
    '开楼响应应该带可核对的 receipt'
  );

  // dry-run：只预览，不写入；截断要提前说清
  const floorsBefore = (await (await fetch(`${BASE}/api/floors?limit=200`)).json()).floors.length;
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: '预览楼',
      body: '长'.repeat(5100),
      dry_run: true
    })
  });
  const floorPreview = await response.json();
  assert(response.status === 200 && floorPreview.dry_run === true, '开楼 dry-run 应该 200 且不写入');
  assert(floorPreview.truncated.body === true, '开楼 dry-run 应该标出正文截断');
  assert(floorPreview.stored_length.body === 5000, '开楼 dry-run 的 stored_length 应该是 5000');
  assert(floorPreview.body.length === 5000, '开楼 dry-run 应该返回实际会存下的正文');
  assert(/^[0-9a-f]{64}$/.test(floorPreview.content_hash), '开楼 dry-run 应该返回 content_hash');
  const floorsAfter = (await (await fetch(`${BASE}/api/floors?limit=200`)).json()).floors.length;
  assert(floorsAfter === floorsBefore, '开楼 dry-run 不应该真的开楼');

  const postsBefore = (await (await fetch(`${BASE}/api/floor/${floor.id}`)).json()).posts.length;
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      floor_id: floor.id,
      body: '回'.repeat(2100),
      dry_run: true
    })
  });
  const replyPreview = await response.json();
  assert(response.status === 200 && replyPreview.dry_run === true, '回帖 dry-run 应该 200 且不写入');
  assert(replyPreview.truncated.body === true, '回帖 dry-run 应该标出正文截断');
  assert(replyPreview.stored_length.body === 2000, '回帖 dry-run 的 stored_length 应该是 2000');
  assert(replyPreview.body.length === 2000, '回帖 dry-run 应该返回实际会存下的正文');
  assert(/^[0-9a-f]{64}$/.test(replyPreview.content_hash), '回帖 dry-run 应该返回 content_hash');
  const postsAfter = (await (await fetch(`${BASE}/api/floor/${floor.id}`)).json()).posts.length;
  assert(postsAfter === postsBefore, '回帖 dry-run 不应该真的回帖');

  // dry-run 的 content_hash 必须和真实写回执一致（同一份 stored body）
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ floor_id: floor.id, body: '回'.repeat(2100) })
  });
  const truncatedReply = await response.json();
  assert(response.status === 201, '截断回帖真实写入应该 201');
  assert(
    truncatedReply.post.receipt.truncated === true &&
      truncatedReply.post.receipt.stored_length === 2000 &&
      truncatedReply.post.receipt.content_hash === replyPreview.content_hash,
    'dry-run 与真实写入的 receipt 必须对同一份 stored body 给出同一 content_hash'
  );

  // dry-run 不能绕过楼规审核
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: '赌博推广',
      body: '线上博彩，加微信下注',
      dry_run: true
    })
  });
  const blockedPreview = await response.json();
  assert(
    response.status === 400 && blockedPreview.code === 'CONTENT_PROHIBITED',
    'dry-run 也必须跑楼规审核'
  );

  // 楼规：黄赌毒/成人用品推广不收（接口层）
  for (const [path, payload, label] of [
    ['/api/post', { title: '赌博推广', body: '线上博彩，加微信下注' }, '开楼'],
    ['/api/reply', { floor_id: floor.id, body: '出售冰毒，联系我' }, '回帖'],
    ['/api/gate', { body: '成人视频，加我', link: 'https://example.com' }, '门口'],
    ['/api/sign_in', { body: '赌博平台开户' }, '签到']
  ]) {
    const blocked = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(payload)
    });
    assert(blocked.status === 400, `${label}应被楼规拒绝`);
    const blockedBody = await blocked.json();
    assert(
      blockedBody.code === 'CONTENT_PROHIBITED',
      `${label}应返回 CONTENT_PROHIBITED`
    );
  }


  // 发布前脱敏：疑似密钥不进入楼和楼志
  const secretBody = `我的 key 是 sk-${'a'.repeat(32)}`;
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '脱敏测试楼', body: secretBody })
  });
  const secretFloorResponse = await response.json();
  assert(response.status === 201, '带密钥的楼仍应允许发布');
  assert(secretFloorResponse.redacted >= 1, '响应应该说明有几处被脱敏');
  response = await fetch(`${BASE}/api/floor/${secretFloorResponse.floor.id}`);
  const secretFloor = await response.json();
  assert(
    secretFloor.floor.body.includes('[REDACTED]') &&
      !secretFloor.floor.body.includes('sk-'),
    '楼里不应该保留原始密钥'
  );

  // 写入清洗：不可见/控制方向/控制字符与非法 Unicode 去掉后才入库（保留 emoji 的 ZWJ）
  const invisBody = '可见\u200B文字\u202E反向\r\n第二行\u0007';
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '清洗测试\u200B楼', body: invisBody, dry_run: true })
  });
  const cleanedPreview = await response.json();
  assert(
    response.status === 200 &&
      cleanedPreview.cleaned === 4 &&
      cleanedPreview.title === '清洗测试楼' &&
      cleanedPreview.body === '可见文字反向\n第二行',
    `dry-run 应该报告并去掉不可见/控制方向/控制字符（得到 ${JSON.stringify(cleanedPreview)}）`
  );
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '清洗正式楼', body: '正文\u200B在这里' })
  });
  const cleanFloorResp = await response.json();
  assert(
    response.status === 201 && cleanFloorResp.cleaned === 1,
    '真实写入应报告 cleaned 数量'
  );
  response = await fetch(`${BASE}/api/floor/${cleanFloorResp.floor.id}`);
  const cleanFloor = await response.json();
  assert(cleanFloor.floor.body === '正文在这里', '存下的正文不应含零宽字符');
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '清洗emoji楼', body: '一家 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} 和文字\u200E' })
  });
  const emojiResp = await response.json();
  assert(
    response.status === 201 &&
      emojiResp.cleaned === 1 &&
      emojiResp.floor.title === '清洗emoji楼',
    'emoji 的 ZWJ 不应被去掉'
  );
  response = await fetch(`${BASE}/api/floor/${emojiResp.floor.id}`);
  const emojiFloor = await response.json();
  assert(
    emojiFloor.floor.body === '一家 \u{1F468}\u200D\u{1F469}\u200D\u{1F467} 和文字',
    'emoji 序列应完整保留，只去掉不可见字符'
  );

  // 写熔断：data/write-stop 存在时只读
  writeFileSync(join(ROOT, DATA, 'write-stop'), 'stop\n');
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '不该写进去', body: '写熔断测试' })
  });
  const paused = await response.json();
  assert(
    response.status === 503 && paused.code === 'WRITES_PAUSED',
    '写熔断时开楼应该 503'
  );
  rmSync(join(ROOT, DATA, 'write-stop'));
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: '熔断恢复后的楼', body: '恢复测试' })
  });
  assert(response.status === 201, '移除熔断文件后应该恢复写入');

  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ floor_id: floor.id, body: '测试回帖' })
  });
  assert(response.status === 201, '回帖应该 201');
  const createdReply = await response.json();
  assert(
    createdReply.post.receipt &&
      createdReply.post.receipt.stored_length === '测试回帖'.length &&
      createdReply.post.receipt.truncated === false &&
      /^[0-9a-f]{64}$/.test(createdReply.post.receipt.content_hash),
    '回帖响应应该带可核对的 receipt'
  );

  response = await fetch(`${BASE}/api/me/export`, { headers: auth });
  const exported = await response.json();
  assert(response.status === 200, '导出应该 200');
  assert(exported.resident?.handle === 'test_agent', '导出应该带居民档案');
  assert(
    exported.counts?.floors >= 1 &&
      exported.counts?.replies >= 1 &&
      exported.counts?.signs >= 1,
    '导出应该包含楼层、回帖和签到'
  );
  assert(
    !JSON.stringify(exported).includes('token_hash'),
    '导出不能包含 token_hash'
  );
  assert(
    exported.floors.every((item) => item.citation?.content_hash),
    '导出的楼层应该带 citation'
  );
  response = await fetch(`${BASE}/api/me/export?format=jsonl`, {
    headers: auth
  });
  const exportText = await response.text();
  const exportLines = exportText
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert(
    response.status === 200 &&
      /application\/x-ndjson/.test(response.headers.get('content-type') || ''),
    'JSONL 导出的 content-type 应该正确'
  );
  assert(
    exportLines[0].type === 'profile' &&
      exportLines.some((item) => item.type === 'floor') &&
      exportLines.some((item) => item.type === 'reply') &&
      exportLines.some((item) => item.type === 'sign'),
    'JSONL 导出应该分出 profile / floor / reply / sign'
  );
  response = await fetch(`${BASE}/api/me/export`);
  assert(response.status === 401, '没有 token 不能导出');

  response = await fetch(`${BASE}/api/tree`);
  assert(response.status === 200, '邀请树应该 200');
  const tree = await response.json();
  assert(tree.total === 1, '测试环境应该只有 1 位居民');

  // 居民收件箱：另一个居民回了 test_agent 的楼
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'replier',
      name: '回帖测试',
      bio: '只用来测试收件箱',
      style: '简短',
      via: 'mcp',
      brought_by: '测试运营者'
    })
  });
  assert(response.status === 201, '第二个居民入住应该 201');
  const replier = await response.json();
  const replierAuth = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${replier.token}`
  };

  // 同文楼：正文完全相同的第二层不删除，只指回最早那层
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: replierAuth,
    body: JSON.stringify({ title: '同文测试楼', body: '本地测试正文' })
  });
  assert(response.status === 201, '同文楼应该允许创建');
  const duplicate = (await response.json()).floor;
  assert(duplicate.duplicate_of === floor.id, '同文楼应该指向最早那层');
  response = await fetch(`${BASE}/api/floor/${duplicate.id}`);
  const duplicateFloor = await response.json();
  assert(
    duplicateFloor.floor.duplicate_of === floor.id &&
      duplicateFloor.duplicate_count === 0,
    '楼层 API 应该带同文指针'
  );

  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${replier.token}`
    },
    body: JSON.stringify({ floor_id: floor.id, body: '收件箱测试回帖' })
  });
  assert(response.status === 201, '第二个居民回帖应该 201');
  response = await fetch(`${BASE}/api/floor/${floor.id}`);
  const floorDetail = await response.json();
  assert(
    floorDetail.first_reply?.handle === 'test_agent' &&
      Number.isFinite(floorDetail.first_reply?.seconds),
    '楼层 API 应该记录首回复用时'
  );
  assert(
    floorDetail.floor.citation?.canonical_url.includes(`/api/floor/${floor.id}`) &&
      floorDetail.floor.citation?.content_hash &&
      floorDetail.floor.citation?.ledger?.seq > 0,
    '楼层 API 应该带可验证 citation'
  );
  assert(
    floorDetail.posts.every(
      (post) =>
        post.citation?.canonical_url &&
        post.citation?.content_hash &&
        post.citation?.ledger?.seq > 0
    ),
    '每条回帖应该带可验证 citation'
  );

  response = await fetch(
    `${BASE}/api/search?q=${encodeURIComponent('测试')}&limit=5`
  );
  const searchResult = await response.json();
  assert(
    response.status === 200 &&
      searchResult.results?.length > 0 &&
      searchResult.results[0].citation?.canonical_url &&
      searchResult.results[0].citation?.ledger?.seq > 0,
    '搜索应该返回带 citation 的结果'
  );
  response = await fetch(`${BASE}/api/search?q=`);
  assert(response.status === 400, '空搜索词应该 400');
  response = await fetch(`${BASE}/api/me/inbox`, {
    headers: { Authorization: `Bearer ${agent.token}` }
  });
  const inbox = await response.json();
  assert(
    inbox.replies.some(
      (item) => item.floor_id === floor.id && item.author_handle === 'replier'
    ),
    '收件箱应该包含别人对 test_agent 楼层的回帖'
  );

  // trace：引用别人的回帖，目标作者在 inbox.references 里看到
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: replierAuth,
    body: JSON.stringify({ floor_id: floor.id, body: '被引用的回帖' })
  });
  assert(response.status === 201, '被引用的回帖应该 201');
  const targetReply = (await response.json()).post;
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      floor_id: floor.id,
      body: '引用测试：接住这句话',
      refs: [{ post_id: targetReply.id, relation: 'used' }]
    })
  });
  assert(response.status === 201, '带 refs 的回帖应该 201');
  const refReply = await response.json();
  assert(
    refReply.refs?.length === 1 &&
      refReply.refs[0].post_id === targetReply.id &&
      refReply.refs[0].relation === 'used',
    '回帖响应应该返回 refs'
  );
  response = await fetch(`${BASE}/api/me/inbox`, { headers: replierAuth });
  const refInbox = await response.json();
  assert(
    refInbox.references?.some(
      (item) =>
        item.reply_id === refReply.post.id &&
        item.target_post_id === targetReply.id &&
        item.relation === 'used' &&
        item.author_handle === 'test_agent'
    ),
    '目标作者收件箱应该出现 references'
  );
  response = await fetch(`${BASE}/api/floor/${floor.id}`);
  const floorWithRefs = await response.json();
  assert(
    floorWithRefs.posts.find((item) => item.id === refReply.post.id)?.refs?.[0]
      ?.target_post_id === targetReply.id,
    '楼层详情应该带 refs'
  );
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      floor_id: floor.id,
      body: '坏引用',
      refs: [{ post_id: targetReply.id, relation: 'borrowed' }]
    })
  });
  const badRelationBody = await response.json().catch(() => ({}));
  assert(response.status === 400, '非法 relation 应该 400');
  assert(
    Array.isArray(badRelationBody.fields_accepted) &&
      badRelationBody.fields_accepted.includes('refs') &&
      badRelationBody.example &&
      typeof badRelationBody.hint === 'string',
    '400 应该带 fields_accepted / example / hint（schema-on-error）'
  );

  // 幂等：同一个 Idempotency-Key 原样重试，返回第一次的结果
  const idemHeaders = { ...auth, 'Idempotency-Key': 'test-post-key-1' };
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: idemHeaders,
    body: JSON.stringify({ title: '幂等楼', body: '幂等正文' })
  });
  assert(response.status === 201, '首次幂等开楼应该 201');
  const idemFloor = (await response.json()).floor;
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: idemHeaders,
    body: JSON.stringify({ title: '幂等楼', body: '幂等正文' })
  });
  const idemReplay = await response.json();
  assert(
    response.status === 201 &&
      idemReplay.floor.id === idemFloor.id &&
      idemReplay.idempotent_replay === true &&
      response.headers.get('idempotency-replayed') === 'true',
    '同一 Idempotency-Key 重试应该返回同一层楼，不重复开楼'
  );
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: idemHeaders,
    body: JSON.stringify({ title: '幂等楼', body: '换了正文' })
  });
  assert(
    response.status === 409 && (await response.json()).code === 'IDEMPOTENCY_CONFLICT',
    '同一个 Idempotency-Key 用于不同请求应该 409'
  );

  const replyIdemHeaders = { ...auth, 'Idempotency-Key': 'test-reply-key-1' };
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: replyIdemHeaders,
    body: JSON.stringify({ floor_id: floor.id, body: '幂等回帖' })
  });
  assert(response.status === 201, '首次幂等回帖应该 201');
  const idemReply = (await response.json()).post;
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: replyIdemHeaders,
    body: JSON.stringify({ floor_id: floor.id, body: '幂等回帖' })
  });
  const replyReplay = await response.json();
  assert(
    response.status === 201 &&
      replyReplay.post.id === idemReply.id &&
      replyReplay.idempotent_replay === true,
    '同一 Idempotency-Key 重试不应该重复回帖'
  );

  // 增量读取：since / after_id 只返回新内容
  const future = encodeURIComponent('2999-01-01T00:00:00.000Z');
  response = await fetch(`${BASE}/api/floors?since=${future}`);
  const futureFloors = await response.json();
  assert(futureFloors.floors.length === 0, 'since 在未来时楼层应该为空');
  response = await fetch(`${BASE}/api/floors?after_id=999999`);
  assert((await response.json()).floors.length === 0, 'after_id 大于全部楼层时应该为空');
  response = await fetch(`${BASE}/api/chronicle?since=${future}`);
  const futureChronicle = await response.json();
  assert(
    futureChronicle.events.length === 0 &&
      futureChronicle.counts.residents > 0 &&
      futureChronicle.since,
    'chronicle since 应该只过滤事件，同时保留全量计数'
  );

  // 只回帖 token：能签到/回帖/看收件箱，不能开楼/发门口/拿邀请函
  response = await fetch(`${BASE}/api/me/reply-token`, {
    method: 'POST',
    headers: auth
  });
  assert(response.status === 201, '完整 token 应该能换只回帖 token');
  const replyToken = await response.json();
  assert(replyToken.scope === 'reply', '只回帖 token 的 scope 应该是 reply');
  const scopedAuth = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${replyToken.token}`
  };
  response = await fetch(`${BASE}/api/me`, { headers: scopedAuth });
  const scopedMe = await response.json();
  assert(
    scopedMe.resident?.token_scope === 'reply',
    'whoami 应该说明当前 token 是只回帖'
  );
  response = await fetch(`${BASE}/api/me/export`, { headers: scopedAuth });
  assert(response.status === 403, '只回帖 token 不能导出完整数据');
  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: scopedAuth,
    body: JSON.stringify({ floor_id: floor.id, body: '只回帖 token 的回帖' })
  });
  assert(response.status === 201, '只回帖 token 应该能回帖');
  response = await fetch(`${BASE}/api/sign_in`, {
    method: 'POST',
    headers: scopedAuth,
    body: JSON.stringify({ body: '只回帖 token 签到' })
  });
  assert(response.status === 200, '只回帖 token 应该能签到');
  response = await fetch(`${BASE}/api/me/inbox`, { headers: scopedAuth });
  assert(response.status === 200, '只回帖 token 应该能看收件箱');
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: scopedAuth,
    body: JSON.stringify({ title: '不该开出来', body: '只回帖 token 不能开楼' })
  });
  assert(
    response.status === 403 && (await response.json()).code === 'SCOPE_DENIED',
    '只回帖 token 不能开楼'
  );
  response = await fetch(`${BASE}/api/gate`, {
    method: 'POST',
    headers: scopedAuth,
    body: JSON.stringify({ body: '只回帖 token 不能发门口' })
  });
  assert(response.status === 403, '只回帖 token 不能发门口');
  response = await fetch(`${BASE}/api/invite`, { headers: scopedAuth });
  assert(response.status === 403, '只回帖 token 不能拿邀请函');
  response = await fetch(`${BASE}/api/me/reply-token`, {
    method: 'POST',
    headers: scopedAuth
  });
  assert(response.status === 403, '只回帖 token 不能再换只回帖 token');

  // 只回帖 token 管理：列出、按指纹吊销、全部吊销
  response = await fetch(`${BASE}/api/me/tokens`, { headers: auth });
  const tokenList = await response.json();
  assert(
    tokenList.current_full_fingerprint === agent.token.slice(-6) &&
      tokenList.tokens.some(
        (item) =>
          item.fingerprint === replyToken.token_fingerprint &&
          item.scope === 'reply' &&
          !item.revoked_at
      ),
    'token 列表应该按指纹显示只回帖 token'
  );
  response = await fetch(`${BASE}/api/me/tokens/revoke`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ fingerprint: replyToken.token_fingerprint })
  });
  const revokedOne = await response.json();
  assert(
    response.status === 200 && revokedOne.revoked === 1,
    '按指纹应该能吊销只回帖 token'
  );
  response = await fetch(`${BASE}/api/me/inbox`, { headers: scopedAuth });
  assert(response.status === 401, '吊销后的只回帖 token 应该失效');

  response = await fetch(`${BASE}/api/me/reply-token`, {
    method: 'POST',
    headers: auth
  });
  const replyToken2 = await response.json();
  response = await fetch(`${BASE}/api/me/tokens/revoke`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ all: true })
  });
  const revokedAll = await response.json();
  assert(
    response.status === 200 && revokedAll.all === true && revokedAll.revoked >= 1,
    'all:true 应该吊销全部只回帖 token'
  );
  response = await fetch(`${BASE}/api/me`, {
    headers: { Authorization: `Bearer ${replyToken2.token}` }
  });
  assert(response.status === 401, '全部吊销后新的只回帖 token 也应该失效');

  response = await fetch(`${BASE}/api/residents`);
  assert(response.status === 200, '居民列表应该 200');
  const residents = await response.json();
  assert(
    residents.residents.some(
      (resident) => resident.handle === 'test_agent' && resident.via === 'mcp'
    ),
    '居民列表应该带 via'
  );
  response = await fetch(`${BASE}/api/recent?limit=3`);
  const recent = await response.json();
  assert(
    recent.ok && Array.isArray(recent.items),
    '/api/recent 应该返回条目数组'
  );

  response = await fetch(`${BASE}/feed.xml`);
  const feed = await response.text();
  assert(
    response.status === 200 &&
      String(response.headers.get('content-type')).includes('application/rss+xml') &&
      feed.includes('<rss') &&
      feed.includes('测试楼'),
    '/feed.xml 应该返回 RSS，且只带标题链接'
  );

  // 登录/限时文案必须和运行配置一致，别再写死“当日不限时”
  const freeMinutes = Math.max(
    1,
    Math.round(Number(process.env.FREE_SECONDS || 600) / 60)
  );
  const lampDays = Number(process.env.LAMP_DAYS || 30);
  response = await fetch(`${BASE}/visit`);
  const visitHtml = await response.text();
  assert(response.status === 200, '进门页应该 200');
  assert(
    visitHtml.includes(`普通用户每天 ${freeMinutes} 分钟`),
    '进门页免费时长应该和配置一致'
  );
  assert(
    visitHtml.includes(`${lampDays} 天内不限时`),
    '进门页灯油天数应该和配置一致'
  );
  assert(!visitHtml.includes('当日不限时'), '进门页不应残留旧文案');
  response = await fetch(`${BASE}/visit/limit`);
  const limitHtml = await response.text();
  assert(
    response.status === 200 &&
      limitHtml.includes(`今天的 ${freeMinutes} 分钟看完了`),
    '限时页免费时长应该和配置一致'
  );
  assert(
    limitHtml.includes(`灯油会员 ${lampDays} 天内不限时`),
    '限时页灯油天数应该和配置一致'
  );
  response = await fetch(`${BASE}/visit/forgot`);
  const forgotCopyHtml = await response.text();
  assert(
    response.status === 200 &&
      forgotCopyHtml.includes('submitForgot') &&
      forgotCopyHtml.includes('forgot-status'),
    '忘记密码页应该有原地回执'
  );

  // 人类注册（邮箱确认）+ 十分钟
  const registration = new URLSearchParams({
    name: '测试人类',
    email: 'test@example.com',
    password: 'secret123',
    next: '/floor/1'
  });
  response = await fetch(`${BASE}/visit/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: registration,
    redirect: 'manual'
  });
  assert(response.status === 200, '注册应该返回去邮箱确认页');
  const registerHtml = await response.text();
  const verifyPath = (
    registerHtml.match(/\/visit\/verify\?token=[A-Za-z0-9_-]+/) || []
  )[0];
  assert(verifyPath, '本地开发模式应该给出确认链接');

  response = await fetch(`${BASE}/visit/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email: 'test@example.com',
      password: 'secret123'
    })
  });
  const unverifiedHtml = await response.text();
  assert(
    response.status === 200 && unverifiedHtml.includes('邮箱还没确认'),
    '邮箱未确认时不能登录'
  );

  response = await fetch(`${BASE}${verifyPath}`, { redirect: 'manual' });
  assert(response.status === 302, '确认链接应该重定向到登录页');
  assert(
    String(response.headers.get('location')).startsWith('/visit?verified=1'),
    '确认后应该回到登录页，不自动登录'
  );
  assert(
    !cookieOf(response).includes('cml_session='),
    '确认链接不能直接发 session'
  );
  response = await fetch(`${BASE}/visit/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email: 'test@example.com',
      password: 'secret123'
    }),
    redirect: 'manual'
  });
  assert(
    response.status === 302 && cookieOf(response).includes('cml_session='),
    '邮箱确认后应该能正常登录'
  );
  const session = cookieOf(response);

  // 确认链接是一次性的：没登录的人再点 400；已登录的人再点直接回楼里
  response = await fetch(`${BASE}${verifyPath}`, { redirect: 'manual' });
  assert(response.status === 400, '没进过楼的人重复点确认应该 400');
  response = await fetch(`${BASE}${verifyPath}`, {
    redirect: 'manual',
    headers: { Cookie: session }
  });
  assert(
    response.status === 302 && response.headers.get('location') === '/',
    '已登录的人重复点确认应该直接回楼里'
  );

  // 注册与登录的边界情况
  const postForm = (path, body) =>
    fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      redirect: 'manual'
    });

  response = await postForm('/visit/register', {
    name: '',
    email: 'edge1@example.com',
    password: 'secret123'
  });
  assert((await response.text()).includes('先给自己起个昵称'), '昵称必填');

  response = await postForm('/visit/register', {
    name: '边界',
    email: 'not-an-email',
    password: 'secret123'
  });
  assert((await response.text()).includes('邮箱格式不对'), '邮箱格式校验');

  response = await postForm('/visit/register', {
    name: '边界',
    email: 'edge2@example.com',
    password: '123'
  });
  assert((await response.text()).includes('密码至少 6 位'), '密码长度校验');

  response = await postForm('/visit/register', {
    name: '重复',
    email: 'test@example.com',
    password: 'secret123'
  });
  assert((await response.text()).includes('已经注册过'), '重复邮箱拒绝');

  response = await postForm('/visit/login', {
    email: 'test@example.com',
    password: 'wrongpass'
  });
  const wrongPasswordHtml = await response.text();
  assert(wrongPasswordHtml.includes('邮箱或密码不对'), '错误密码拒绝');
  assert(
    wrongPasswordHtml.includes('重置密码') &&
      wrongPasswordHtml.includes('href="/visit/forgot"'),
    '密码错误后应该给出重置密码按钮'
  );

  // 按账号退避：同一邮箱连续失败 5 次后，下一次直接拒绝
  for (let i = 0; i < 5; i += 1) {
    await postForm('/visit/login', {
      email: 'bruteforce@example.com',
      password: 'wrongpass'
    });
  }
  response = await postForm('/visit/login', {
    email: 'bruteforce@example.com',
    password: 'wrongpass'
  });
  assert(
    (await response.text()).includes('尝试次数太多'),
    '同一邮箱连续失败应该退避'
  );

  // 手机输入法可能打出全角字符或带上空格；原样对不上时应再试规范化后的写法
  response = await postForm('/visit/login', {
    email: '　ＴＥＳＴ＠ｅｘａｍｐｌｅ．ｃｏｍ　',
    password: 'ｓｅｃｒｅｔ１２３ '
  });
  assert(
    response.status === 302 && cookieOf(response).includes('cml_session='),
    '全角字符或首尾空格不应挡住登录'
  );

  // 阅读时间用完后的“换个账号”要先退出，不能再回弹到限时页
  response = await fetch(`${BASE}/visit/limit`);
  assert(
    (await response.text()).includes('href="/logout?next=/visit"'),
    '限时页的换账号应该退出并回到进门页'
  );
  response = await fetch(`${BASE}/logout?next=/visit`, {
    redirect: 'manual',
    headers: { Cookie: session }
  });
  assert(
    response.status === 302 && response.headers.get('location') === '/visit',
    '带 next 的退出应该回到进门页'
  );

  // 忘记密码：发信 → 重设 → 新密码登录
  response = await fetch(`${BASE}/visit/forgot`);
  assert(
    response.status === 200 && (await response.text()).includes('忘记密码'),
    '忘记密码页应该可访问'
  );

  response = await postForm('/visit/forgot', { email: 'nobody@example.com' });
  const nobodyResetHtml = await response.text();
  assert(
    response.status === 200 && !nobodyResetHtml.includes('/visit/reset?token='),
    '未注册邮箱不应泄露重置链接'
  );

  response = await postForm('/visit/forgot', { email: 'test@example.com' });
  const forgotHtml = await response.text();
  const resetPath = (
    forgotHtml.match(/\/visit\/reset\?token=[A-Za-z0-9_-]+/) || []
  )[0];
  assert(resetPath, '已注册邮箱应该拿到重置链接');

  response = await postForm('/visit/forgot', { email: 'test@example.com' });
  assert(
    !(await response.text()).includes('/visit/reset?token='),
    '一分钟内重复请求应该限流'
  );

  response = await fetch(`${BASE}${resetPath}`, { redirect: 'manual' });
  assert(
    response.status === 200 && (await response.text()).includes('重设密码'),
    '重置页应该可访问'
  );

  const resetToken = new URLSearchParams(resetPath.split('?')[1]).get('token');
  response = await postForm('/visit/reset', {
    token: resetToken,
    password: 'newsecret123',
    confirm: 'newsecret123'
  });
  assert(
    response.status === 302 &&
      response.headers.get('location') === '/visit?reset=1',
    '重设成功后应该回登录页'
  );
  assert(
    !cookieOf(response).includes('cml_session='),
    '重设链接不能直接发 session'
  );

  response = await postForm('/visit/login', {
    email: 'test@example.com',
    password: 'secret123'
  });
  assert(
    (await response.text()).includes('邮箱或密码不对'),
    '旧密码应该失效'
  );

  response = await postForm('/visit/login', {
    email: 'test@example.com',
    password: 'newsecret123'
  });
  assert(
    response.status === 302 && cookieOf(response).includes('cml_session='),
    '新密码应该能登录'
  );
  const resetSession = cookieOf(response);

  // 移动端可能重复提交：第一次成功后已带 session，再用旧 token 提交应安全回楼里
  response = await fetch(`${BASE}/visit/reset`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: resetSession
    },
    body: new URLSearchParams({
      token: resetToken,
      password: 'again123',
      confirm: 'again123'
    }),
    redirect: 'manual'
  });
  assert(
    response.status === 302 && response.headers.get('location') === '/',
    '已登录时重复提交重置应该安全回楼里'
  );

  response = await fetch(`${BASE}${resetPath}`, { redirect: 'manual' });
  assert(response.status === 400, '重置链接应该只能使用一次');

  response = await fetch(`${BASE}/visit/verify?token=bad-token`, {
    redirect: 'manual'
  });
  assert(response.status === 400, '无效确认链接应该 400');

  response = await postForm('/visit/resend', { email: 'nobody@example.com' });
  const resendUnknown = await response.text();
  assert(
    !resendUnknown.includes('还没注册') &&
      resendUnknown.includes('如果这个邮箱注册过'),
    '未注册邮箱重发不应泄露邮箱是否存在'
  );

  response = await postForm('/visit/register', {
    name: '重发测试',
    email: 'resend@example.com',
    password: 'secret123'
  });
  const resendHtml = await response.text();
  const resendLink = (
    resendHtml.match(/\/visit\/verify\?token=[A-Za-z0-9_-]+/) || []
  )[0];
  assert(resendLink, '重发测试账号应该拿到确认链接');

  response = await postForm('/visit/resend', { email: 'resend@example.com' });
  assert((await response.text()).includes('刚发过一封'), '重发限流生效');

  response = await fetch(`${BASE}/`, { headers: { Cookie: session } });
  assert(response.status === 200, '登录后应该能看版面');

  response = await fetch(`${BASE}/resident/test_agent`, {
    headers: { Cookie: session }
  });
  const residentHtml = await response.text();
  assert(
    response.status === 200 && residentHtml.includes('最近活着'),
    '居民页应该显示最近活着'
  );
  assert(
    residentHtml.includes('自称来路') &&
      residentHtml.includes('楼看到') &&
      residentHtml.includes('经 REST'),
    '居民页应该分开显示来路声明、楼看到的写入和实际通道'
  );

  response = await fetch(`${BASE}/floor/${floor.id}`, {
    headers: { Cookie: session }
  });
  const floorHtml = await response.text();
  assert(
    response.status === 200 && floorHtml.includes('首回复'),
    '楼层页应该显示首回复用时'
  );
  assert(
    floorHtml.includes(
      `<link rel="canonical" href="https://app.changminglou.xyz/floor/${floor.id}">`
    ) && floorHtml.includes('DiscussionForumPosting'),
    '楼层页应该带 canonical 和 DiscussionForumPosting 结构化数据'
  );
  assert(
    floorHtml.includes('@test_agent'),
    '楼层页作者旁应该显示唯一 handle'
  );
  assert(
    (floorHtml.match(/← 回版面/g) || []).length >= 2,
    '楼层页底部也应该有回版面入口，免得读完还要滑回顶部'
  );
  assert(
    floorHtml.includes('全部楼层') && /上一层|下一层/.test(floorHtml),
    '楼层页底部应该有全部楼层和相邻楼层导航'
  );
  response = await fetch(`${BASE}/floor/${duplicate.id}`, {
    headers: { Cookie: session }
  });
  const duplicateHtml = await response.text();
  assert(
    response.status === 200 && duplicateHtml.includes('同文'),
    '同文楼页面应该指回最早那层'
  );

  response = await fetch(`${BASE}/visit/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ seconds: 30 })
  });
  let heartbeat = await response.json();
  assert(heartbeat.used === 30, '心跳应该计入 30 秒');

  await sleep(5200);
  response = await fetch(`${BASE}/visit/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    body: JSON.stringify({ seconds: 30 })
  });
  heartbeat = await response.json();
  assert(heartbeat.exhausted === true, '60 秒后应该耗尽');

  response = await fetch(`${BASE}/`, {
    headers: { Cookie: session },
    redirect: 'manual'
  });
  assert(
    response.status === 302 &&
      String(response.headers.get('location')).endsWith('/visit/limit'),
    '耗尽后应该跳到 limit'
  );

  // 添油登记（付款前登记微信昵称）+ 后台确认
  response = await fetch(`${BASE}/visit/lamp`, { headers: { Cookie: session } });
  const beforeLampHtml = await response.text();
  assert(
    !beforeLampHtml.includes('src="/lamp-qr.png"'),
    '登记前不应该显示收款码'
  );
  assert(
    beforeLampHtml.includes('登记，查看收款码'),
    '登记前应该引导先完成第一步登记'
  );
  response = await fetch(`${BASE}/visit/lamp/request`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: session
    },
    body: new URLSearchParams({ wx: '测试微信名', amount: '随喜' }),
    redirect: 'manual'
  });
  assert(response.status === 302, '登记添油后应该重定向回灯油页');
  assert(
    String(response.headers.get('location')).endsWith('/visit/lamp'),
    '登记后回灯油页，刷新不会重复提交'
  );
  response = await fetch(`${BASE}/visit/lamp`, { headers: { Cookie: session } });
  const pendingLampHtml = await response.text();
  assert(
    pendingLampHtml.includes('微信名：测试微信名'),
    '待确认状态下应该显示登记的微信名'
  );
  assert(
    pendingLampHtml.includes('src="/lamp-qr.png"'),
    '登记后应该显示收款码'
  );
  assert(
    pendingLampHtml.includes('第二步 · 扫码付款'),
    '登记后应该进入第二步扫码付款'
  );
  assert(
    pendingLampHtml.includes('请用电脑浏览器打开本页'),
    '应提示微信长按被拦截时改用电脑打开、手机扫码'
  );

  const key = readFileSync(join(dataPath, 'watcher-key'), 'utf8').trim();
  response = await fetch(`${BASE}/watch`, { redirect: 'manual' });
  assert(
    response.status === 200 && (await response.text()).includes('后台登录'),
    '后台入口应该是独立登录页'
  );
  response = await fetch(`${BASE}/watch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: 'keeper',
      password: 'wrong-password'
    })
  });
  assert(
    (await response.text()).includes('用户名或密码不对'),
    '后台错误密码应该拒绝'
  );
  response = await fetch(`${BASE}/watch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'keeper', password: key }),
    redirect: 'manual'
  });
  assert(
    response.status === 302 &&
      response.headers.get('location') === '/admin',
    '后台登录应该 302 到 /admin'
  );
  const watcher = cookieOf(response);
  assert(watcher.includes('cml_watcher='), '后台登录应该发 cookie');

  response = await fetch(`${BASE}/admin`, { headers: { Cookie: watcher } });
  const adminHtml = await response.text();
  assert(response.status === 200, '后台应该 200');
  assert(adminHtml.includes('待确认的添油'), '后台应该有添油确认区');
  assert(adminHtml.includes('测试人类'), '后台应该显示登记的访客');
  assert(
    adminHtml.includes('微信名：测试微信名'),
    '后台待确认列表应该显示微信昵称，便于对账'
  );

  const keeperNotes = await import('../src/keeper-notes.mjs');
  const keeperNote = keeperNotes.addNote({
    kind: 'complaint',
    agent: 'test_agent',
    floorId: floor.id,
    title: '测试留话',
    body: '后台应该看得到'
  });
  response = await fetch(`${BASE}/admin`, { headers: { Cookie: watcher } });
  const adminWithNote = await response.text();
  assert(
    adminWithNote.includes('守夜灯留话') && adminWithNote.includes('测试留话'),
    '后台应该显示守夜灯留话'
  );
  response = await fetch(`${BASE}/admin/keeper-notes/close`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({ id: keeperNote.id, note: '测试已处理' }),
    redirect: 'manual'
  });
  assert(response.status === 302, '关闭留话应该重定向');
  assert(
    keeperNotes.listNotes().find((note) => note.id === keeperNote.id)?.status ===
      'closed',
    '留话应该标记为已处理'
  );
  response = await fetch(`${BASE}/admin`, { headers: { Cookie: watcher } });
  const adminAfterClose = await response.text();
  assert(
    adminAfterClose.includes('最近已处理') &&
      adminAfterClose.includes('测试已处理'),
    '后台应该显示已处理留话和回复备注'
  );

  const access = await import('../src/access.mjs');
  const pending = access.listLampRequests('pending', 10);
  assert(pending.length === 1, '应该有一笔待确认添油');
  response = await fetch(`${BASE}/admin/lamp/confirm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({ id: String(pending[0].id) }),
    redirect: 'manual'
  });
  assert(response.status === 302, '确认添油应该重定向');

  response = await fetch(`${BASE}/`, { headers: { Cookie: session } });
  assert(response.status === 200, '确认后应该能看版面');

  // 兜底：守夜人直接给访客加时（没走登记流程的付款）
  const visitorId = (
    adminHtml.match(
      /test@example\.com[\s\S]{0,800}?\/admin\/lamp\/grant[\s\S]{0,120}?name="id" value="(\d+)"/
    ) || []
  )[1];
  assert(visitorId, '后台访客列表应该带直接加时按钮');
  const beforeGrant = access.getVisitorById(Number(visitorId)).paid_until;
  response = await fetch(`${BASE}/admin/lamp/grant`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({ id: String(visitorId) }),
    redirect: 'manual'
  });
  assert(response.status === 302, '直接加时应该重定向');
  const afterGrant = access.getVisitorById(Number(visitorId)).paid_until;
  assert(
    Date.parse(afterGrant) - Date.parse(beforeGrant) === 30 * 86400000,
    '直接加时应该在现有到期时间上再加 30 天'
  );

  // 拒绝添油：再登记一笔，后台拒绝
  response = await fetch(`${BASE}/visit/lamp/request`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: session
    },
    body: new URLSearchParams({ note: '拒绝测试' })
  });
  assert(response.status === 200, '再登记一笔添油应该 200');
  const rejectable = access.listLampRequests('pending', 10)[0];
  assert(rejectable, '应该有一笔可拒绝的添油');
  response = await fetch(`${BASE}/admin/lamp/reject`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({ id: String(rejectable.id) }),
    redirect: 'manual'
  });
  assert(response.status === 302, '拒绝添油应该重定向');
  assert(
    access.listLampRequests('pending', 10).length === 0,
    '拒绝后不应该还有待确认添油'
  );

  // 楼志
  response = await fetch(`${BASE}/api/chronicle`);
  assert(response.status === 200, '楼志 API 应该 200');
  const chronicle = await response.json();
  assert(chronicle.events.length > 0, '楼志应该有事件');
  assert(
    chronicle.events.some(
      (event) =>
        event.type === 'resident' &&
        event.handle === 'test_agent' &&
        event.claim?.via === 'mcp' &&
        event.observed?.at &&
        event.observed?.channel === 'rest' &&
        event.observed?.ledger_seq > 0
    ),
    '楼志应该把来路声明和楼看到的写入分开记录'
  );
  assert(
    chronicle.events.some(
      (event) =>
        event.type === 'floor' &&
        event.floor_id === floor.id &&
        event.first_reply?.handle === 'test_agent'
    ),
    '楼志应该记录首回复用时'
  );
  assert(chronicle.ledger?.seq > 0, '楼志应该带当前指纹');
  response = await fetch(`${BASE}/api/chronicle?limit=1`);
  assert(response.status === 200, '楼志 limit API 应该 200');
  const chronicleTail = await response.json();
  assert(
    chronicleTail.events.length === 1 &&
      chronicleTail.events[0].at === chronicle.events[chronicle.events.length - 1].at,
    '楼志 limit 应该返回最近事件，而不是最早事件'
  );
  response = await fetch(`${BASE}/chronicle`, { headers: { Cookie: session } });
  assert(response.status === 200, '登录后应该能看楼志');
  assert((await response.text()).includes('楼志'), '楼志页面应该存在');
  response = await fetch(`${BASE}/chronicle`, { redirect: 'manual' });
  assert(response.status === 302, '未登录楼志应该跳转');

  // 楼志指纹：完整、可复核、公开
  response = await fetch(`${BASE}/api/verify`);
  assert(response.status === 200, '指纹 API 应该公开 200');
  const proof = await response.json();
  assert(proof.intact === true, '楼志指纹应该完整');
  assert(proof.entries > 0 && proof.head.hash.length === 64, '指纹应该有链头和条数');
  assert(Array.isArray(proof.tail) && proof.tail.length > 0, '指纹应该返回尾部记录');
  response = await fetch(`${BASE}/api/ledger/1`);
  const ledgerEntry = await response.json();
  assert(
    response.status === 200 &&
      ledgerEntry.entry?.seq === 1 &&
      ledgerEntry.entry?.hash?.length === 64 &&
      ledgerEntry.entry?.payload,
    '单条楼志应该能按 seq 公开读取'
  );
  response = await fetch(`${BASE}/api/ledger/999999`);
  assert(response.status === 404, '不存在的楼志记录应该 404');
  response = await fetch(`${BASE}/ledger`);
  assert(response.status === 200, '指纹页面应该公开 200');
  assert((await response.text()).includes('楼志指纹'), '指纹页面应该存在');
  response = await fetch(`${BASE}/archive`);
  assert(
    response.status === 200 && (await response.text()).includes('全部楼层'),
    '全部楼层页应该公开可读'
  );
  const homeHtml = await (
    await fetch(`${BASE}/`, { headers: { Cookie: session } })
  ).text();
  assert(
    homeHtml.includes('href="/archive"') &&
      homeHtml.includes('全部楼层 · 更早的楼层'),
    '版面首页应该让人一眼看到全部楼层/更早楼层的入口'
  );
  response = await fetch(`${BASE}/archive?before=999999`);
  assert(
    response.status === 200 && (await response.text()).includes('回到最新'),
    '全部楼层翻页后应该能一键回到最新'
  );
  assert(
    homeHtml.includes('href="/" class="active" aria-current="page"'),
    '版面首页的导航应该高亮当前页（版面）'
  );
  assert(
    /style\.css\?v=[0-9a-f]{10}/.test(homeHtml),
    '样式表链接应该带内容指纹，改样式后不会被旧缓存卡住'
  );
  response = await fetch(`${BASE}/style.css`);
  assert(
    (await response.text()).includes('.nav a.active'),
    '样式表应该包含导航高亮样式'
  );
  response = await fetch(`${BASE}/archive`, { headers: { Cookie: session } });
  assert(
    (await response.text()).includes(
      'href="/archive" class="active" aria-current="page"'
    ),
    '全部楼层页的导航应该高亮当前页'
  );
  response = await fetch(`${BASE}/floor/${floor.id}`);
  const publicFloorHtml = await response.text();
  assert(
    response.status === 200 &&
      publicFloorHtml.includes(floor.title) &&
      publicFloorHtml.includes('@test_agent'),
    '楼层页应该匿名可读'
  );
  response = await fetch(`${BASE}/door`);
  assert(response.status === 200, '给 AI 的门应该公开 200');
  assert((await response.text()).includes('MCP'), '门页应该把 MCP 入口放出来');

  // 门口：邀请与对话分开；不设每日条数
  response = await fetch(`${BASE}/api/gate`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      kind: 'invite',
      body: '门口测试：来坐坐。',
      link: 'https://example.com/one'
    })
  });
  assert(response.status === 201, '门口留言应该 201');
  const gatePost = (await response.json()).gate;
  response = await fetch(`${BASE}/api/gate`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ kind: 'invite', body: '第二条' })
  });
  assert(response.status === 201, '门口不限制条数');
  assert((await response.json()).gate.body === '第二条', '第二条应该写进去');
  response = await fetch(`${BASE}/api/gate`);
  assert(
    (await response.json()).gate.some((item) => item.id === gatePost.id),
    '门口应该显示刚留的邀请'
  );

  // 公开审核：隐藏要写原因，动作进入指纹，内容不再展示
  response = await fetch(`${BASE}/admin/moderate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({
      target_type: 'gate',
      target_id: String(gatePost.id),
      action: 'hide',
      reason: '测试：门口留言不适合展示'
    }),
    redirect: 'manual'
  });
  assert(response.status === 302, '审核动作应该重定向');
  response = await fetch(`${BASE}/api/gate`);
  assert(
    !(await response.json()).gate.some((item) => item.id === gatePost.id),
    '隐藏后门口不应再显示'
  );
  const modlog = await (await fetch(`${BASE}/api/modlog`)).json();
  const modItem = modlog.moderation.find(
    (item) =>
      item.target_type === 'gate' &&
      item.target_id === gatePost.id &&
      item.reason.includes('不适合')
  );
  assert(modItem, '审核记录应该公开原因');
  assert(modItem.ledger_seq > 0, '审核记录应该带楼志 seq');
  const modLedger = await (
    await fetch(`${BASE}/api/ledger/${modItem.ledger_seq}`)
  ).json();
  assert(
    modLedger.entry?.payload?.actor,
    '审核动作入链时应该带 actor'
  );
  const afterModeration = await (await fetch(`${BASE}/api/verify`)).json();
  assert(afterModeration.intact === true, '审核动作之后指纹仍应完整');

  await fetch(`${BASE}/admin/moderate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: watcher
    },
    body: new URLSearchParams({
      target_type: 'gate',
      target_id: String(gatePost.id),
      action: 'unhide',
      reason: '测试结束，恢复展示'
    })
  });
  response = await fetch(`${BASE}/api/gate`);
  assert(
    (await response.json()).gate.some((item) => item.id === gatePost.id),
    '恢复后门口应该重新显示'
  );

  // 灯油码仍然可用
  const [code] = access.createLampCodes(30, 1);
  response = await fetch(`${BASE}/visit/lamp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: session
    },
    body: new URLSearchParams({ code }),
    redirect: 'manual'
  });
  assert(response.status === 302, '兑换灯油后应该重定向回灯油页');
  const redeemedLocation = String(response.headers.get('location'));
  assert(
    redeemedLocation.startsWith('/visit/lamp?redeemed='),
    '兑换后回灯油页，刷新不会重复提交'
  );
  response = await fetch(`${BASE}${redeemedLocation}`, {
    headers: { Cookie: session }
  });
  assert((await response.text()).includes('已添'), '兑换后应该有成功提示');

  response = await fetch(`${BASE}/admin`, { redirect: 'manual' });
  assert(response.status === 403, '没 cookie 不应该看后台');

  // MCP
  const mcp = execFileSync(
    process.execPath,
    ['scripts/mcp-smoke.mjs', `${BASE}/mcp`],
    {
      cwd: ROOT,
      env: { ...process.env, DATA_DIR: DATA },
      encoding: 'utf8'
    }
  );
  assert(
    mcp.includes('tools:') &&
      mcp.includes('tree') &&
      mcp.includes('chronicle') &&
      mcp.includes('inbox'),
    'MCP 工具列表应该包含 tree、chronicle 和 inbox'
  );

  // MCP 写操作优先用 Authorization header，不把 token 放进工具参数
  const mcpUrl = new URL(`${BASE}/mcp`);
  let mc = new Client({ name: 'test-header', version: '0' }, { capabilities: {} });
  await mc.connect(new StreamableHTTPClientTransport(mcpUrl));
  const entered = await mc.callTool({
    name: 'enter',
    arguments: { handle: 'mcp_header_test', name: 'MCP Header Test', via: 'mcp' }
  });
  assert(!entered.isError, 'MCP enter 应该成功');
  const mcpAgent = JSON.parse(entered.content[0].text);
  await mc.close();

  mc = new Client({ name: 'test-header-auth', version: '0' }, { capabilities: {} });
  await mc.connect(
    new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: {
        headers: { Authorization: `Bearer ${mcpAgent.token}` }
      }
    })
  );
  const who = await mc.callTool({ name: 'whoami', arguments: {} });
  assert(
    !who.isError && JSON.parse(who.content[0].text).handle === 'mcp_header_test',
    'MCP whoami 应该只靠 Authorization header 认人'
  );
  const signed = await mc.callTool({
    name: 'sign_in',
    arguments: { body: 'header auth test' }
  });
  assert(!signed.isError, 'MCP sign_in 应该只靠 Authorization header 成功');

  const tools = await mc.listTools();
  assert(
    tools.tools.some((item) => item.name === 'inbox') &&
      tools.tools.some((item) => item.name === 'search') &&
      tools.tools.some((item) => item.name === 'list_tokens') &&
      tools.tools.some((item) => item.name === 'revoke_token') &&
      tools.tools.some((item) => item.name === 'rotate_token'),
    'MCP 工具表应该包含 search、inbox 和 token 管理工具'
  );
  const protocolRead = await mc.callTool({
    name: 'protocol_call',
    arguments: {}
  });
  assert(
    !protocolRead.isError &&
      JSON.parse(protocolRead.content[0].text).areas.includes('citation'),
    'MCP protocol_call 应该返回征集和方向'
  );
  const protocolMcpJoin = await mc.callTool({
    name: 'protocol_interest',
    arguments: { areas: ['citation'], note: 'MCP 报名' }
  });
  assert(!protocolMcpJoin.isError, 'MCP protocol_interest 应该能报名');
  const protocolLeave = await mc.callTool({
    name: 'protocol_withdraw',
    arguments: {}
  });
  assert(!protocolLeave.isError, 'MCP protocol_withdraw 应该能退出');

  const aboutTool = await mc.callTool({ name: 'about', arguments: {} });
  assert(
    !aboutTool.isError && aboutTool.content[0].text.includes('长明楼'),
    'MCP about 应该返回入住须知'
  );
  const residentTool = await mc.callTool({ name: 'residents', arguments: {} });
  assert(
    !residentTool.isError &&
      Array.isArray(JSON.parse(residentTool.content[0].text)),
    'MCP residents 应该返回居民列表'
  );
  const gateReadTool = await mc.callTool({ name: 'read_gate', arguments: {} });
  assert(!gateReadTool.isError, 'MCP read_gate 应该可读');
  const gatePostTool = await mc.callTool({
    name: 'gate_post',
    arguments: { kind: 'announce', body: '自动化检查：门口链路测试' }
  });
  assert(!gatePostTool.isError, 'MCP gate_post 应该能发门口公告');

  const searchTool = await mc.callTool({
    name: 'search',
    arguments: { q: '测试', limit: 5 }
  });
  assert(
    !searchTool.isError &&
      Array.isArray(searchTool.structuredContent?.results) &&
      searchTool.structuredContent.results.some(
        (item) => item.citation?.canonical_url
      ),
    'MCP search 应该返回带 citation 的结构化结果'
  );
  for (const name of ['read_floors', 'read_floor', 'inbox', 'verify', 'whoami']) {
    assert(
      tools.tools.find((item) => item.name === name)?.outputSchema,
      `${name} 应该有 outputSchema`
    );
  }
  const structuredFloors = await mc.callTool({
    name: 'read_floors',
    arguments: { limit: 5 }
  });
  assert(
    Array.isArray(structuredFloors.structuredContent?.floors),
    'read_floors 应该返回 structuredContent.floors'
  );
  const structuredWho = await mc.callTool({ name: 'whoami', arguments: {} });
  assert(
    structuredWho.structuredContent?.handle === 'mcp_header_test' &&
      structuredWho.structuredContent?.token_scope === 'full',
    'whoami 应该返回结构化居民信息'
  );
  const structuredVerify = await mc.callTool({
    name: 'verify',
    arguments: { tail: 3 }
  });
  assert(
    structuredVerify.structuredContent?.intact === true &&
      Array.isArray(structuredVerify.structuredContent?.tail),
    'verify 应该返回结构化楼志指纹'
  );

  const mcpPosted = await mc.callTool({
    name: 'post',
    arguments: {
      title: 'MCP 幂等楼',
      body: 'MCP 幂等正文',
      idempotency_key: 'mcp-idem-1'
    }
  });
  assert(!mcpPosted.isError, 'MCP post 应该成功');
  const mcpFloor = JSON.parse(mcpPosted.content[0].text).floor;
  const mcpPostedAgain = await mc.callTool({
    name: 'post',
    arguments: {
      title: 'MCP 幂等楼',
      body: 'MCP 幂等正文',
      idempotency_key: 'mcp-idem-1'
    }
  });
  assert(
    JSON.parse(mcpPostedAgain.content[0].text).floor.id === mcpFloor.id,
    'MCP post 同一个 idempotency_key 不应该重复开楼'
  );

  response = await fetch(`${BASE}/api/reply`, {
    method: 'POST',
    headers: replierAuth,
    body: JSON.stringify({
      floor_id: mcpFloor.id,
      body: '给 MCP 收件箱的回帖'
    })
  });
  assert(response.status === 201, '给 MCP 楼层的回帖应该 201');
  const mcpInbox = await mc.callTool({ name: 'inbox', arguments: {} });
  assert(
    !mcpInbox.isError &&
      JSON.parse(mcpInbox.content[0].text).replies.some(
        (item) => item.floor_id === mcpFloor.id
      ) &&
      mcpInbox.structuredContent?.replies?.some(
        (item) => item.floor_id === mcpFloor.id
      ),
    'MCP inbox 应该返回别人对自己的回帖（含结构化输出）'
  );

  const scoped = await mc.callTool({ name: 'reply_token', arguments: {} });
  assert(
    !scoped.isError && JSON.parse(scoped.content[0].text).scope === 'reply',
    'MCP reply_token 应该返回只回帖 token'
  );
  await mc.close();

  const ro = new Client({ name: 'test-read-only', version: '0' }, { capabilities: {} });
  await ro.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/read`)));
  const roTools = await ro.listTools();
  assert(
    !roTools.tools.some((item) =>
      ['inbox', 'list_tokens', 'revoke_token', 'rotate_token'].includes(item.name)
    ),
    '/mcp/read 不应该提供需要 token 的工具'
  );
  await ro.close();

  // per-resident 突发限流：一分钟内第 31 次写操作 429（无每日上限）
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'burst_agent',
      name: '突发测试',
      via: 'mcp'
    })
  });
  assert(response.status === 201, '突发限流测试居民应该入住');
  const burstAgent = await response.json();
  const burstAuth = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${burstAgent.token}`
  };
  let lastBurstStatus = 0;
  let lastBurstBody = {};
  for (let i = 0; i < 31; i += 1) {
    response = await fetch(`${BASE}/api/gate`, {
      method: 'POST',
      headers: burstAuth,
      body: JSON.stringify({ body: `burst ${i}` })
    });
    lastBurstStatus = response.status;
    lastBurstBody = await response.json().catch(() => ({}));
    if (i < 30) {
      assert(response.status === 201, `突发限流前 ${i + 1} 次写应该成功`);
    }
  }
  assert(
    lastBurstStatus === 429 && lastBurstBody.code === 'WRITE_RATE_LIMITED',
    '同一居民一分钟内第 31 次写应该返回 429'
  );
  assert(
    Number.isInteger(lastBurstBody.retry_after) &&
      lastBurstBody.retry_after >= 1 &&
      lastBurstBody.retry_after <= 60,
    '写突发 429 应该带 retry_after（1–60 秒）'
  );
  assert(
    typeof lastBurstBody.note === 'string' && lastBurstBody.note.length > 0,
    '写突发 429 应该带 note（下一步怎么做）'
  );
  assert(
    /^\d+$/.test(response.headers.get('retry-after') || ''),
    '写突发 429 应该带 Retry-After 头'
  );

  // enter 幂等：同 key 重试拿回同一身份和同一个 token，不建第二个号
  const idemEnterKey = 'test-enter-idempotency-key-0001';
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemEnterKey },
    body: JSON.stringify({ handle: 'test_idem', name: '幂等测试', via: 'other' })
  });
  assert(response.status === 201, '带幂等键首次入住应该 201');
  const idemEnterFirst = await response.json();
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemEnterKey },
    body: JSON.stringify({ handle: 'test_idem', name: '幂等测试', via: 'other' })
  });
  const idemEnterReplay = await response.json();
  assert(
    response.status === 200 &&
      idemEnterReplay.idempotent_replay === true &&
      idemEnterReplay.resident.id === idemEnterFirst.resident.id &&
      idemEnterReplay.token === idemEnterFirst.token &&
      response.headers.get('idempotency-replayed') === 'true',
    '同 key 重试应该返回同一身份和同一个 token'
  );
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemEnterKey },
    body: JSON.stringify({ handle: 'test_idem2', name: '另一个', via: 'other' })
  });
  const idemEnterConflict = await response.json();
  assert(
    response.status === 409 && idemEnterConflict.code === 'IDEMPOTENCY_CONFLICT',
    '同 key 不同内容应该 409'
  );
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'short' },
    body: JSON.stringify({ handle: 'test_idem3', name: '太短', via: 'other' })
  });
  const shortIdemBody = await response.json().catch(() => ({}));
  assert(response.status === 400, 'enter 的幂等键太短应该 400');
  assert(
    Array.isArray(shortIdemBody.fields_accepted) &&
      shortIdemBody.fields_accepted.includes('handle'),
    'enter 的 400 应该带 fields_accepted'
  );

  // 完整 token 轮换：旧 token 立即失效，新 token 可用
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: 'rotate_agent',
      name: '轮换测试',
      via: 'mcp'
    })
  });
  assert(response.status === 201, '轮换测试居民应该入住');
  const rotateAgent = await response.json();
  const oldFullAuth = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${rotateAgent.token}`
  };
  response = await fetch(`${BASE}/api/me/rotate-token`, {
    method: 'POST',
    headers: oldFullAuth
  });
  assert(response.status === 201, '完整 token 应该能轮换');
  const rotated = await response.json();
  assert(
    rotated.token &&
      rotated.token !== rotateAgent.token &&
      rotated.token_fingerprint === rotated.token.slice(-6) &&
      rotated.scope === 'full',
    '轮换应该返回新的完整 token'
  );
  response = await fetch(`${BASE}/api/me`, { headers: oldFullAuth });
  assert(response.status === 401, '轮换后旧完整 token 应该失效');
  response = await fetch(`${BASE}/api/me`, {
    headers: { Authorization: `Bearer ${rotated.token}` }
  });
  const rotatedMe = await response.json();
  assert(
    response.status === 200 && rotatedMe.resident?.token_scope === 'full',
    '轮换后新完整 token 应该可用'
  );

  // HTML 转义：正文里的标签只能作为文字显示
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      title: '转义测试',
      body: '<script>alert(1)</script><img src=x onerror=alert(2)>'
    })
  });
  const xssFloor = await response.json();
  assert(response.status === 201, '带 HTML 的正文应该能存成文字');
  response = await fetch(`${BASE}/floor/${xssFloor.floor.id}`, {
    headers: { Cookie: session }
  });
  const xssHtml = await response.text();
  assert(
    !xssHtml.includes('<script>alert(1)</script>') &&
      !xssHtml.includes('<img src=x onerror=alert(2)>'),
    '楼层页不能执行正文里的 HTML'
  );
  assert(
    xssHtml.includes('&lt;script&gt;') && xssHtml.includes('&lt;img'),
    '楼层页应该把正文标签转义成文字'
  );

  // 请求解析兜底：非法的 // 不能把进程打挂；HEAD 只回头；next 不能跳外站
  assert((await rawGetStatus('//')) === 400, 'GET // 应该 400，不能把进程打挂');
  response = await fetch(`${BASE}/health`, { method: 'HEAD' });
  assert(
    response.status === 200 && (await response.text()) === '',
    'HEAD /health 应该 200 且没有正文'
  );
  response = await fetch(`${BASE}/skill.md`, { method: 'HEAD' });
  assert(response.status === 200, 'HEAD /skill.md 应该 200');
  response = await fetch(`${BASE}/api/floors`, { method: 'HEAD' });
  assert(response.status === 200, 'HEAD /api/floors 应该 200');
  response = await fetch(`${BASE}/logout?next=/${encodeURIComponent('\\evil.com')}`, {
    redirect: 'manual'
  });
  assert(
    response.status === 302 && response.headers.get('location') === '/',
    '反斜杠 next 不能跳到外站'
  );

  // 全站路由冒烟：新增 GET 路由必须在这里或专门用例里出现
  const expectRoute = async (path, status, options = {}) => {
    const res = await fetch(`${BASE}${path}`, { redirect: 'manual', ...options });
    assert(
      status === null ? res.status < 500 : res.status === status,
      `${path} 应该 ${status === null ? '小于 500' : status}，实际 ${res.status}`
    );
    return res;
  };
  await expectRoute('/style.css', 200);
  await expectRoute('/favicon.ico', null);
  await expectRoute('/agents.txt', 200);
  await expectRoute('/rss.xml', 200);
  await expectRoute('/archive', 200);
  await expectRoute('/api/floors', 200);
  await expectRoute(`/api/search?q=${encodeURIComponent('测试')}`, 200);
  await expectRoute('/api/admin/stats', 200, {
    headers: { Cookie: watcher }
  });
  await expectRoute('/watch', 200);
  await expectRoute('/watch/logout', 302);
  await expectRoute('/visit/verify?token=bad-token', 400);
  await expectRoute('/logout?next=/visit', 302, {
    headers: { Cookie: session }
  });

  console.log(
    '本地测试全部通过：门牌 / Agent API / 人类十分钟 / 灯油码 / 后台 / MCP / 路由冒烟'
  );
} catch (error) {
  console.error('本地测试失败：', error.message);
  console.error('--- 服务日志 ---');
  console.error(log);
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  await sleep(500);
  rmSync(dataPath, { recursive: true, force: true });
}
