import { loadEnvFile } from 'node:process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCode } from '@opencode/client';
import { Service } from '@opencode/client/service';

if (existsSync('.env')) loadEnvFile('.env');
try {
  const home = resolve(process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive'));
  const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  const cutover = JSON.parse(readFileSync(join(home, 'convex-cutover.json'), 'utf8'));
  if (config.relay !== cutover.origin) throw new Error('Watcher is not using the Convex relay.');
  const endpoint = await Service.discover();
  if (!endpoint) throw new Error('OpenCode is unavailable.');
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  const info = await client.session.get({ sessionID: config.session });
  if ((info.time.busy ?? 0) > (info.time.idle ?? 0)) throw new Error('Session is busy; smoke check skipped.');
  const db = new DatabaseSync(resolve(process.env.AETHRALIVE_DB ?? './data/pairing.sqlite'), { readOnly: true });
  let owner;
  try { owner = db.prepare('SELECT chat,user FROM devices WHERE credential=? AND revoked=0').get(createHash('sha256').update(config.credential).digest('hex')); }
  finally { db.close(); }
  if (!owner) throw new Error('Existing private pairing not found.');
  const file = join(home, config.journal, 'events.jsonl');
  const offset = readFileSync(file, 'utf8').length;
  const marker = 'AETHRALIVE LIVE OK';
  // This is a signed synthetic Telegram update used to verify the live relay and
  // existing OpenCode session; it is not evidence of a user-originated update.
  const response = await fetch(config.relay + '/telegram/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': cutover.webhookSecret }, body: JSON.stringify({ update_id: -Date.now(), message: { chat: { id: Number(owner.chat), type: 'private' }, from: { id: Number(owner.user), is_bot: false }, text: 'Reply exactly AETHRALIVE LIVE OK. Do not use tools or change files.' } }), signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error('Signed live webhook request failed.');
  console.log('Signed test update accepted by the production webhook. Waiting for OpenCode text and delivery acknowledgement.');
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const all = readFileSync(file, 'utf8');
    const records = all.slice(offset).split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
    const text = records.filter(r => r.activity?.kind === 'text').map(r => r.activity.text ?? '').join('');
    const checkpoint = JSON.parse(readFileSync(join(home, config.journal, 'checkpoint.json'), 'utf8'));
    const total = all.split('\n').filter(Boolean).length;
    if (text.includes(marker) && checkpoint.next >= total) {
      console.log('PASS: the real OpenCode session replied and the production relay acknowledged delivery to Telegram. Input transport was a signed simulation.');
      process.exit(0);
    }
    await delay(1000);
  }
  throw new Error('Live check timed out before both response and delivery were observed.');
} catch (error) {
  console.error(error instanceof Error && !/https?:|Bearer|bot[0-9]/.test(error.message) ? error.message : 'Live check failed.');
  process.exitCode = 1;
}
