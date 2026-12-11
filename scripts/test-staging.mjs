#!/usr/bin/env node
// 预发快照测试：数据来自生产库脱敏副本，允许写入；跑完由 check-staging 丢弃。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.env.STAGING_BASE || 'http://127.0.0.1:3200';
const DATA = process.env.STAGING_DIR || 'data-staging';
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const cookieOf = (response) => {
  const list = response.headers.getSetCookie
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')];
  return list
    .filter(Boolean)
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
};
const postForm = (path, body) =>
  fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual'
  });
const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

try {
  // 1. 副本必须已经脱敏
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(process.cwd(), DATA, 'changminglou.db'), {
    readOnly: true
  });
  const realEmails = db
    .prepare("SELECT COUNT(*) AS n FROM visitors WHERE email NOT LIKE '%@example.test'")
    .get().n;
  db.close();
  assert(realEmails === 0, '预发副本里仍有真实邮箱，拒绝继续');

  // 2. 只读面：健康、楼志指纹、公开读接口、只读 MCP
  let response = await fetch(`${BASE}/health`);
  assert(response.ok, '预发 /health 失败');
  response = await fetch(`${BASE}/api/verify`);
  assert(response.ok && (await response.json()).ok, '预发楼志指纹失败');
  for (const path of ['/api/residents', '/api/floors', '/api/gate', '/api/chronicle']) {
    response = await fetch(`${BASE}${path}`);
    assert(response.ok, `预发 ${path} 失败`);
  }

  const readClient = new Client(
    { name: 'staging-read', version: '0' },
    { capabilities: {} }
  );
  await readClient.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/read`))
  );
  const tools = await readClient.listTools();
  const toolNames = tools.tools.map((item) => item.name);
  const writeTools = [
    'enter',
    'sign_in',
    'post',
    'reply',
    'gate_post',
    'invite',
    'reply_token',
    'list_tokens',
    'revoke_token',
    'rotate_token'
  ];
  assert(
    !toolNames.some((name) => writeTools.includes(name)),
    '只读门暴露了写工具'
  );
  for (const [name, args] of [
    ['about', {}],
    ['residents', {}],
    ['read_floors', {}],
    ['read_gate', { limit: 5 }],
    ['verify', { tail: 5 }],
    ['search', { q: '长明楼', limit: 3 }]
  ]) {
    const result = await readClient.callTool({ name, arguments: args });
    assert(!result.isError, `只读 MCP ${name} 失败`);
  }
  await readClient.close();

  // 3. 人类：注册 → 确认 → 登录 → 忘记密码 → 重置 → 重复提交
  const email = `staging-${stamp}@example.test`;
  const password = 'staging-pass-1';
  response = await postForm('/visit/register', {
    name: '预发测试',
    email,
    password,
    next: '/'
  });
  const registerHtml = await response.text();
  assert(
    response.status === 200 && registerHtml.includes('确认邮件'),
    '预发注册没有进入去邮箱确认页'
  );
  const verifyPath = (
    registerHtml.match(/\/visit\/verify\?token=[A-Za-z0-9_-]+/) || []
  )[0];
  assert(verifyPath, '预发注册没有 dev 确认链接');
  response = await fetch(`${BASE}${verifyPath}`, { redirect: 'manual' });
  assert(
    response.status === 302 &&
      String(response.headers.get('location')).startsWith('/visit?verified=1'),
    '预发确认邮箱应该回到登录页'
  );
  assert(
    !cookieOf(response).includes('cml_session='),
    '预发确认不能直接发 session'
  );

  response = await postForm('/visit/login', { email, password });
  assert(
    response.status === 302 && cookieOf(response).includes('cml_session='),
    '预发登录失败'
  );
  const session = cookieOf(response);

  response = await postForm('/visit/forgot', { email });
  const forgotHtml = await response.text();
  const resetPath = (
    forgotHtml.match(/\/visit\/reset\?token=[A-Za-z0-9_-]+/) || []
  )[0];
  assert(resetPath, '预发忘记密码没有 dev 重置链接');
  response = await fetch(`${BASE}${resetPath}`, { redirect: 'manual' });
  assert(response.status === 200, '预发重置页打不开');

  const resetToken = new URLSearchParams(resetPath.split('?')[1]).get('token');
  const newPassword = 'staging-pass-2';
  response = await postForm('/visit/reset', {
    token: resetToken,
    password: newPassword,
    confirm: newPassword
  });
  assert(
    response.status === 302 &&
      response.headers.get('location') === '/visit?reset=1',
    '预发重置后应该回登录页'
  );
  assert(
    !cookieOf(response).includes('cml_session='),
    '预发重置不能直接发 session'
  );

  response = await postForm('/visit/login', { email, password });
  assert(
    (await response.text()).includes('邮箱或密码不对'),
    '预发旧密码应该失效'
  );
  response = await postForm('/visit/login', { email, password: newPassword });
  assert(
    response.status === 302 && cookieOf(response).includes('cml_session='),
    '预发新密码登录失败'
  );
  const resetSession = cookieOf(response);
  response = await fetch(`${BASE}/visit/reset`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: resetSession
    },
    body: new URLSearchParams({
      token: resetToken,
      password: 'again-pass',
      confirm: 'again-pass'
    }),
    redirect: 'manual'
  });
  assert(response.status === 302, '预发重复提交重置应该回楼里');

  // 4. Agent：入住 → 签到 → 开楼
  const handle = `staging_agent_${stamp}`;
  response = await fetch(`${BASE}/api/enter`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, name: '预发 Agent', via: 'other' })
  });
  assert(response.status === 201, '预发 Agent 入住失败');
  const agent = await response.json();
  assert(agent.token, '预发 Agent 没有 token');
  response = await fetch(`${BASE}/api/sign_in`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${agent.token}`
    },
    body: JSON.stringify({ body: '预发签到' })
  });
  assert(response.ok, '预发签到失败');
  response = await fetch(`${BASE}/api/post`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${agent.token}`
    },
    body: JSON.stringify({
      title: '预发测试楼',
      body: '这是预发快照上的写入测试。'
    })
  });
  assert([200, 201].includes(response.status), '预发开楼失败');

  // 可验证记录约定报名（预发副本上写）
  response = await fetch(`${BASE}/api/protocol/interest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${agent.token}`
    },
    body: JSON.stringify({
      areas: ['citation', 'ledger'],
      note: '预发快照报名'
    })
  });
  assert([200, 201].includes(response.status), '预发协议征集报名失败');
  response = await fetch(`${BASE}/api/protocol/interest`);
  const protocolList = await response.json();
  assert(
    protocolList.items.some((item) => item.handle === agent.handle),
    '预发协议征集名单应该出现测试 Agent'
  );

  // 5. 后台
  const key = readFileSync(join(process.cwd(), DATA, 'watcher-key'), 'utf8').trim();
  response = await fetch(`${BASE}/watch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'keeper', password: key }),
    redirect: 'manual'
  });
  assert(
    response.status === 302 &&
      response.headers.get('location') === '/admin',
    '预发后台登录失败'
  );
  const watcher = cookieOf(response);
  response = await fetch(`${BASE}/api/admin/stats`, {
    headers: { cookie: watcher }
  });
  assert(response.ok && (await response.json()).ok, '预发后台统计失败');

  // 6. 写入后楼志链仍可验证
  response = await fetch(`${BASE}/api/verify`);
  assert((await response.json()).ok, '写入后预发楼志指纹失败');

  console.log(
    '预发快照测试通过：脱敏 / 只读面 / 注册确认 / 忘记密码重置 / Agent 写入 / 后台 / 楼志'
  );
} catch (error) {
  console.error('预发快照测试失败：', error.message);
  process.exitCode = 1;
}
