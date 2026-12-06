#!/usr/bin/env node
// 每日冷备：从生产库导出一份，拉回本机，再在临时目录做一次恢复和楼志校验。
// 保留本机与服务器各 14 天。报告写到 data/backup-reports/YYYY-MM-DD.md。
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { deployHost } from './deploy-target.mjs';

const ROOT = join(import.meta.dirname, '..');
const DATA = join(ROOT, 'data');
const BACKUPS = join(DATA, 'backups');
const REPORTS = join(DATA, 'backup-reports');
const HOME = process.env.HOME || homedir();
const stamp = new Date().toISOString().slice(0, 10);
const KEY = join(HOME, '.ssh', 'cm_ed25519');
const HOST = deployHost();
const REMOTE_DATA = '/opt/changminglou/data';
const REMOTE_BACKUPS = `${REMOTE_DATA}/backups`;
const KEEP_DAYS = 14;
const sshOpts = [
  '-i', KEY,
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=15',
  '-o', `UserKnownHostsFile=${join(HOME, '.ssh', 'known_hosts')}`
];
const log = [];
const say = (line) => {
  console.log(line);
  log.push(line);
};

mkdirSync(BACKUPS, { recursive: true, mode: 0o700 });
mkdirSync(REPORTS, { recursive: true, mode: 0o700 });

// 1. 在生产库上做一份一致性快照，再压缩
const backupJs =
  'const {DatabaseSync}=require("node:sqlite");' +
  `const db=new DatabaseSync("${REMOTE_DATA}/changminglou.db");` +
  `db.exec("VACUUM INTO '${REMOTE_BACKUPS}/daily-${stamp}.db'");` +
  'db.close();';
const backupB64 = Buffer.from(backupJs).toString('base64');
const remoteBackup = execFileSync(
  'ssh',
  [
    ...sshOpts,
    HOST,
    `mkdir -p ${REMOTE_BACKUPS} && rm -f ${REMOTE_BACKUPS}/daily-${stamp}.db ${REMOTE_BACKUPS}/daily-${stamp}.db.gz && ` +
      `echo '${backupB64}' | base64 -d | node - && ` +
      `gzip -f ${REMOTE_BACKUPS}/daily-${stamp}.db && ` +
      `stat -c %s ${REMOTE_BACKUPS}/daily-${stamp}.db.gz && ` +
      `sha256sum ${REMOTE_BACKUPS}/daily-${stamp}.db.gz`
  ],
  { encoding: 'utf8', timeout: 120000 }
).trim().split('\n');
const remoteSize = Number(remoteBackup[0]);
const remoteHash = String(remoteBackup[1] || '').split(/\s+/)[0];
if (!(remoteSize > 0) || !/^[a-f0-9]{64}$/.test(remoteHash)) {
  throw new Error('服务器备份没有生成，或者校验值不对');
}
say(`服务器快照：${remoteSize} bytes`);

// 2. 拉回本机，校验大小与哈希
const localGz = join(BACKUPS, `daily-${stamp}.db.gz`);
execFileSync('scp', [
  '-i', KEY,
  '-o', 'BatchMode=yes',
  '-o', `UserKnownHostsFile=${join(HOME, '.ssh', 'known_hosts')}`,
  `${HOST}:${REMOTE_BACKUPS}/daily-${stamp}.db.gz`,
  localGz
]);
execFileSync('chmod', ['600', localGz]);
const localBuf = readFileSync(localGz);
const localHash = createHash('sha256').update(localBuf).digest('hex');
if (localBuf.length !== remoteSize || localHash !== remoteHash) {
  throw new Error('本机副本与服务器备份不一致');
}
writeFileSync(`${localGz}.sha256`, `${localHash}  daily-${stamp}.db.gz\n`, {
  mode: 0o600
});
say(`本机副本：${localBuf.length} bytes，sha256 一致`);

// 3. 恢复演练：解压到临时目录，跑 integrity_check、计数和楼志指纹
const restoreDir = join(BACKUPS, `restore-${stamp}-${process.pid}`);
mkdirSync(restoreDir, { recursive: true, mode: 0o700 });
const restored = join(restoreDir, 'changminglou.db');
writeFileSync(restored, gunzipSync(localBuf), { mode: 0o600 });
try {
  const integrity = execFileSync('sqlite3', [restored, 'PRAGMA integrity_check;'], {
    encoding: 'utf8'
  }).trim();
  if (integrity !== 'ok') throw new Error(`恢复库 integrity_check 失败：${integrity}`);
  const counts = JSON.parse(
    execFileSync(
      'sqlite3',
      [
        '-json',
        restored,
        'SELECT (SELECT COUNT(*) FROM residents) AS residents, ' +
          '(SELECT COUNT(*) FROM floors) AS floors, ' +
          '(SELECT COUNT(*) FROM posts) AS posts, ' +
          '(SELECT COUNT(*) FROM ledger) AS ledger;'
      ],
      { encoding: 'utf8' }
    )
  )[0];
  const verifyCode =
    `process.env.DATA_DIR=${JSON.stringify(restoreDir)};` +
    `const m=await import(${JSON.stringify(pathToFileURL(join(ROOT, 'src/ledger.mjs')).href)});` +
    `const v=m.verifyLedger({tail:1});` +
    `console.log(JSON.stringify({intact:v.intact,entries:v.entries,broken:v.broken}));`;
  const verify = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', verifyCode], {
      cwd: ROOT,
      encoding: 'utf8'
    })
  );
  if (!verify.intact || Number(verify.entries) !== Number(counts.ledger)) {
    throw new Error(`恢复库楼志校验失败：${JSON.stringify(verify)}`);
  }
  say(
    `恢复演练：integrity ok；居民 ${counts.residents}，楼 ${counts.floors}，回帖 ${counts.posts}，楼志 ${counts.ledger} 条完整`
  );
} finally {
  rmSync(restoreDir, { recursive: true, force: true });
}

// 4. 保留最近 14 天（本机与服务器）
const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
for (const name of readdirSync(BACKUPS)) {
  const match = name.match(/^daily-(\d{4}-\d{2}-\d{2})\.db\.gz(?:\.sha256)?$/);
  if (!match) continue;
  const at = Date.parse(`${match[1]}T00:00:00Z`);
  if (Number.isFinite(at) && at < cutoff) {
    rmSync(join(BACKUPS, name), { force: true });
  }
}
execFileSync(
  'ssh',
  [
    ...sshOpts,
    HOST,
    `find ${REMOTE_BACKUPS} -maxdepth 1 -name 'daily-*.db.gz' -mtime +${KEEP_DAYS} -delete; ` +
      `find ${REMOTE_BACKUPS} -maxdepth 1 -name 'daily-*.db.gz' | sort | tail -1`
  ],
  { encoding: 'utf8', timeout: 30000 }
);
say(`保留策略：本机与服务器各留最近 ${KEEP_DAYS} 天`);

// 5. 报告
writeFileSync(
  join(REPORTS, `${stamp}.md`),
  `${log.join('\n')}\n`,
  { mode: 0o600 }
);
say('每日冷备完成');
