// One-time setup: registers the Telegram command menu (the popup shown when the
// user types "/"). Uses TELEGRAM_BOT_TOKEN from .env; the token is never printed.
import { commandMenu } from '../src/catalog.ts';
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(
  readFileSync(new URL('../.env', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])
);
const token = env.TELEGRAM_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN;
if (!token) { console.error('TELEGRAM_BOT_TOKEN missing from .env'); process.exit(1); }

const commands = commandMenu([]); // Each active chat gets its own controls from the watcher.

const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ commands, scope: { type: 'all_private_chats' } }),
  signal: AbortSignal.timeout(30000),
});
const result = await response.json();
if (!result.ok) { console.error('Telegram rejected the command menu:', result.description); process.exit(1); }
async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const result = await response.json();
  if (!result.ok) throw new Error(`Telegram rejected ${method}.`);
}
await telegram('setChatMenuButton', { menu_button: { type: 'commands' } });
await telegram('setMyName', { name: 'AethraLive' });
await telegram('setMyShortDescription', { short_description: 'Control your coding agent from Telegram, live.' });
await telegram('setMyDescription', { description: 'Pair your laptop once, watch coding-agent activity live, continue sessions, switch models and agents, answer permissions, and send the next task from Telegram.' });
console.log(`Registered ${commands.length} commands, the native menu button, and AethraLive bot profile text.`);
