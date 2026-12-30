// Team Task Tracker — API (runs as a Vercel function, or locally through dev.js)
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { sendToUser, anySent, channelsOf, CHANNELS, telegramLink, handleTelegramUpdate, webhookSecret } = require('./notifier');

const TZ = process.env.TIMEZONE || 'Asia/Kolkata';
const MAX_MEMBERS = 5;
const MIN_REASON = 10; // characters needed for skip/delete reasons and completion output

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(async (req, res, next) => { await db.init(); next(); });

// ---------- helpers ----------
function nowParts() {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const today = () => nowParts().date;
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');
const isPhone = (s) => /^\+\d{8,15}$/.test(s || '');
const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || '');
const clean = (s, max = 2000) => (typeof s === 'string' ? s.trim().slice(0, max) : '');
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const baseUrl = (req) => process.env.APP_URL || `${req.protocol}://${req.get('x-forwarded-host') || req.get('host')}`;
const publicUser = (u) => u && ({
  id: u.id, name: u.name, username: u.username, whatsapp: u.whatsapp, email: u.email,
  channels: channelsOf(u), telegram_connected: !!u.telegram_chat_id,
  default_reminder_time: u.default_reminder_time, reminders_on: !!u.reminders_on, is_admin: !!u.is_admin,
});
const userById = (id) => db.get('SELECT * FROM users WHERE id=?', id);
const countUsers = async () => (await db.get('SELECT COUNT(*) AS n FROM users')).n;
const TASK_SELECT = `SELECT t.*, a.name AS assignee_name, c.name AS creator_name
  FROM tasks t JOIN users a ON a.id = t.assignee_id LEFT JOIN users c ON c.id = t.created_by`;
const getTask = (id) => db.get(`${TASK_SELECT} WHERE t.id = ?`, id);
function bucket(t, d) {
  if (t.status !== 'pending') return 'closed';
  if (t.due_date < d) return 'overdue';
  if (t.due_date === d) return 'today';
  return 'upcoming';
}

// ---------- auth ----------
async function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const row = token && await db.get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?', token);
  if (!row) return bad(res, 'Please log in', 401);
  req.user = row; req.token = token; next();
}
const adminOnly = (req, res, next) => (req.user.is_admin ? next() : bad(res, 'Only the admin can do this', 403));
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.run('INSERT INTO sessions (token, user_id) VALUES (?, ?)', token, userId);
  return token;
}

app.get('/api/status', async (req, res) => {
  res.json({ needsSetup: (await countUsers()) === 0, maxMembers: MAX_MEMBERS, timezone: TZ });
});

function validateNewUser(b) {
  if (!clean(b.name) || !clean(b.username) || (b.password || '').length < 6) return 'Name, username and a password of 6+ characters are required';
  if (b.whatsapp && !isPhone(b.whatsapp)) return 'Mobile number must look like +919876543210';
  if (b.email && !isEmail(b.email)) return 'That email address does not look right';
  return null;
}
async function insertUser(b, isAdmin) {
  const channels = b.whatsapp ? 'whatsapp' : (b.email ? 'email' : 'whatsapp');
  const r = await db.run('INSERT INTO users (name, username, password_hash, whatsapp, email, channels, is_admin) VALUES (?,?,?,?,?,?,?)',
    clean(b.name, 80), clean(b.username, 40).toLowerCase(), bcrypt.hashSync(b.password, 10), b.whatsapp || null, b.email || null, channels, isAdmin ? 1 : 0);
  return r.lastInsertRowid;
}

// First person to open the app becomes the admin
app.post('/api/setup', async (req, res) => {
  if ((await countUsers()) > 0) return bad(res, 'Already set up');
  const err = validateNewUser(req.body);
  if (err) return bad(res, err);
  const id = await insertUser(req.body, true);
  res.json({ token: await newSession(id) });
});

