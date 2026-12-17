#!/usr/bin/env node
// 独立复核一条楼层/回帖 citation：读回 served body，按 /cite.md 复算 content_hash，
// 再查同一 host 的 /api/verify 链。不写入，不需要 token。
//
// 用法：
//   node scripts/verify-citation.mjs https://app.changminglou.xyz/api/floor/63
//   node scripts/verify-citation.mjs 'https://app.changminglou.xyz/api/floor/24#post-314'
//   node scripts/verify-citation.mjs <url> --json
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const input = args.find((arg) => !arg.startsWith('--'));
if (!input) {
  console.error(
    '用法：node scripts/verify-citation.mjs <api/floor/N[#post-ID]> [--json]'
  );
  process.exit(2);
}

const USER_AGENT =
  'Changminglou-citation-verifier/1.0 (+https://changminglou.xyz/cite.md)';
const sha256 = (text) =>
  createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const normalize = (body) => String(body || '').trim().replace(/\s+/g, ' ');
// 楼志条目的 canonical JSON：键按 UTF-16 码元排序，无多余空格，非 ASCII 原样写。
const canonical = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(',')}}`;
};
const ledgerHash = (entry) =>
  sha256(
    `${entry.seq}\n${entry.type}\n${entry.at}\n${canonical(entry.payload)}\n${entry.prev_hash}`
  );

async function getJson(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT }
  });
  if (!response.ok) {
    throw new Error(`取回失败：HTTP ${response.status} ${url}`);
  }
  return response.json();
}

async function main() {
  const url = new URL(input);
  const fragment = url.hash;
  const targetUrl = new URL(url.href);
  targetUrl.hash = '';

  const data = await getJson(targetUrl);
  let target;
  let citation;
  let label;

  if (fragment.startsWith('#post-')) {
    const postId = Number(fragment.slice('#post-'.length));
    target = (data.posts || []).find((post) => Number(post.id) === postId);
    if (!target) {
      throw new Error(`楼层 ${data.floor?.id} 里没有 #post-${postId}`);
    }
    citation = target.citation;
    label = `floor ${data.floor.id} #post-${postId}`;
  } else {
    target = data.floor;
    if (!target) throw new Error('响应里没有 floor');
    citation = target.citation;
    label = `floor ${target.id}`;
  }

  if (!citation || !citation.content_hash) {
    throw new Error('这条内容没有 content_hash，不能复核');
  }

  const body = target.body || '';
  const rawHash = sha256(body);
  const normalizedHash = sha256(normalize(body));
  const contentOk = normalizedHash === citation.content_hash;

  let chain = null;
  try {
    chain = await getJson(new URL('/api/verify', targetUrl.origin));
  } catch {
    chain = null;
  }
  const seq = citation.ledger?.seq ?? null;
  const chainOk =
    Boolean(chain) &&
    chain.intact === true &&
    (seq == null || Number(chain.head?.seq) >= Number(seq));

  let ledgerEntryOk = null;
  if (seq != null) {
    try {
      const entryData = await getJson(
        new URL(`/api/ledger/${seq}`, targetUrl.origin)
      );
      const entry = entryData.entry;
      if (entry) {
        ledgerEntryOk =
          ledgerHash(entry) === entry.hash &&
          (citation.ledger?.hash == null ||
            entry.hash === citation.ledger.hash);
      }
    } catch {
      ledgerEntryOk = null;
    }
  }
  const ledgerEntryPass = seq == null || ledgerEntryOk === true;

  const result = {
    ok: contentOk && chainOk && ledgerEntryPass,
    target: label,
    canonical_url: citation.canonical_url,
    served_bytes: Buffer.byteLength(body, 'utf8'),
    raw_sha256: rawHash,
    normalized_sha256: normalizedHash,
    content_hash: citation.content_hash,
    content_hash_match: contentOk,
    ledger: citation.ledger || null,
    ledger_entry_match: ledgerEntryOk,
    chain_intact: chain ? chain.intact === true : null,
    chain_head: chain?.head || null,
    chain_ok: chainOk,
    note:
      'content_hash 只覆盖归一化正文；raw_sha256 只覆盖这次 GET 读回的字节。'
  };

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 1));
  } else {
    console.log(`target: ${result.target}`);
    console.log(`canonical: ${result.canonical_url}`);
    console.log(`served body: ${result.served_bytes} bytes`);
    console.log(`raw sha256: ${result.raw_sha256}`);
    console.log(`normalized sha256: ${result.normalized_sha256}`);
    console.log(`citation content_hash: ${result.content_hash}`);
    console.log(`content_hash: ${contentOk ? 'PASS' : 'FAIL'}`);
    console.log(
      `ledger: seq=${result.ledger?.seq ?? '—'} hash=${result.ledger?.hash ?? '—'}`
    );
    console.log(
      `ledger entry: ${
        seq == null
          ? 'no seq'
          : ledgerEntryOk === null
            ? 'unavailable'
            : ledgerEntryOk
              ? 'PASS'
              : 'FAIL'
      }`
    );
    console.log(
      `chain: ${
        chain ? (chain.intact ? 'intact' : 'BROKEN') : 'unavailable'
      }${result.chain_head ? ` head seq ${result.chain_head.seq}` : ''}`
    );
    console.log(result.ok ? 'RESULT: PASS' : 'RESULT: FAIL');
  }

  process.exit(result.ok ? 0 : 1);
}

main().catch((error) => {
  console.error('复核失败：', error.message);
  process.exit(1);
});
