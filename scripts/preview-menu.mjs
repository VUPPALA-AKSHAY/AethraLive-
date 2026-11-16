// Live visual check: send the real /menu card exactly as the relay will.
import { readFileSync } from 'node:fs';
import { openCodeControls } from '../dist/controls.js';

const env = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const token = /^TELEGRAM_BOT_TOKEN\s*=\s*"?([^"\r\n]+)"?/m.exec(env)?.[1];
if (!token) { console.error('No bot token in .env'); process.exit(1); }
const chat = process.argv[2];
if (!chat) { console.error('Usage: node preview-menu.mjs <chatId>'); process.exit(1); }

const control = openCodeControls({});
const menu = await control('preview', '/menu', new AbortController().signal);
const buttons = menu.buttons?.map(row => row.map(b => ({ text: b.text, callback_data: b.data })));
const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    chat_id: chat,
    text: menu.text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: buttons ? { inline_keyboard: buttons } : undefined,
  }),
  signal: AbortSignal.timeout(30000),
});
const result = await response.json();
console.log(JSON.stringify({ ok: result.ok, status: response.status, description: result.description ?? null }));
console.log('--- visible text ---');
console.log(menu.text);
