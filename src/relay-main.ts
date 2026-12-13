#!/usr/bin/env node
import { Store } from './store.js';
import { Telegram } from './telegram.js';
import { createRelay } from './relay.js';
import { setTimeout as delay } from 'node:timers/promises';

async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('Set TELEGRAM_BOT_TOKEN on the relay. See .env.example.');
  const mode = process.env.TELEGRAM_MODE ?? 'polling';
  if (!['polling', 'webhook'].includes(mode)) throw new Error('TELEGRAM_MODE must be polling or webhook.');
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (mode === 'webhook' && (!webhookSecret || !/^[A-Za-z0-9_-]{32,256}$/.test(webhookSecret))) throw new Error('Webhook mode requires TELEGRAM_WEBHOOK_SECRET (32–256 URL-safe characters).');
  const telegram = new Telegram(token);
  const me = await telegram.call('getMe', {});
  const store = new Store(process.env.AETHRALIVE_DB ?? './data/pairing.sqlite');
  const relay = createRelay(store, telegram, me.username, mode === 'webhook' ? webhookSecret : undefined, process.env.AETHRALIVE_WIDGETS !== 'false');
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.AETHRALIVE_HOST ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => { relay.server.once('error', reject); relay.server.listen(port, host, resolve); });
  console.log(`AethraLive relay listening on ${host}:${port} (${mode}).`);
  const abort = new AbortController();
  const stop = () => { abort.abort(); relay.server.close(); relay.server.closeIdleConnections(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  if (mode === 'polling') {
    const webhook = await telegram.call('getWebhookInfo', {});
    if (webhook.url) { stop(); throw new Error('This bot already has a webhook. Remove it explicitly before using polling mode.'); }
    while (!abort.signal.aborted) {
      try {
        const offset = Number(store.setting('telegram-offset') ?? 0);
        const updates = await telegram.call('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        for (const update of updates) {
          if (abort.signal.aborted) break;
          await relay.update(update);
          store.setSetting('telegram-offset', String(update.update_id + 1));
        }
      } catch { if (!abort.signal.aborted) { console.error('Telegram update connection unavailable; retrying.'); await delay(2000, undefined, { signal: abort.signal }).catch(() => {}); } }
    }
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Relay failed.'); process.exitCode = 1; });