app.post('/api/login', async (req, res) => {
  const u = await db.get('SELECT * FROM users WHERE username = ?', clean(req.body.username).toLowerCase());
  if (!u || !bcrypt.compareSync(req.body.password || '', u.password_hash)) return bad(res, 'Wrong username or password', 401);
  res.json({ token: await newSession(u.id) });
});
app.post('/api/logout', auth, async (req, res) => {
  await db.run('DELETE FROM sessions WHERE token = ?', req.token);
  res.json({ ok: true });
});

// ---------- profile ----------
app.get('/api/me', auth, (req, res) => res.json(publicUser(req.user)));
app.put('/api/me', auth, async (req, res) => {
  const b = req.body, u = req.user;
  if (b.whatsapp && !isPhone(b.whatsapp)) return bad(res, 'Mobile number must look like +919876543210');
  if (b.default_reminder_time && !isTime(b.default_reminder_time)) return bad(res, 'Reminder time must be HH:MM');
  if (b.password && b.password.length < 6) return bad(res, 'Password must be 6+ characters');
  if (b.email && !isEmail(b.email)) return bad(res, 'That email address does not look right');
  const phone = b.whatsapp === undefined ? u.whatsapp : (b.whatsapp || null);
  const email = b.email === undefined ? u.email : (b.email || null);
  let channels = u.channels;
  if (Array.isArray(b.channels)) {
    const picked = b.channels.filter((c) => CHANNELS.includes(c));
    if (!picked.length) return bad(res, 'Pick at least one way to get reminders');
    if ((picked.includes('whatsapp') || picked.includes('sms')) && !phone) return bad(res, 'Add your mobile number to get SMS or WhatsApp reminders');
    if (picked.includes('email') && !email) return bad(res, 'Add your email address to get email reminders');
    if (picked.includes('telegram') && !u.telegram_chat_id) return bad(res, 'Connect Telegram first (button below)');
    channels = picked.join(',');
  }
  await db.run('UPDATE users SET name=?, whatsapp=?, email=?, channels=?, default_reminder_time=?, reminders_on=?, password_hash=? WHERE id=?',
    clean(b.name, 80) || u.name, phone, email, channels,
    b.default_reminder_time || u.default_reminder_time,
    b.reminders_on === undefined ? u.reminders_on : (b.reminders_on ? 1 : 0),
    b.password ? bcrypt.hashSync(b.password, 10) : u.password_hash, u.id);
  res.json(publicUser(await userById(u.id)));
});
app.post('/api/me/telegram-link', auth, async (req, res) => {
  try { res.json(await telegramLink(req.user.id, baseUrl(req))); }
  catch (e) { bad(res, 'Telegram: ' + e.message, 502); }
});
app.post('/api/me/telegram-disconnect', auth, async (req, res) => {
  const ch = channelsOf(req.user).filter((c) => c !== 'telegram');
  await db.run('UPDATE users SET telegram_chat_id=NULL, channels=? WHERE id=?', (ch.length ? ch : ['whatsapp']).join(','), req.user.id);
  res.json({ ok: true });
});

// ---------- members (max 5) ----------
app.get('/api/users', auth, async (req, res) => {
  res.json((await db.all('SELECT * FROM users ORDER BY id')).map(publicUser));
});
app.post('/api/users', auth, adminOnly, async (req, res) => {
  if ((await countUsers()) >= MAX_MEMBERS) return bad(res, `This tracker allows at most ${MAX_MEMBERS} members`);
  const err = validateNewUser(req.body);
  if (err) return bad(res, err);
  try { res.json(publicUser(await userById(await insertUser(req.body, false)))); }
  catch (e) { bad(res, 'That username is already taken'); }
});
app.delete('/api/users/:id', auth, adminOnly, async (req, res) => {
  const id = +req.params.id;
  if (id === req.user.id) return bad(res, "You can't remove yourself");
  await db.batch([
    ['DELETE FROM tasks WHERE assignee_id=?', id],
    ['UPDATE tasks SET created_by=NULL WHERE created_by=?', id],
    ['DELETE FROM sessions WHERE user_id=?', id],
    ['DELETE FROM users WHERE id=?', id],
  ]);
  res.json({ ok: true });
});

