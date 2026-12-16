#!/usr/bin/env node
'use strict';
// List Codex threads without needing the sqlite3 CLI (absent on Windows).
// Uses node:sqlite - built in on Node 22.5+, stable and flagless on 24.
// On Node 22 it prints "ExperimentalWarning: SQLite is an experimental
// feature" to stderr; harmless, silence with 2>/dev/null if it bothers you.
//   node list-codex-threads.js
const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const CODEX = path.join(os.homedir(), '.codex');

// The filename carries a SCHEMA VERSION (state_5.sqlite today). Never hardcode.
function findDb() {
  const hits = fs.readdirSync(CODEX)
    .filter(f => /^state_\d+\.sqlite$/.test(f))
    .map(f => ({ f, m: fs.statSync(path.join(CODEX, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  if (!hits.length) { console.error(`no state_*.sqlite in ${CODEX} - has Codex ever run?`); process.exit(1); }
  return path.join(CODEX, hits[0].f);
}

const dbPath = findDb();
const db = new DatabaseSync(dbPath, { readOnly: true });

// Label fallback chain ends at id: a thread with BOTH name and title empty
// otherwise yields NULL and renders as a blank, unpickable menu option.
// Measured: 1 such thread on one machine, 4 on another. Not an edge case.
const rows = db.prepare(`
  SELECT id,
         COALESCE(NULLIF(name,''), NULLIF(title,''), id) AS label,
         cwd, tokens_used,
         datetime(COALESCE(recency_at, updated_at), 'unixepoch', 'localtime') AS last_active
  FROM threads
  WHERE archived = 0
  ORDER BY COALESCE(recency_at, updated_at) DESC
  LIMIT 20
`).all();

const locks = path.join(CODEX, 'thread-writer-locks');
console.log(`db: ${dbPath}`);
console.log(`${rows.length} thread(s):\n`);
for (const r of rows) {
  const open = fs.existsSync(path.join(locks, `${r.id}.lock`));
  console.log(`  ${r.id}`);
  console.log(`    label: ${r.label}`);
  console.log(`    cwd=${r.cwd}  tokens=${r.tokens_used}  last=${r.last_active}`);
  console.log(`    ${open ? 'OPEN NOW  -> use: codex queue --thread <id> --message "..."'
                          : 'dormant   -> use: codex exec --sandbox read-only resume --skip-git-repo-check <id> "..."'}`);
}
