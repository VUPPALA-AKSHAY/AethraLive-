import { loadEnvFile } from 'node:process';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { saveJson, readJson } from '../dist/local.js';

if (existsSync('.env')) loadEnvFile('.env');
const origin = 'https://standing-armadillo-358.convex.site';
const root = resolve(process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive'));
const statePath = join(root, 'convex-cutover.json');
const cli = resolve('node_modules/convex/bin/main.js');
function assertStopped() {
  const lock = readJson(join(root, 'watcher.json'), undefined);
  if (!lock) return;
  let running = false;
  try { process.kill(lock.pid, 0); running = true; } catch (error) { running = error.code === 'EPERM'; }
  if (running) throw new Error('Stop the watcher before changing its relay configuration.');
}
async function command(args, input) {
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', bytes => { out += bytes; });
    // CLI output is captured; failures must not reveal secrets or token-bearing URLs.
    child.stderr.resume(); child.on('error', () => reject(new Error('Convex command failed.')));
    child.on('exit', code => code === 0 ? resolvePromise(out) : reject(new Error('Convex command failed.')));
    child.stdin.end(input === undefined ? undefined : input + '\n');
  });
}
async function telegram(method, data = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is missing.');
  let body;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(30000) });
    body = await response.json();
  } catch { throw new Error('Telegram request failed.'); }
  if (!body.ok) throw new Error('Telegram rejected the request.');
  return body.result;
}
try {
  const mode = process.argv[2];
  if (mode === 'configure') {
    const me = await telegram('getMe'), previous = await telegram('getWebhookInfo');
    if (previous.url && previous.url !== origin + '/telegram/webhook') throw new Error('Another webhook is configured.');
    const old = readJson(statePath, {});
    const secret = old.webhookSecret ?? randomBytes(32).toString('base64url');
    saveJson(statePath, { ...old, origin, webhookSecret: secret, previousWebhook: old.previousWebhook ?? previous.url });
    await command(['env', 'set', 'TELEGRAM_BOT_TOKEN', '--prod'], process.env.TELEGRAM_BOT_TOKEN);
    await command(['env', 'set', 'TELEGRAM_BOT_USERNAME', '--prod'], me.username);
    await command(['env', 'set', 'TELEGRAM_WEBHOOK_SECRET', '--prod'], secret);
    console.log('Convex production bot secrets configured.');
  } else if (mode === 'import') {
    const db = new DatabaseSync(resolve(process.env.AETHRALIVE_DB ?? './data/pairing.sqlite'), { readOnly: true });
    try {
      const devices = db.prepare('SELECT credential,chat,user,name,revoked FROM devices').all();
      for (const d of devices) await command(['run', '--prod', 'state:importDevice', JSON.stringify({ credentialHash: d.credential, chat: d.chat, user: d.user, name: d.name, revoked: !!d.revoked })]);
      console.log(`Imported ${devices.length} device records without changing local pairing.`);
    } finally { db.close(); }
  } else if (mode === 'activate') {
    assertStopped();
    const state = readJson(statePath, {});
    if (!state.webhookSecret) throw new Error('Run configure first.');
    const configPath = join(root, 'config.json');
    const config = readJson(configPath, undefined);
    let device;
    if (config) {
      const response = await fetch(origin + '/device', { headers: { authorization: `Bearer ${config.credential}` } });
      if (!response.ok) throw new Error('Imported local pairing is unavailable.');
      device = await response.json();
    }
    await telegram('setWebhook', { url: origin + '/telegram/webhook', secret_token: state.webhookSecret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false });
    const current = await telegram('getWebhookInfo');
    if (current.url !== origin + '/telegram/webhook') throw new Error('Webhook verification failed.');
    if (config && device) {
      if (!existsSync(join(root, 'config-before-convex.json'))) saveJson(join(root, 'config-before-convex.json'), config);
      saveJson(configPath, { ...config, relay: origin, device: device.id, botUrl: device.botUrl });
    }
    console.log('Telegram webhook and existing local pairing now use Convex.');
  } else if (mode === 'webhook') {
    const state = readJson(statePath, {});
    if (!state.webhookSecret) throw new Error('Run configure first.');
    await telegram('setWebhook', { url: origin + '/telegram/webhook', secret_token: state.webhookSecret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false });
    const current = await telegram('getWebhookInfo');
    if (current.url !== origin + '/telegram/webhook' || !current.allowed_updates?.includes('callback_query')) throw new Error('Webhook verification failed.');
    console.log('Telegram webhook now accepts messages and native button callbacks.');
  } else if (mode === 'rollback') {
    assertStopped();
    const state = readJson(statePath, {});
    if (state.previousWebhook) throw new Error('The previous receiver used a webhook; restore its settings explicitly.');
    const backup = readJson(join(root, 'config-before-convex.json'), undefined);
    if (!backup) throw new Error('Previous watcher configuration is missing.');
    await telegram('deleteWebhook', { drop_pending_updates: false });
    saveJson(join(root, 'config.json'), backup);
    console.log('Previous local pairing restored. Start one local polling relay and then the watcher.');
  } else throw new Error('Use configure, import, activate, webhook, or rollback.');
} catch (error) {
  console.error(error instanceof Error && !/https?:|Bearer|bot[0-9]/.test(error.message) ? error.message : 'Setup failed.');
  process.exitCode = 1;
}