// ---------- tasks ----------
app.get('/api/tasks', auth, async (req, res) => {
  const d = today();
  const all = req.user.is_admin && req.query.scope === 'all';
  const order = `ORDER BY t.due_date, CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, t.id`;
  const rows = all
    ? await db.all(`${TASK_SELECT} ${order}`)
    : await db.all(`${TASK_SELECT} WHERE t.assignee_id = ? OR t.created_by = ? ${order}`, req.user.id, req.user.id);
  res.json({ today: d, tasks: rows.map((t) => ({ ...t, bucket: bucket(t, d) })) });
});

app.post('/api/tasks', auth, async (req, res) => {
  const b = req.body;
  const title = clean(b.title, 200);
  if (!title) return bad(res, 'Title is required');
  const { date, time } = nowParts();
  const due = b.due_date || date;
  if (!isDate(due)) return bad(res, 'Due date must be YYYY-MM-DD');
  const assignee = await userById(+b.assignee_id || req.user.id);
  if (!assignee) return bad(res, 'Unknown member');
  // Only the person doing the task picks its reminder time
  const rt = assignee.id === req.user.id && isTime(b.reminder_time) ? b.reminder_time : null;
  // If today's reminder time has already passed, don't fire one right away
  const skipToday = due <= date && (rt || assignee.default_reminder_time) <= time ? date : null;
  const r = await db.run(`INSERT INTO tasks (title, description, assignee_id, created_by, due_date, reminder_time, priority, repeat, last_reminded)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    title, clean(b.description), assignee.id, req.user.id, due, rt,
    ['low', 'medium', 'high'].includes(b.priority) ? b.priority : 'medium',
    ['none', 'daily', 'weekly'].includes(b.repeat) ? b.repeat : 'none', skipToday);
  const task = await getTask(r.lastInsertRowid);
  if (assignee.id !== req.user.id) {
    await notify(assignee.id, `📌 New task from ${req.user.name}: "${task.title}" (due ${task.due_date}). Open the tracker to set your reminder time.`, 'New task');
  }
  res.json(task);
});

app.put('/api/tasks/:id', auth, async (req, res) => {
  const t = await getTask(req.params.id);
  if (!t) return bad(res, 'Task not found', 404);
  const b = req.body;
  if (b.reminder_time !== undefined) {
    if (t.assignee_id !== req.user.id) return bad(res, 'Only the person doing this task can set its reminder time', 403);
    if (b.reminder_time && !isTime(b.reminder_time)) return bad(res, 'Reminder time must be HH:MM');
    // A later time today gets a fresh reminder today; an earlier one waits until tomorrow
    const { time } = nowParts();
    const effective = b.reminder_time || req.user.default_reminder_time;
    await db.run(`UPDATE tasks SET reminder_time=?, last_reminded=CASE WHEN ? > ? THEN NULL ELSE last_reminded END WHERE id=?`,
      b.reminder_time || null, effective, time, t.id);
  }
  const editing = ['title', 'description', 'due_date', 'priority', 'repeat', 'assignee_id'].some((k) => b[k] !== undefined);
  if (editing) {
    if (!req.user.is_admin && t.created_by !== req.user.id) return bad(res, 'Only the task creator or admin can edit this', 403);
    if (b.due_date && !isDate(b.due_date)) return bad(res, 'Due date must be YYYY-MM-DD');
    await db.run('UPDATE tasks SET title=?, description=?, due_date=?, priority=?, repeat=?, assignee_id=? WHERE id=?',
      clean(b.title, 200) || t.title,
      b.description !== undefined ? clean(b.description) : t.description,
      b.due_date || t.due_date,
      ['low', 'medium', 'high'].includes(b.priority) ? b.priority : t.priority,
      ['none', 'daily', 'weekly'].includes(b.repeat) ? b.repeat : t.repeat,
      +b.assignee_id || t.assignee_id, t.id);
  }
  res.json(await getTask(t.id));
});

// Make the next copy of a repeating task
async function spawnNext(t) {
  if (t.repeat === 'none') return null;
  const step = t.repeat === 'daily' ? 1 : 7;
  let next = addDays(t.due_date, step);
  const d = today();
  while (next <= d) next = addDays(next, step);
  const r = await db.run(`INSERT INTO tasks (title, description, assignee_id, created_by, due_date, reminder_time, priority, repeat)
    VALUES (?,?,?,?,?,?,?,?)`, t.title, t.description, t.assignee_id, t.created_by, next, t.reminder_time, t.priority, t.repeat);
  return r.lastInsertRowid;
}

async function summaryFor(userId) {
  const d = today();
  const doneToday = (await db.get(`SELECT COUNT(*) AS n FROM tasks WHERE assignee_id=? AND status='done' AND substr(closed_at,1,10)=?`, userId, d)).n;
  const leftToday = (await db.get(`SELECT COUNT(*) AS n FROM tasks WHERE assignee_id=? AND status='pending' AND due_date<=?`, userId, d)).n;
  const wk = await db.get(`SELECT SUM(status='done') AS done, SUM(status='skipped') AS skipped FROM tasks WHERE assignee_id=? AND closed_at >= ?`, userId, addDays(d, -6));
  const done7 = wk.done || 0, skipped7 = wk.skipped || 0;
  return { doneToday, leftToday, done7, skipped7, completionRate7: done7 + skipped7 ? Math.round((done7 * 100) / (done7 + skipped7)) : 100 };
}

async function closeTask(req, res, kind) {
  const t = await getTask(req.params.id);
  if (!t) return bad(res, 'Task not found', 404);
  if (t.assignee_id !== req.user.id) return bad(res, `Only the assigned person can ${kind === 'done' ? 'complete' : 'skip'} this task`, 403);
  if (t.status !== 'pending') return bad(res, 'This task is already closed');
  const text = clean(kind === 'done' ? req.body.output : req.body.reason);
  if (text.length < MIN_REASON) {
    return bad(res, kind === 'done'
      ? `Describe the output of this task (at least ${MIN_REASON} characters) to mark it complete`
      : `A reason of at least ${MIN_REASON} characters is required to skip`);
  }
  const { date, time } = nowParts();
  if (kind === 'done') {
    const link = clean(req.body.output_link, 500);
    await db.run(`UPDATE tasks SET status='done', output=?, output_link=?, closed_at=? WHERE id=?`, text, link || null, `${date} ${time}`, t.id);
    if (t.created_by && t.created_by !== req.user.id) await notify(t.created_by, `✅ ${req.user.name} completed "${t.title}".\nOutput: ${text}${link ? `\nLink: ${link}` : ''}`, 'Task completed');
  } else {
    await db.run(`UPDATE tasks SET status='skipped', skip_reason=?, closed_at=? WHERE id=?`, text, `${date} ${time}`, t.id);
    if (t.created_by && t.created_by !== req.user.id) await notify(t.created_by, `⏭️ ${req.user.name} skipped "${t.title}".\nReason: ${text}`, 'Task skipped');
  }
  const nextId = await spawnNext(t);
  res.json({ task: await getTask(t.id), next: nextId ? await getTask(nextId) : null, summary: await summaryFor(req.user.id) });
}
app.post('/api/tasks/:id/complete', auth, (req, res) => closeTask(req, res, 'done'));
app.post('/api/tasks/:id/skip', auth, (req, res) => closeTask(req, res, 'skip'));

app.post('/api/tasks/:id/reopen', auth, async (req, res) => {
  const t = await getTask(req.params.id);
  if (!t) return bad(res, 'Task not found', 404);
  if (!req.user.is_admin && t.created_by !== req.user.id) return bad(res, 'Only the creator or admin can reopen', 403);
  await db.run(`UPDATE tasks SET status='pending', closed_at=NULL, last_reminded=NULL WHERE id=?`, t.id);
  res.json(await getTask(t.id));
});

// Delete: a reason is required and kept in the Report
app.delete('/api/tasks/:id', auth, async (req, res) => {
  const t = await getTask(req.params.id);
  if (!t) return bad(res, 'Task not found', 404);
  if (!req.user.is_admin && t.created_by !== req.user.id) return bad(res, 'Only the creator or admin can delete', 403);
  const reason = clean((req.body || {}).reason);
  if (reason.length < MIN_REASON) return bad(res, `A reason of at least ${MIN_REASON} characters is required to delete a task`);
  const { date, time } = nowParts();
  await db.batch([
    [`INSERT INTO deleted_tasks (task_id, title, description, assignee_id, assignee_name, due_date, status, deleted_by, deleted_by_name, reason, deleted_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, t.id, t.title, t.description, t.assignee_id, t.assignee_name, t.due_date, t.status, req.user.id, req.user.name, reason, `${date} ${time}`],
    ['DELETE FROM tasks WHERE id=?', t.id],
  ]);
  if (t.assignee_id !== req.user.id) await notify(t.assignee_id, `🗑️ ${req.user.name} deleted your task "${t.title}".\nReason: ${reason}`, 'Task deleted');
  res.json({ ok: true });
});

