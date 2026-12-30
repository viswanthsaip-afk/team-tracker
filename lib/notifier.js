// Sends a message to a member on every channel they picked in Settings.
//   Telegram -> free bot (TELEGRAM_BOT_TOKEN). On Vercel it uses a webhook, set up automatically.
//   SMS      -> Fast2SMS Quick SMS (India, no DLT registration)
//   WhatsApp -> whatsapp.js (Twilio or Meta)
//   Email    -> Brevo or Resend HTTPS API
// Any channel not configured just prints the message in the server log.
const crypto = require('crypto');
const db = require('./db');
const { sendWhatsApp } = require('./whatsapp');

const CHANNELS = ['telegram', 'sms', 'whatsapp', 'email'];

// ---------- Telegram ----------
const TG = () => process.env.TELEGRAM_BOT_TOKEN;
let tgBotUsername = null;
async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TG()}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.description || 'Telegram error');
  return data.result;
}
async function sendTelegram(chatId, text) {
  if (!TG()) { console.log(`\n[Telegram -> ${chatId}]\n${text}\n`); return 'console'; }
  if (!chatId) throw new Error('Telegram not connected — use "Connect Telegram" in Settings');
  await tg('sendMessage', { chat_id: chatId, text });
  return 'ok';
}
// Secret that Telegram sends back with every webhook call, so strangers can't fake messages
const webhookSecret = () => crypto.createHash('sha256').update(TG() || '').digest('hex').slice(0, 32);

// Handles one incoming Telegram message (from the webhook or from local polling)
async function handleTelegramUpdate(u) {
  const m = u && u.message;
  const match = m && m.text && m.text.match(/^\/start\s+(\w+)/);
  if (!match) {
    if (m && m.text === '/start') await tg('sendMessage', { chat_id: m.chat.id, text: 'Hi! To get task reminders here, open the Team Tracker → Settings → Connect Telegram.' });
    return;
  }
  const user = await db.get('SELECT * FROM users WHERE telegram_link_code = ?', match[1]);
  if (!user) {
    await tg('sendMessage', { chat_id: m.chat.id, text: 'This link has expired. Open Settings in the tracker and press "Connect Telegram" again.' });
    return;
  }
  const channels = new Set((user.channels || '').split(',').filter(Boolean));
  channels.add('telegram');
  await db.run('UPDATE users SET telegram_chat_id=?, telegram_link_code=NULL, channels=? WHERE id=?', String(m.chat.id), [...channels].join(','), user.id);
  await tg('sendMessage', { chat_id: m.chat.id, text: `✅ Connected! Hi ${user.name}, your task reminders will now come here.` });
}

// On Vercel: point the bot at <your app>/api/telegram/webhook (done once, automatically)
async function ensureWebhook(baseUrl) {
  if (!TG() || process.env.TELEGRAM_POLLING === '1' || !baseUrl) return;
  const want = `${baseUrl.replace(/\/$/, '')}/api/telegram/webhook`;
  const info = await tg('getWebhookInfo');
  if (info.url !== want) await tg('setWebhook', { url: want, secret_token: webhookSecret(), allowed_updates: ['message'] });
}

// Local development only: ask Telegram for new messages (no public URL needed)
let tgOffset = 0;
async function pollTelegram() {
  if (!TG()) return;
  try {
    const updates = await tg('getUpdates', { offset: tgOffset, timeout: 0, allowed_updates: ['message'] });
    for (const u of updates) { tgOffset = u.update_id + 1; await handleTelegramUpdate(u); }
  } catch (e) { console.error('Telegram poll:', e.message); }
}

async function telegramLink(userId, baseUrl) {
  if (!TG()) return { configured: false };
  if (!tgBotUsername) tgBotUsername = (await tg('getMe')).username;
  await ensureWebhook(baseUrl);
  const code = crypto.randomBytes(8).toString('hex');
  await db.run('UPDATE users SET telegram_link_code=? WHERE id=?', code, userId);
  return { configured: true, url: `https://t.me/${tgBotUsername}?start=${code}`, code, bot: tgBotUsername };
}

// ---------- SMS (India, Fast2SMS "Quick SMS" route) ----------
// Charged per 160 characters, so messages are kept to one SMS.
function shortSms(text) {
  const t = text.replace(/[^\x20-\x7E\n]/g, '').replace(/\n{2,}/g, '\n').trim(); // emojis make SMS cost more
  return t.length <= 160 ? t : t.slice(0, 157) + '...';
}
async function sendSMS(phone, text) {
  const provider = (process.env.SMS_PROVIDER || 'console').toLowerCase();
  if (!phone) throw new Error('No mobile number on profile');
  const msg = shortSms(text);
  if (provider === 'fast2sms') {
    const digits = phone.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    if (!/^\d{10}$/.test(digits)) throw new Error('SMS works for Indian mobile numbers (+91) only');
    const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST',
      headers: { authorization: process.env.FAST2SMS_API_KEY || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: 'q', message: msg, numbers: digits, flash: 0 }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.return === false) throw new Error('Fast2SMS: ' + (Array.isArray(data.message) ? data.message.join(' ') : data.message || res.status));
    return 'ok';
  }
  console.log(`\n[SMS -> ${phone}] (${msg.length} chars)\n${msg}\n`);
  return 'console';
}

// ---------- Email ----------
async function sendEmail(to, subject, text) {
  const provider = (process.env.EMAIL_PROVIDER || 'console').toLowerCase();
  const fromEmail = process.env.EMAIL_FROM;
  const fromName = process.env.EMAIL_FROM_NAME || 'Team Tracker';
  if (!to) throw new Error('No email address on profile');
  if (provider === 'brevo') {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: { email: fromEmail, name: fromName }, to: [{ email: to }], subject, textContent: text }),
    });
    if (!res.ok) throw new Error(`Brevo: ${(await res.text()).slice(0, 200)}`);
    return 'ok';
  }
  if (provider === 'resend') {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY || ''}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: `${fromName} <${fromEmail}>`, to: [to], subject, text }),
    });
    if (!res.ok) throw new Error(`Resend: ${(await res.text()).slice(0, 200)}`);
    return 'ok';
  }
  console.log(`\n[Email -> ${to}] ${subject}\n${text}\n`);
  return 'console';
}

// ---------- dispatch ----------
function channelsOf(u) {
  return (u.channels || 'whatsapp').split(',').map((s) => s.trim()).filter((c) => CHANNELS.includes(c));
}
async function sendToUser(u, text, { subject = 'Task reminder', vars = [], sms } = {}) {
  const results = {};
  await Promise.all(channelsOf(u).map(async (ch) => {
    try {
      if (ch === 'telegram') await sendTelegram(u.telegram_chat_id, text);
      if (ch === 'sms') await sendSMS(u.whatsapp, sms || text);
      if (ch === 'whatsapp') await sendWhatsApp(u.whatsapp, text, vars);
      if (ch === 'email') await sendEmail(u.email, subject, text);
      results[ch] = 'sent';
    } catch (e) { results[ch] = 'failed: ' + e.message; }
  }));
  return results;
}
const anySent = (r) => Object.values(r).some((v) => v === 'sent');

module.exports = {
  sendToUser, anySent, channelsOf, CHANNELS,
  telegramLink, handleTelegramUpdate, pollTelegram, webhookSecret, tg,
};
