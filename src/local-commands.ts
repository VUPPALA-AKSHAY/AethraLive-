import { commandMenu, disconnectedMenu, inlineKeyboard, openSearch, replyMarkup, searchMarkup, searchPrompt, validPresence, type ControlId, type Discovery } from './catalog.js';
import { HttpError, secret, type Device, type Store } from './store.js';
import type { TelegramApi } from './telegram.js';
import { mcpStarting, mcpReconnecting, mcpParked, resumeWaiting, resumeCommand, mcpEnded } from './pairing.js';

type Online = Device & Discovery & { agent: string; controls: boolean; features: ControlId[]; seen: number };
type Job = { id: string; device: string; agent: string; created: number; text?: string; message?: number };

/** Local polling/webhook relay. Keep prompt bodies in memory only. A claimed
 * job retains just its return address until the watcher posts a result. */
export class LocalCommands {
  private online = new Map<string, Online>();
  private jobs = new Map<string, Job>();
  private menus = new Map<string, string>();
  private updatingMenus = new Set<string>();
  constructor(private store: Store, private telegram: TelegramApi) {}
  mcpStatus(user: string) {
    const id = this.store.selectedMcp(user);
    if (!id) {
      if (this.parked(user)) return mcpParked;
      const rows = this.store.db.prepare('SELECT leaseUntil, revoked FROM devices WHERE user=? AND chat=?').all(user, user);
      if (rows.some(d => d.leaseUntil !== null) &&
          !rows.some(d => !d.revoked && (d.leaseUntil === null || Number(d.leaseUntil) > Date.now()))) return mcpEnded;
      return;
    }
    const device = this.devices(user).find(d => d.id === id);
    return device ? 'Connected. Send a task or open /menu.' : this.store.epoch(id) === undefined ? mcpStarting : mcpReconnecting;
  }
  private devices(user: string) {
    const now = Date.now();
    for (const [id, d] of this.online) if (now - d.seen > 120000) this.online.delete(id);
    for (const [id, job] of this.jobs) if (now - job.created > 600000) this.jobs.delete(id);
    return [...this.online.values()].filter(d => now - d.seen <= 20000 && d.user === user && d.chat === user &&
      this.store.db.prepare('SELECT 1 FROM devices WHERE id=? AND revoked=0 AND (leaseUntil IS NULL OR leaseUntil>?)').get(d.id, now));
  }
  private parked(user: string) {
    const id = this.store.setting('device:' + user);
    return id && this.store.db.prepare('SELECT 1 FROM devices WHERE id=? AND user=? AND revoked=0 AND handoffHash IS NOT NULL AND leaseUntil<=?').get(id, user, Date.now());
  }
  private selected(user: string, devices: Online[]) {
    const id = this.store.setting('device:' + user);
    const valid = id && this.store.db.prepare('SELECT 1 FROM devices WHERE id=? AND revoked=0 AND (leaseUntil IS NULL OR leaseUntil>?)').get(id, Date.now());
    if (!valid && this.parked(user)) return;
    return valid ? devices.find(d => d.id === id) : devices.length === 1 ? devices[0] : undefined;
  }
  private async syncMenu(user: string) {
    // Telegram applies writes in completion order. Only one writer per chat
    // may be in flight, and it must check the latest selection after each send.
    if (this.updatingMenus.has(user)) return;
    this.updatingMenus.add(user);
    try {
      for (;;) {
        const target = this.selected(user, this.devices(user));
        const commands = commandMenu(target?.features ?? [], false, target);
        const key = JSON.stringify(commands);
        if (this.menus.get(user) === key) return;
        await this.telegram.call('setMyCommands', { scope: { type: 'chat', chat_id: user }, commands }, AbortSignal.timeout(5000));
        this.menus.set(user, key);
      }
    } catch { this.menus.delete(user); }
    finally { this.updatingMenus.delete(user); }
  }
  private firstDelivery(user: string, updateId: number) {
    return Boolean(this.store.db.prepare('INSERT OR IGNORE INTO receipts(device,operation,fingerprint) VALUES(?,?,?)')
      .run('telegram:' + user, String(updateId), 'received').changes);
  }
  async enqueue(user: string, text: string, updateId: unknown, message?: number) {
    if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId) || !text || text.length > 4000) return;
    const devices = this.devices(user);
    const send = (text: string) => this.telegram.call('sendMessage', { chat_id: user, text });
    if (text === '/devices') {
      await send(devices.map(d => d.name + ' · ' + d.agent + '\n/use ' + d.id).join('\n') || this.mcpStatus(user) || 'No active devices.');
      return;
    }
    if (text.startsWith('/use ')) {
      const device = devices.find(d => d.id === text.slice(5).trim());
      if (!device) { await send('Choose an active laptop with /devices.'); return; }
      this.store.setSetting('device:' + user, device.id);
      void this.syncMenu(user);
      await send('Selected ' + device.name + ' · ' + device.agent);
      return;
    }
    const d = this.selected(user, devices);
    if (!d && (resumeCommand.test(text) || text === '/pause')) {
      const resume = resumeCommand.test(text);
      const id = this.store.setting('device:' + user);
      if (id && this.store.db.prepare('UPDATE devices SET resumeRequested=? WHERE id=? AND user=? AND chat=? AND revoked=0 AND handoffHash IS NOT NULL')
        .run(resume ? Date.now() : null, id, user, user).changes) {
        await send(resume ? resumeWaiting : mcpParked);
        return;
      }
    }
    const previous = this.online.get(this.store.selectedMcp(user) ?? '');
    if ((d || previous) && openSearch(text)) {
      if (!this.firstDelivery(user, updateId)) return;
      await this.telegram.call('sendMessage', { chat_id: user, text: searchPrompt, reply_markup: searchMarkup });
      return;
    }
    if (!d) {
      const menu = previous && disconnectedMenu(text, previous.features, false, previous);
      await send(menu ?? this.mcpStatus(user) ?? (devices.length ? 'Choose a laptop with /devices.' : 'Start the watcher on your paired laptop.'));
      return;
    }
    if (text.startsWith('/') && !d.controls) { await send('This watcher does not support commands.'); return; }
    if ([...this.jobs.values()].filter(job => job.device === d.id && job.text).length >= 10) { await send('Queue full. Try again later.'); return; }
    // Record the update before returning so Telegram retries cannot run a task twice.
    if (!this.firstDelivery(user, updateId)) return;
    const id = secret();
    this.jobs.set(id, { id, device: d.id, agent: d.agent, created: Date.now(), text, message });
  }
  async poll(device: Device, body: unknown) {
    if (!validPresence(body)) throw new HttpError(400, 'Invalid agent or session.');
    if (body.epoch !== undefined && body.epoch < (this.store.epoch(device.id) ?? 0)) return {};
    this.store.renewLease(device.id);
    const features = (body.features ?? []).filter(id => id !== 'screen');
    this.online.set(device.id, { ...device, agent: body.agent, controls: !!body.controls, features,
      desktop: body.desktop, slash: body.slash, seen: Date.now() });
    if (body.features && !this.updatingMenus.has(device.user)) void this.syncMenu(device.user);
    else this.devices(device.user); // Also expire stale jobs while a menu update is in flight.
    if (body.heartbeatOnly) return {};
    const pending = this.store.db.prepare('SELECT resumeRequested FROM devices WHERE id=? AND handoffHash IS NOT NULL AND revoked=0 AND resumeRequested IS NOT NULL').get(device.id);
    if (pending) {
      this.store.db.prepare('UPDATE devices SET resumeRequested=NULL WHERE id=?').run(device.id);
      if (Number(pending.resumeRequested) >= Date.now() - 600000) {
        const id = secret();
        this.jobs.set(id, { id, device: device.id, agent: body.agent, created: Date.now() });
        return { id, text: '/continue', user: device.user };
      }
    }
    const job = [...this.jobs.values()].find(job => job.device === device.id && job.text);
    if (!job) return {};
    if (job.agent !== body.agent) {
      this.jobs.delete(job.id);
      await this.telegram.call('sendMessage', { chat_id: device.chat, text: 'Agent changed. Check /status and resend the skipped task.' });
      return {};
    }
    const text = job.text;
    delete job.text;
    return { id: job.id, text, user: device.user };
  }
  async result(device: Device, body: any) {
    const job = this.jobs.get(body?.id);
    if (!job || job.device !== device.id || job.text !== undefined) throw new HttpError(404, 'Unknown command.');
    const buttons = inlineKeyboard(body.buttons);
    if (buttons === null || typeof body.ok !== 'boolean' || (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > 4600))) throw new HttpError(400, 'Invalid command result.');
    this.jobs.delete(job.id);
    if (!body.ok || body.text) {
      const payload = { chat_id: device.chat, text: body.text || 'Task failed. Check /status.',
        ...(body.format === 'html' ? { parse_mode: 'HTML' } : {}), reply_markup: replyMarkup(buttons) };
      if (job.message === undefined) await this.telegram.call('sendMessage', payload);
      else await this.telegram.call('editMessageText', { ...payload, message_id: job.message });
    }
    return { ok: true };
  }
}