// ---------- report ----------
app.get('/api/report', auth, async (req, res) => {
  const to = isDate(req.query.to) ? req.query.to : today();
  const from = isDate(req.query.from) ? req.query.from : addDays(to, -6);
  const members = req.user.is_admin ? await db.all('SELECT * FROM users ORDER BY id') : [req.user];
  const d = today();
  const out = [];
  for (const m of members) {
    const s = await db.get(`SELECT SUM(status='done') AS done, SUM(status='skipped') AS skipped
      FROM tasks WHERE assignee_id=? AND substr(closed_at,1,10) BETWEEN ? AND ?`, m.id, from, to);
    const overdue = (await db.get(`SELECT COUNT(*) AS n FROM tasks WHERE assignee_id=? AND status='pending' AND due_date<?`, m.id, d)).n;
    const done = s.done || 0, skipped = s.skipped || 0;
    out.push({ id: m.id, name: m.name, done, skipped, overdue, rate: done + skipped ? Math.round((done * 100) / (done + skipped)) : null });
  }
  const ids = members.map((m) => m.id);
  const closed = await db.all(`SELECT t.id, t.title, t.status, t.output, t.output_link, t.skip_reason, t.closed_at, t.due_date, a.name AS assignee_name
    FROM tasks t JOIN users a ON a.id=t.assignee_id
    WHERE t.status!='pending' AND substr(t.closed_at,1,10) BETWEEN ? AND ? AND t.assignee_id IN (${ids.map(() => '?').join(',')})
    ORDER BY t.closed_at DESC`, from, to, ...ids);
  const deleted = req.user.is_admin
    ? await db.all('SELECT * FROM deleted_tasks WHERE substr(deleted_at,1,10) BETWEEN ? AND ? ORDER BY deleted_at DESC', from, to)
    : await db.all('SELECT * FROM deleted_tasks WHERE substr(deleted_at,1,10) BETWEEN ? AND ? AND (assignee_id=? OR deleted_by=?) ORDER BY deleted_at DESC', from, to, req.user.id, req.user.id);
  res.json({ from, to, members: out, closed, deleted });
});

