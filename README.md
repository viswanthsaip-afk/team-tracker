# Team Tracker

A task tracker for up to 5 people, with WhatsApp reminders.

## Features
- **Today / Pending / Upcoming** tabs. Pending lists overdue tasks that haven't been completed or skipped yet.
- **Max 5 members.** The first person to sign up becomes the admin, and the admin adds the other members.
- **Each person picks their own reminder time.** Only the person assigned to a task can set its reminder time. Each person also has a default time for tasks where they haven't picked one.
- **Each person picks how they're reminded:** WhatsApp, Telegram, email, or any mix. Reminders repeat every day at their chosen time until the task is completed or skipped.
- **No skipping without a reason.** A skip needs a written reason of at least 10 characters, and the server enforces this too.
- **No completing without output.** Completing a task needs a description of what was delivered (at least 10 characters), plus an optional link. After that the person sees a summary: tasks done today, tasks still due, and their 7-day completion rate.
- **No deleting without a reason.** Deleting a task needs a reason of at least 10 characters. The reason is saved in Report → Deleted tasks, and the person the task was for is notified.
- The person who assigned the task is notified with the output or the skip reason.
- Daily and weekly repeating tasks, priorities, and a **Report** tab with per-member stats and every output and skip reason.

## Run it on your Mac
1. Install Node.js 20 or later from https://nodejs.org (the LTS version).
2. Open Terminal in this folder and run:
   ```
   npm install
   cp .env.example .env
   npm run dev
   ```
3. Open http://localhost:3000 and create the admin account.

On your Mac, data is saved in `data/tracker.db`, and reminders not yet connected to a service print in Terminal.

## Put it online for free (Vercel + Turso + cron-job.org)
Vercel hosts the app, Turso stores the data, and cron-job.org checks for due reminders every minute. Each has a free plan.

### 1. Create the database (Turso)
1. Sign up at **turso.tech** (GitHub login works) and click **Create Database**. Name it `team-tracker` and pick the closest region (for example Mumbai/ap-south).
2. Open the database and copy the **URL** (starts with `libsql://`).
3. Click **Create Token** and copy the token.

### 2. Deploy to Vercel
This can go in the same Vercel account as your other sites. In Terminal, inside this folder, run:
```
npm install -g vercel
vercel login
vercel
```
Accept the defaults (Framework: **Other**). You get a link like `https://team-tracker-xxxx.vercel.app`.

Alternatively, push the folder to GitHub and use **Add New → Project** on vercel.com.

### 3. Add the settings
On vercel.com, open the project → **Settings → Environment Variables** and add:

| Name | Value |
|---|---|
| `TURSO_DATABASE_URL` | the `libsql://...` URL from step 1 |
| `TURSO_AUTH_TOKEN` | the token from step 1 |
| `CRON_SECRET` | any long random text you make up, e.g. `tt-9f3k2m8q7x` |
| `APP_URL` | your Vercel link, e.g. `https://team-tracker-xxxx.vercel.app` |
| `TIMEZONE` | `Asia/Kolkata` |
| `TELEGRAM_BOT_TOKEN` | from @BotFather (see below) |

Then deploy again so the settings take effect:
```
vercel --prod
```
Open your link and create the admin account.

### 4. Turn on the reminder clock (cron-job.org)
1. Sign up free at **cron-job.org** and click **Create cronjob**.
2. Set the URL to `https://YOUR-APP.vercel.app/api/cron?key=YOUR_CRON_SECRET`.
3. Set the schedule to **Every 1 minute**, then save.
4. Click **Test run**. It should show `{"ok":true,...}`.

If a minute is ever missed, the next run sends the late reminder, so nothing is lost.

## Reminder channels: set up the ones you want
Add these in Vercel → Settings → Environment Variables (or in `.env` on your Mac), then run `vercel --prod`. Each member then ticks the channels they want in **Settings** and presses **Send test reminder**.

| Channel | Cost | Setup effort | Notes |
|---|---|---|---|
| **Telegram** | Free | 5 min | Best free choice. Each member taps "Connect Telegram" once. |
| **SMS (Fast2SMS)** | About ₹5–7 per SMS | 10 min | Indian numbers. Quick SMS route, no DLT registration. |
| **Email (Brevo)** | Free up to 300/day | 10 min | Verify one sender email, no domain needed. |
| **Email (Resend)** | Free up to 100/day | 15 min | Needs your own domain verified. |
| **WhatsApp (Twilio)** | Paid per message | 15 min | Sandbox is free for testing; members send a join code. |
| **WhatsApp (Meta)** | Paid per message | 1–3 days | Official; needs an approved template. |

### Telegram (free)
1. In Telegram, open **@BotFather**, send `/newbot`, and pick a name and a username ending in `bot`.
2. Copy the token it gives you into `TELEGRAM_BOT_TOKEN` on Vercel, then run `vercel --prod`.
3. Each member goes to **Settings → Connect Telegram**, taps **Start** in Telegram, then **I've done it**. The first connection sets up the bot's link to your app automatically.

### SMS with Fast2SMS (India)
1. Sign up at fast2sms.com, add credit to your wallet, and copy your key from **Dev API**.
2. Set `SMS_PROVIDER=fast2sms` and `FAST2SMS_API_KEY=...`.
3. Members tick **SMS** in Settings and enter their +91 mobile number.

Messages are shortened to one SMS (160 characters) to keep the cost down. A member's reminders due at the same time go together in one SMS.

### Email with Brevo (free)
1. Sign up at brevo.com. Under **Senders**, add and verify the email address the reminders will come from.
2. Under **SMTP & API → API keys**, create a key.
3. Set `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY=...` and `EMAIL_FROM=` your verified email.

Use the API key, not Brevo's SMTP settings.

### Email with Resend
1. Sign up at resend.com, add your domain, and add the DNS records it shows.
2. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY=...` and `EMAIL_FROM=reminders@yourdomain.com`.

### WhatsApp with Twilio
1. Create an account at twilio.com and open **Messaging → Try it out → Send a WhatsApp message**.
2. Each member sends the join code to the sandbox number from their own WhatsApp.
3. Set `WHATSAPP_PROVIDER=twilio` and fill in the SID, auth token, and sandbox number.

The sandbox is for testing only. Real use needs your own approved number and template.

### WhatsApp with Meta Cloud API
1. Go to developers.facebook.com, create an app, and add **WhatsApp**. Get a permanent token and your Phone number ID.
2. Create a **Utility** template with 3 variables, for example: `Hi {{1}}, reminder for your task: {{2}} (date {{3}}).` Wait for approval.
3. Set `WHATSAPP_PROVIDER=meta` and fill in the `META_*` values.

## Files
- `api/index.js`: Vercel entry point
- `lib/app.js`: all the rules (5-member cap; reasons for skip and delete; output for complete), the reminder check (`/api/cron`), and the Telegram webhook
- `lib/db.js`: database (Turso online, local file on your Mac)
- `lib/notifier.js`: sends to each member's chosen channels (Telegram, SMS, email)
- `lib/whatsapp.js`: WhatsApp senders (Twilio, Meta)
- `public/index.html`: the whole web app UI
- `dev.js`: runs everything on your Mac (`npm run dev`)

