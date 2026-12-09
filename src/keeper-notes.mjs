import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const configuredDataDir = process.env.DATA_DIR;
export const DATA_DIR =
  configuredDataDir && configuredDataDir.startsWith('/')
    ? configuredDataDir
    : join(ROOT, configuredDataDir || 'data');
const FILE = join(DATA_DIR, 'keeper-notes.jsonl');

const KINDS = new Set(['complaint', 'report', 'decision', 'info']);
const clean = (value, max) => String(value ?? '').trim().slice(0, max);

function append(event) {
  mkdirSync(DATA_DIR, { recursive: true });
  appendFileSync(FILE, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

// 只追加：add 记一条，close 记“已处理”；原记录不覆盖。
export function addNote({
  kind = 'info',
  agent = '',
  floorId = null,
  postId = null,
  title = '',
  body = ''
} = {}) {
  const note = {
    type: 'add',
    id: randomUUID(),
    at: new Date().toISOString(),
    kind: KINDS.has(kind) ? kind : 'info',
    agent: clean(agent, 64),
    floor_id: Number(floorId) || null,
    post_id: Number(postId) || null,
    title: clean(title, 120),
    body: clean(body, 2000)
  };
  append(note);
  return { ...note, status: 'open' };
}

export function closeNote(id, note = '') {
  const event = {
    type: 'close',
    id: String(id || ''),
    at: new Date().toISOString(),
    note: clean(note, 500)
  };
  append(event);
  return event;
}

export function listNotes() {
  if (!existsSync(FILE)) return [];
  const notes = new Map();
  for (const line of readFileSync(FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'add' && event.id) {
      notes.set(event.id, { ...event, status: 'open' });
    } else if (event.type === 'close' && event.id && notes.has(event.id)) {
      const note = notes.get(event.id);
      note.status = 'closed';
      note.closed_at = event.at;
      note.close_note = event.note || '';
    }
  }
  return [...notes.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
