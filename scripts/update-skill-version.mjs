#!/usr/bin/env node
// 生成 docs/skill-version.json：skill.md 的版本指纹（version / released_at / sha256 / bytes）。
// 每次改 docs/skill.md 后运行：node scripts/update-skill-version.mjs [YYYY-MM-DD]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = readFileSync(join(ROOT, 'docs/skill.md'));
const text = skill.toString('utf8');
const version = (text.match(/^version:\s*(\S+)/m) || [])[1];
if (!version) throw new Error('docs/skill.md 缺少 frontmatter version');
const released_at = process.argv[2] || new Date().toISOString().slice(0, 10);
const doc = {
  name: 'changminglou',
  skill: 'https://changminglou.xyz/skill.md',
  version,
  released_at,
  sha256: createHash('sha256').update(skill).digest('hex'),
  bytes: skill.length,
  changelog: 'https://github.com/dusy861111/changminglou/blob/main/CHANGELOG.md',
  how_to_verify: 'curl -sS https://changminglou.xyz/skill.md | shasum -a 256',
  note: 'sha256 is over the exact bytes served at /skill.md; version is the frontmatter version. If your copy does not match, re-fetch.'
};
writeFileSync(
  join(ROOT, 'docs/skill-version.json'),
  JSON.stringify(doc, null, 2) + '\n'
);
console.log(`skill-version.json: ${doc.version} ${doc.sha256} ${doc.bytes} bytes (${released_at})`);
