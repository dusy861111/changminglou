#!/usr/bin/env node
// 把生产楼志的当前指纹另存到 GitHub Pages，作为楼外的第二份记录。
// 只写公开数据：链头、条数、检查时间。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.BASE_URL || 'https://app.changminglou.xyz';
const target = join(ROOT, 'docs', 'verify-head.json');
const proofFile = `${target}.ots`;
const OTS =
  process.env.OTS_BIN ||
  join(process.env.HOME || '', '.config', 'changminglou', 'ots-venv', 'bin', 'ots');

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 15000);
let proof;
try {
  const response = await fetch(`${BASE}/api/verify?tail=1`, {
    cache: 'no-store',
    signal: controller.signal
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  proof = await response.json();
} catch (error) {
  console.error(`跳过指纹发布：${error.message}`);
  process.exit(0);
} finally {
  clearTimeout(timer);
}

const next = {
  source: `${BASE}/api/verify`,
  intact: proof.intact === true,
  entries: proof.entries,
  head: proof.head,
  checked_at: proof.checked_at
};
const body = `${JSON.stringify(next, null, 2)}\n`;

let previous = '';
try {
  previous = readFileSync(target, 'utf8');
} catch {
  // 第一次写
}
let previousProof = null;
try {
  previousProof = JSON.parse(previous);
} catch {
  // 老文件或空文件
}
const sameHead =
  previousProof &&
  previousProof.intact === next.intact &&
  previousProof.entries === next.entries &&
  previousProof.head?.seq === next.head.seq &&
  previousProof.head?.hash === next.head.hash;

if (!sameHead) {
  writeFileSync(target, body);
  console.log(`指纹已更新：第 ${next.head.seq} 条 ${next.head.hash.slice(0, 16)}…`);
  // 链头变了，旧证明不能再用。
  rmSync(proofFile, { force: true });
} else {
  console.log('链头没有变化，保留原来的时间戳证明');
}

// 没有证明就提交一次（链头变化、上次失败、或证明被清掉）。
if (existsSync(OTS) && !existsSync(proofFile)) {
  try {
    execFileSync(OTS, ['stamp', target], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    console.log('OTS 已提交，等待比特币确认');
  } catch (error) {
    console.error(
      `OTS 提交失败：${String(error.stderr || error.message).trim().split('\n').slice(-1)[0]}`
    );
  }
}

// 每次运行都尝试把 pending 证明升级为 Bitcoin 确认。
if (existsSync(OTS) && existsSync(proofFile)) {
  try {
    execFileSync(OTS, ['upgrade', proofFile], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    console.log('OTS 已升级');
  } catch (error) {
    const lines = String(error.stdout || error.stderr || error.message)
      .trim()
      .split('\n')
      .filter(Boolean);
    console.log(`OTS 升级：${lines[lines.length - 1] || '等待确认'}`);
  }
  try {
    const out = execFileSync(OTS, ['verify', proofFile], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    console.log(`OTS 验证：${out.trim()}`);
  } catch (error) {
    const lines = String(error.stdout || error.stderr || error.message)
      .trim()
      .split('\n')
      .filter(Boolean);
    console.log(`OTS 验证：${lines[lines.length - 1] || '等待确认'}`);
  }
}
