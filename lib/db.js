// Database: Turso (libSQL) in production, a local SQLite file when developing on your Mac.
//   Production:  set TURSO_DATABASE_URL (libsql://...) and TURSO_AUTH_TOKEN
//   Local:       leave them empty -> uses data/tracker.db
const path = require('path');
const fs = require('fs');
let url = (process.env.TURSO_DATABASE_URL || '').trim();
let client;
if (url) {
  // Online (Vercel): the "web" client talks to Turso over HTTPS and needs no native files
  const { createClient } = require('@libsql/client/web');
  client = createClient({ url: url.replace(/^libsql:\/\//, 'https://'), authToken: (process.env.TURSO_AUTH_TOKEN || '').trim() });
} else {
  // On your Mac: a local SQLite file
  const dir = path.join(__dirname, '..', 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  const { createClient } = require('@libsql/client');
  client = createClient({ url: 'file:' + (process.env.DB_PATH || path.join(dir, 'tracker.db')) });
}

const norm = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? (a ? 1 : 0) : a));
const toObjects = (r) => r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));

async function all(sql, ...args) { return toObjects(await client.execute({ sql, args: norm(args) })); }
async function get(sql, ...args) { return (await all(sql, ...args))[0]; }
async function run(sql, ...args) {
  const r = await client.execute({ sql, args: norm(args) });
  return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.rowsAffected };
}
// Several writes that must all succeed together
async function batch(statements) {
  return client.batch(statements.map(([sql, ...args]) => ({ sql, args: norm(args) })), 'write');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  whatsapp TEXT,
  email TEXT,
  telegram_chat_id TEXT,
  telegram_link_code TEXT,
  channels TEXT DEFAULT 'whatsapp',
  default_reminder_time TEXT DEFAULT '09:00',
  reminders_on INTEGER DEFAULT 1,
  is_admin INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  assignee_id INTEGER NOT NULL,
  created_by INTEGER,
  due_date TEXT NOT NULL,
  reminder_time TEXT,
  priority TEXT DEFAULT 'medium',
  repeat TEXT DEFAULT 'none',
  status TEXT DEFAULT 'pending',
  skip_reason TEXT,
  output TEXT,
  output_link TEXT,
  closed_at TEXT,
  last_reminded TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS deleted_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER, title TEXT, description TEXT,
  assignee_id INTEGER, assignee_name TEXT, due_date TEXT, status TEXT,
  deleted_by INTEGER, deleted_by_name TEXT,
  reason TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS reminder_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER, task_id INTEGER,
  channel TEXT, status TEXT, detail TEXT,
  sent_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id, status, due_date);
`;

// Creates tables once per server start (and upgrades databases from the first version)
let ready;
function init() {
  return (ready ||= (async () => {
    await client.executeMultiple(SCHEMA);
    const cols = (await all('PRAGMA table_info(users)')).map((c) => c.name);
    for (const [name, def] of [['email', 'TEXT'], ['telegram_chat_id', 'TEXT'], ['telegram_link_code', 'TEXT'], ['channels', "TEXT DEFAULT 'whatsapp'"]]) {
      if (!cols.includes(name)) await run(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
    }
  })().catch((e) => { ready = null; throw e; }));
}

module.exports = { all, get, run, batch, init };
