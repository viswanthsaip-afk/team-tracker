// Run the tracker on your own computer:  npm run dev
// Serves the app at http://localhost:3000 and checks reminders every minute (Vercel uses cron-job.org instead).
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch (_) { /* .env is optional */ }

const express = require('express');
const app = require('./lib/app');
const { pollTelegram, tg } = require('./lib/notifier');

const PORT = process.env.PORT || 3000;
const server = express();
server.use(app);
server.use(express.static(path.join(__dirname, 'public')));
server.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

server.listen(PORT, async () => {
  console.log(`Team Tracker running at http://localhost:${PORT}`);
  console.log(`Reminders: Telegram ${process.env.TELEGRAM_BOT_TOKEN ? 'on' : 'off (printed here)'}, SMS ${process.env.SMS_PROVIDER || 'off (printed here)'}, ` +
    `WhatsApp ${process.env.WHATSAPP_PROVIDER || 'off (printed here)'}, Email ${process.env.EMAIL_PROVIDER || 'off (printed here)'}`);

  const tick = () => app.runReminders().catch((e) => console.error('Reminders:', e.message));
  tick();
  setInterval(tick, 60 * 1000);

  // Telegram on your laptop: set TELEGRAM_POLLING=1 (best with a separate test bot,
  // because this switches the bot away from your Vercel webhook).
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_POLLING === '1') {
    await tg('deleteWebhook').catch(() => {});
    setInterval(pollTelegram, 4000);
    console.log('Telegram: checking for "Connect Telegram" messages every few seconds');
  }
});