// ---------- notifications & reminders ----------
async function log(userId, taskId, results) {
  const rows = Object.entries(results).map(([ch, r]) =>
    ['INSERT INTO reminder_log (user_id, task_id, channel, status, detail) VALUES (?,?,?,?,?)', userId, taskId, ch, r === 'sent' ? 'sent' : 'failed', r.slice(0, 300)]);
  if (rows.length) await db.batch(rows);
}
async function notify(userId, text, subject = 'Team Tracker update') {
  try {
    const u = await userById(userId);
    if (!u || !u.reminders_on) return;
    await log(u.id, null, await sendToUser(u, text, { subject, vars: [u.name, text, today()] }));
  } catch (e) { console.error('notify failed:', e.message); }
}

app.post('/api/test-reminder', auth, async (req, res) => {
  const r = await sendToUser(req.user, `👋 Hi ${req.user.name}, this is a test reminder from your Team Tracker.`,
    { subject: 'Test reminder', vars: [req.user.name, 'Test reminder', today()] });
  await log(req.user.id, null, r);
  res.json({
    results: r,
    providers: {
      telegram: process.env.TELEGRAM_BOT_TOKEN ? 'bot' : 'console', sms: process.env.SMS_PROVIDER || 'console',
      whatsapp: process.env.WHATSAPP_PROVIDER || 'console', email: process.env.EMAIL_PROVIDER || 'console',
    },
  });
});

