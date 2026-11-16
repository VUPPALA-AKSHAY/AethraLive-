// Live visual check: render a real control card with the live OpenCode client
// and send it exactly as the relay would, including HTML parse mode and buttons.
import { readFileSync } from 'node:fs';
import { openCodeAdapter } from '../dist/adapter.js';

const env = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const token = /^TELEGRAM_BOT_TOKEN\s*=\s*"?([^"\r\n]+)"?/m.exec(env)?.[1];
if (!token) { console.error('No bot token in .env'); process.exit(1); }
const [chat, session, ...commands] = process.argv.slice(2);
if (!chat || !session || !commands.length) { console.error('Usage: node preview-card.mjs <chatId> <sessionId> <command...>'); process.exit(1); }

const adapter = await openCodeAdapter();
const signal = new AbortController().signal;
for (const command of commands) {
  const card = await adapter.control(session, command, signal);
  const keyboard = card.buttons?.map(row => row.map(button => ({ text: button.text, callback_data: button.data })));
  const send = (asHtml) => fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chat,
      text: asHtml ? card.text : card.text.replace(/<[^>]+>/g, ''),
      ...(asHtml ? { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } : {}),
      ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
    }),
    signal: AbortSignal.timeout(30000),
  });
  let response = await send(true);
  let result = await response.json();
  if (!result.ok) { response = await send(false); result = await response.json(); }
  console.log(`${command} -> ${response.status} ${result.ok ? 'ok' : result.description ?? 'failed'} (${card.text.length} chars)`);
}
