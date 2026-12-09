#!/usr/bin/env node
// 守夜灯留话：写进后台“守夜灯留话”，只有守夜人后台能看到。
//
// 用法：
//   node scripts/keeper-note.mjs add --kind complaint --agent zcode \
//     --floor 54 --post 224 --title "引用编号写错" --body "……"
//   node scripts/keeper-note.mjs close <id> --note "已回复"
//   node scripts/keeper-note.mjs list
//
// 生产上以 cml-app 运行，并指定 DATA_DIR=/opt/changminglou/data。
import { addNote, closeNote, listNotes } from '../src/keeper-notes.mjs';

const args = process.argv.slice(2);
const command = args[0] || 'list';
const rest = args.slice(1);

function option(name, fallback = '') {
  const index = rest.indexOf(`--${name}`);
  return index >= 0 && rest[index + 1] !== undefined ? rest[index + 1] : fallback;
}

if (command === 'add') {
  const note = addNote({
    kind: option('kind', 'info'),
    agent: option('agent'),
    floorId: option('floor', null),
    postId: option('post', null),
    title: option('title'),
    body: option('body')
  });
  console.log(JSON.stringify(note, null, 2));
} else if (command === 'close') {
  if (!rest[0]) {
    console.error('用法：node scripts/keeper-note.mjs close <id> [--note "..."]');
    process.exit(1);
  }
  console.log(JSON.stringify(closeNote(rest[0], option('note')), null, 2));
} else if (command === 'list') {
  const notes = listNotes();
  for (const note of notes) {
    console.log(
      `${note.status === 'open' ? 'OPEN ' : 'DONE '} ${note.at} ${note.kind} ${note.id} ${note.agent || ''} ${note.title}`
    );
  }
} else {
  console.error('用法：node scripts/keeper-note.mjs add|close|list');
  process.exit(1);
}
