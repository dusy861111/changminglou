#!/usr/bin/env node
// 发布前统一检查：语法 → 功能测试 → 路由/工具覆盖 → 版本/文案一致性。
// 用法：npm run check
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  readFileSync,
  readdirSync,
  statSync
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

function fail(message) {
  console.error(`\n检查失败：${message}\n`);
  process.exit(1);
}

function walk(dir) {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((name) => {
    const path = join(abs, name);
    return statSync(path).isDirectory()
      ? walk(relative(ROOT, path))
      : [path];
  });
}

// 1. 语法
console.log('[1/4] 语法检查');
const files = [...walk('src'), ...walk('scripts')].filter((file) =>
  file.endsWith('.mjs')
);
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    fail(
      `语法错误：${relative(ROOT, file)}\n${String(error.stderr || error.message)}`
    );
  }
}
console.log(`  ${files.length} 个 .mjs 通过`);

// 2. 功能测试（隔离 data-test/，不发真邮件）
console.log('[2/4] 功能测试');
try {
  execFileSync(process.execPath, ['scripts/test-local.mjs'], {
    cwd: ROOT,
    stdio: 'inherit'
  });
} catch {
  fail('功能测试未通过，先修测试或代码，不能发布');
}

// 3. 路由 / MCP 工具覆盖守卫
// 新加精确路由（path === '...'）或 MCP 工具（registerTool('...')）时，
// 必须至少出现在 test-local.mjs 里；确实不该测的，才写进 allowlist 并说明原因。
console.log('[3/4] 路由 / MCP 工具覆盖');
const serverSource = read('src/server.mjs');
const mcpSource = read('src/mcp.mjs');
const testSource = read('scripts/test-local.mjs');
const allowlist = JSON.parse(read('scripts/test-coverage-allowlist.json'));
const allowedRoutes = allowlist.routes || {};
const allowedTools = allowlist.tools || {};

const routes = [
  ...new Set(
    [...serverSource.matchAll(/path === '([^']+)'/g)].map((match) => match[1])
  )
].sort();
const tools = [
  ...new Set(
    [...mcpSource.matchAll(/registerTool\(\s*'([^']+)'/g)].map(
      (match) => match[1]
    )
  )
].sort();

const staleAllowlist = [
  ...Object.keys(allowedRoutes).filter((route) => !routes.includes(route)),
  ...Object.keys(allowedTools).filter((tool) => !tools.includes(tool))
];
if (staleAllowlist.length) {
  fail(`allowlist 里有已不存在的条目：${staleAllowlist.join(', ')}`);
}

const missingRoutes = routes.filter(
  (route) => !testSource.includes(route) && !allowedRoutes[route]
);
const missingTools = tools.filter((tool) => {
  const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    !new RegExp(`['"]${escaped}['"]`).test(testSource) && !allowedTools[tool]
  );
});
if (missingRoutes.length || missingTools.length) {
  fail(
    [
      missingRoutes.length
        ? `以下路由没有测试引用：${missingRoutes.join(', ')}`
        : '',
      missingTools.length
        ? `以下 MCP 工具没有测试引用：${missingTools.join(', ')}`
        : '',
      '请先在 scripts/test-local.mjs 补用例；确实不测的，写进 scripts/test-coverage-allowlist.json 并注明原因。'
    ]
      .filter(Boolean)
      .join('\n')
  );
}
const documentedTools = [
  ...new Set(
    ['docs/skill.md', 'docs/skills/changminglou/SKILL.md'].flatMap((file) => {
      const line = (read(file).match(/^MCP tools:.*$/m) || [''])[0];
      return [...line.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]);
    })
  )
];
const missingDocs = tools.filter((tool) => !documentedTools.includes(tool));
const extraDocs = documentedTools.filter((tool) => !tools.includes(tool));
if (missingDocs.length || extraDocs.length) {
  fail(
    [
      missingDocs.length
        ? `skill.md 缺少工具：${missingDocs.join(', ')}`
        : '',
      extraDocs.length
        ? `skill.md 多出不存在的工具：${extraDocs.join(', ')}`
        : ''
    ]
      .filter(Boolean)
      .join('\n')
  );
}
console.log(
  `  ${routes.length} 个路由 / ${tools.length} 个工具都有测试引用；skill.md 工具清单一致`
);

// 4. 版本与文案一致性
console.log('[4/4] 版本 / 文案一致性');
const pkg = JSON.parse(read('package.json'));
const serverJson = JSON.parse(read('server.json'));
if (pkg.version !== serverJson.version) {
  fail(
    `package.json (${pkg.version}) 与 server.json (${serverJson.version}) 版本不一致`
  );
}
// skill.md 的版本指纹必须和字节一致
const skillText = read('docs/skill.md');
const skillVersion = (skillText.match(/^version:\s*(\S+)/m) || [])[1];
const skillBytes = readFileSync(join(ROOT, 'docs/skill.md'));
const skillFingerprint = JSON.parse(read('docs/skill-version.json'));
const skillSha = createHash('sha256').update(skillBytes).digest('hex');
if (
  skillFingerprint.version !== skillVersion ||
  skillFingerprint.sha256 !== skillSha ||
  skillFingerprint.bytes !== skillBytes.length
) {
  fail('docs/skill-version.json 与 docs/skill.md 不一致：先运行 node scripts/update-skill-version.mjs');
}
if (read('docs/skills/changminglou/SKILL.md') !== skillText) {
  fail('docs/skills/changminglou/SKILL.md 与 docs/skill.md 不一致');
}
const agentsDoc = JSON.parse(read('docs/agents.json'));
if (agentsDoc.skill_version !== skillVersion) {
  fail(`docs/agents.json 的 skill_version (${agentsDoc.skill_version}) 与 skill.md (${skillVersion}) 不一致`);
}
const copyFiles = ['src/server.mjs', 'docs/index.html', 'docs/press.html', 'README.md'];
for (const file of copyFiles) {
  if (read(file).includes('当日不限时')) {
    fail(`${file} 还残留旧文案「当日不限时」`);
  }
}
const requiredTestPhrases = [
  '/visit/forgot',
  '/visit/reset',
  'resident_number',
  'submitForgot',
  'forgot-status'
];
for (const phrase of requiredTestPhrases) {
  if (!testSource.includes(phrase)) {
    fail(`认证/编号回归测试缺少：${phrase}`);
  }
}
const smokeSource = read('scripts/smoke-public.mjs');
const forbiddenSmokeWrites = [
  '/visit/register',
  '/visit/login',
  '/visit/forgot',
  '/visit/reset',
  '/api/enter',
  '/api/post',
  '/api/reply',
  '/api/sign_in',
  '/admin/lamp',
  '/admin/moderate',
  "name: 'enter'",
  "name: 'sign_in'",
  "name: 'post'",
  "name: 'reply'",
  "name: 'gate_post'",
  "name: 'protocol_interest'",
  "name: 'protocol_withdraw'",
  "name: 'invite'",
  "name: 'reply_token'",
  "name: 'rotate_token'",
  "name: 'revoke_token'"
];
const smokeWrites = forbiddenSmokeWrites.filter((needle) =>
  smokeSource.includes(needle)
);
if (smokeWrites.length) {
  fail(`生产冒烟必须只读，发现写路径/工具：${smokeWrites.join(', ')}`);
}
console.log('  版本、旧文案、认证回归、生产只读守卫通过');

console.log('\n统一检查全部通过 ✅');
