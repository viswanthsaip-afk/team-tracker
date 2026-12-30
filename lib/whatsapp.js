// WhatsApp sender. Pick a provider in .env with WHATSAPP_PROVIDER:
//   console -> just prints messages (for testing, no cost)
//   twilio  -> Twilio WhatsApp (sandbox is free for testing)
//   meta    -> Meta WhatsApp Cloud API (official, from Meta Business)

async function sendTwilio(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM; // e.g. whatsapp:+14155238886
  if (!sid || !token || !from) throw new Error('Twilio settings missing in .env');
  const params = new URLSearchParams({ From: from, To: `whatsapp:${to}`, Body: body });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `Twilio error ${res.status}`);
  return data.sid;
}

async function sendMeta(to, body, vars) {
  const token = process.env.META_ACCESS_TOKEN;
  const phoneId = process.env.META_PHONE_NUMBER_ID;
  if (!token || !phoneId) throw new Error('Meta settings missing in .env');
  const template = process.env.META_TEMPLATE_NAME; // approved template (needed for reminders)
  const payload = template
    ? {
        messaging_product: 'whatsapp', to: to.replace('+', ''), type: 'template',
        template: {
          name: template,
          language: { code: process.env.META_TEMPLATE_LANG || 'en' },
          components: [{ type: 'body', parameters: vars.map((v) => ({ type: 'text', text: String(v) })) }],
        },
      }
    : { messaging_product: 'whatsapp', to: to.replace('+', ''), type: 'text', text: { body } };
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) throw new Error((data.error && data.error.message) || `Meta error ${res.status}`);
  return data.messages && data.messages[0] && data.messages[0].id;
}

// vars are used for Meta templates: {{1}} name, {{2}} task, {{3}} due date
async function sendWhatsApp(to, body, vars = []) {
  const provider = (process.env.WHATSAPP_PROVIDER || 'console').toLowerCase();
  if (!to) throw new Error('No WhatsApp number on profile');
  if (provider === 'twilio') return sendTwilio(to, body);
  if (provider === 'meta') return sendMeta(to, body, vars);
  console.log(`\n[WhatsApp -> ${to}]\n${body}\n`);
  return 'console';
}

module.exports = { sendWhatsApp };
