#!/usr/bin/env node
// 预发层：从生产库取只读快照 → 脱敏 → 本机 3200 起同版本服务 → 跑写入测试 → 删除副本。
// 生产库只被 VACUUM INTO 读取，不会被写。
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployHost } from './deploy-target.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = 'data-staging';
const PORT = 3200;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = join(homedir(), '.ssh', 'cm_ed25519');
const KNOWN_HOSTS = join(homedir(), '.ssh', 'known_hosts');
const HOST = deployHost();
const sshOpts = [
  '-i',
  KEY,
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=15',
  '-o',
  `UserKnownHostsFile=${KNOWN_HOSTS}`
];
const dataPath = join(ROOT, DATA);
const dbPath = join(dataPath, 'changminglou.db');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) {
  console.error(`预发检查失败：${message}`);
  process.exit(1);
}

function sanitize(file) {
  return import('node:sqlite').then(({ DatabaseSync }) => {
    const db = new DatabaseSync(file);
    db.exec(`
      UPDATE visitors SET
        email = 'visitor+' || id || '@example.test',
        name = '访客 ' || id,
        password_hash = 'sanitized',
        salt = 'sanitized',
        paid_until = NULL,
        last_seen_at = NULL,
        email_verified = 1,
        verify_token = NULL,
        verify_expires = NULL,
        verify_sent_at = NULL,
        verify_next = NULL,
        reset_token = NULL,
        reset_expires = NULL,
        reset_sent_at = NULL,
        wx_name = NULL;
      UPDATE lamp_requests SET note = '', amount = '';
      UPDATE residents SET
        arrival_referer = NULL,
        arrival_ua = NULL,
        arrival_host = NULL;
      VACUUM;
    `);
    db.close();
  });
}

async function snapshotFromProduction() {
  const stamp = Date.now().toString(36);
  const remote = `/tmp/cml-staging-${stamp}.db`;
  const js =
    'const {DatabaseSync}=require("node:sqlite");' +
    'const db=new DatabaseSync("/opt/changminglou/data/changminglou.db",{readOnly:true});' +
    `db.exec("VACUUM INTO '${remote}'");db.close();`;
  const command = `echo '${Buffer.from(js).toString('base64')}' | base64 -d | node - && stat -c %s ${remote}`;
  try {
    const result = execFileSync('ssh', [...sshOpts, HOST, command], {
      encoding: 'utf8',
      timeout: 120000
    });
    const size = Number(result.trim().split('\n').pop());
    if (!(size > 0)) throw new Error('生产快照为空');
    execFileSync(
      'scp',
      [
        '-i',
        KEY,
        '-o',
        'BatchMode=yes',
        '-o',
        `UserKnownHostsFile=${KNOWN_HOSTS}`,
        `${HOST}:${remote}`,
        dbPath
      ],
      { timeout: 120000 }
    );
    console.log(`  生产只读快照：${size} bytes`);
  } finally {
    try {
      execFileSync('ssh', [...sshOpts, HOST, `rm -f ${remote}`], {
        timeout: 30000
      });
    } catch {
      // 临时文件清理失败不阻断；路径在服务器 /tmp
    }
  }
}

async function waitForHealth() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // 还没起来
    }
    await sleep(150);
  }
  throw new Error('预发服务没有起来');
}

let server;
let log = '';
try {
  rmSync(dataPath, { recursive: true, force: true });
  mkdirSync(dataPath, { recursive: true, mode: 0o700 });

  const localSnapshot = process.env.STAGING_DB;
  if (localSnapshot) {
    if (!existsSync(localSnapshot)) fail(`STAGING_DB 不存在：${localSnapshot}`);
    copyFileSync(localSnapshot, dbPath);
    console.log(`  使用本地快照：${localSnapshot}`);
  } else {
    await snapshotFromProduction();
  }

  console.log('  脱敏访客邮箱/昵称/token/灯油登记…');
  await sanitize(dbPath);

  const existing = await fetch(`${BASE}/health`).catch(() => null);
  if (existing?.ok) fail(`本机 ${PORT} 已在运行，先停掉再跑预发检查`);

  server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: DATA,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      FREE_SECONDS: '60',
      LAMP_DAYS: '30',
      NOTIFY: '0',
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', (chunk) => {
    log += chunk.toString();
  });
  server.stderr.on('data', (chunk) => {
    log += chunk.toString();
  });
  await waitForHealth();
  console.log('  预发服务已起：http://127.0.0.1:3200');

  execFileSync(process.execPath, ['scripts/test-staging.mjs'], {
    cwd: ROOT,
    env: { ...process.env, STAGING_BASE: BASE, STAGING_DIR: DATA },
    stdio: 'inherit',
    timeout: 180000
  });
} catch (error) {
  console.error(error.message);
  if (log) {
    console.error('--- 预发服务日志 ---');
    console.error(log.slice(-4000));
  }
  process.exitCode = 1;
} finally {
  if (server) {
    server.kill('SIGTERM');
    await sleep(500);
  }
  if (process.env.KEEP_STAGING === '1') {
    console.log(`  保留预发副本：${dataPath}（已脱敏）`);
  } else {
    rmSync(dataPath, { recursive: true, force: true });
    console.log('  预发副本已删除');
  }
}