// Sends every reminder whose time has come today and hasn't been sent yet.
// Called every minute by cron-job.org on Vercel (or by dev.js locally). Missed minutes are caught up.
async function runReminders() {
  await db.init();
  const { date, time } = nowParts();
  const due = await db.all(`SELECT t.* FROM tasks t JOIN users u ON u.id = t.assignee_id
    WHERE t.status='pending' AND t.due_date <= ? AND u.reminders_on=1
      AND COALESCE(t.reminder_time, u.default_reminder_time) <= ?
      AND (t.last_reminded IS NULL OR t.last_reminded != ?)`, date, time, date);
  if (!due.length) return { sent: 0 };
  // Mark first, so two overlapping runs can't double-send
  await db.batch(due.map((t) => ['UPDATE tasks SET last_reminded=? WHERE id=?', date, t.id]));
  const byUser = {};
  for (const t of due) (byUser[t.assignee_id] ||= []).push(t);
  let sent = 0;
  for (const [uid, list] of Object.entries(byUser)) {
    const u = await userById(uid);
    const lines = list.map((t) => `• ${t.title}${t.due_date < date ? ` (overdue since ${t.due_date})` : ''}${t.priority === 'high' ? ' 🔴' : ''}`);
    const link = process.env.APP_URL ? `\n${process.env.APP_URL}` : '';
    const msg = `⏰ Hi ${u.name}, reminder for your task${list.length > 1 ? 's' : ''}:\n${lines.join('\n')}\n\nOpen the tracker to complete (add your output) or skip (give a reason).${link}`;
    const sms = `Reminder: ${list.map((t) => t.title).join('; ')}${process.env.APP_URL ? ` - ${process.env.APP_URL}` : ''}`;
    const r = await sendToUser(u, msg, { subject: `Reminder: ${list.length} task${list.length > 1 ? 's' : ''} due`, vars: [u.name, list.map((t) => t.title).join(', '), date], sms });
    if (anySent(r)) sent++;
    else await db.batch(list.map((t) => ['UPDATE tasks SET last_reminded=NULL WHERE id=?', t.id])); // retry next minute
    await log(u.id, list.length === 1 ? list[0].id : null, r);
  }
  return { sent, users: Object.keys(byUser).length };
}

// cron-job.org calls: https://<your-app>/api/cron?key=<CRON_SECRET>
app.all('/api/cron', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return bad(res, 'Set CRON_SECRET in your environment variables', 500);
  const given = req.query.key || (req.headers.authorization || '').replace('Bearer ', '');
  if (given !== secret) return bad(res, 'Wrong key', 401);
  res.json({ ok: true, at: nowParts(), ...(await runReminders()) });
});

// Telegram sends new messages here (set up automatically when someone presses "Connect Telegram")
app.post('/api/telegram/webhook', async (req, res) => {
  if (req.get('x-telegram-bot-api-secret-token') !== webhookSecret()) return res.sendStatus(401);
  try { await handleTelegramUpdate(req.body); } catch (e) { console.error('Telegram webhook:', e.message); }
  res.json({ ok: true });
});

app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.use((err, req, res, next) => {
  console.error(err);
  if (req.path.startsWith('/api')) return bad(res, 'Server error: ' + err.message, 500);
  next(err);
});

app.runReminders = runReminders;
module.exports = app;
