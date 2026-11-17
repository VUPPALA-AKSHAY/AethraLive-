// Explicit live smoke test: edits one diagnostic message in the paired owner's
// chat. Reads OpenCode menus; never changes its session, model, skills or MCPs.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Service } from '@opencode/client/service';
import { OpenCode } from '@opencode/client';
import { openCodeControls } from '../dist/controls.js';
import { cleanUi } from '../dist/display.js';

const config = JSON.parse(readFileSync(join(homedir(), '.aethralive/config.json'), 'utf8'));
const env = Object.fromEntries(readFileSync('.env', 'utf8').split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const device = JSON.parse(execFileSync(process.execPath, ['node_modules/convex/bin/main.js', 'run', '--prod', 'state:device', JSON.stringify({ credentialHash: createHash('sha256').update(config.credential).digest('hex') })], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
if (!device?.chat) throw new Error('No paired owner chat.');
const service = await Service.discover();
if (!service) throw new Error('OpenCode service unavailable.');
const controls = openCodeControls(OpenCode.make({ baseUrl: service.url, headers: Service.headers(service) }));
async function telegram(method, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let result;
    try { result = await (await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: device.chat, ...body }), signal: AbortSignal.timeout(30000) })).json(); }
    catch { throw new Error(`Telegram ${method} network failure`); }
    if (result.ok) return result.result;
    if (result.error_code === 429) { await delay((result.parameters?.retry_after ?? 2) * 1000); continue; }
    throw new Error(`Telegram ${method}: ${result.description}`);
  }
  throw new Error('Telegram rate limit persists.');
}
let message;
try {
  for (const command of ['/menu', '/models', '/skills', '/mcps', '/plugins', '/commands', '/questions']) {
    const result = await controls(config.session, command, AbortSignal.timeout(15000));
    const sent = await telegram(message ? 'editMessageText' : 'sendMessage', {
      ...(message ? { message_id: message } : {}), text: cleanUi(result.text), parse_mode: 'HTML', disable_notification: true,
      reply_markup: { inline_keyboard: (result.buttons ?? []).map(row => row.map(b => ({ text: cleanUi(b.text), callback_data: b.data }))) },
    });
    message = sent.message_id;
    if (command === '/models' && sent.reply_markup?.inline_keyboard?.[0]?.length !== 2) throw new Error('Two-column model layout not returned by Telegram.');
    console.log(`${command}: OpenCode read and Telegram HTML/buttons accepted`);
    await delay(1100);
  }
  await telegram('sendChatAction', { action: 'typing' });
  console.log('Typing action accepted.');
} finally {
  if (message) await telegram('editMessageText', { message_id: message, text: 'AethraLive UI verification finished. Use /menu to open live controls.', reply_markup: { inline_keyboard: [[{ text: 'Open controls', callback_data: '/menu' }]] } });
}
