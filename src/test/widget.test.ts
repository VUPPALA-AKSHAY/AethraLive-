import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createContext, runInContext } from 'node:vm';
import { WIDGET_HTML, widgetSize, widgetData, statusFor } from '../widget.js';
import { render } from '../protocol.js';
import { Store } from '../store.js';
import { createRelay } from '../relay.js';
import { TelegramError } from '../telegram.js';

test('widget code and state fit Telegram byte limits, including Unicode and escaped input', () => {
  const size = widgetSize();
  assert.ok(size.html <= 32768); assert.ok(size.compressed <= 4096);
  const event = { type: 'session.tool.called', created: 1000, data: { sessionID: 'session', input: { command: '\n"🚀'.repeat(5000) } } };
  const status = statusFor(event)!;
  assert.ok(Buffer.byteLength(widgetData(status, '"'.repeat(100))) <= 1024);
  assert.deepEqual(statusFor(event), statusFor(event), 'replay must generate identical widget operations');
  assert.equal(statusFor({ type: 'session.execution.started', data: { sessionID: 'session' } })!.at, '');
  assert.equal(statusFor({ type: 'session.text.delta', data: { delta: 'token' } }), undefined);
});

test('widget draws untrusted content as text and its details toggle works locally', () => {
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { textContent: '', hidden: id === 'more', handlers: {} as Record<string, Function>,
      addEventListener(name: string, handler: Function) { this.handlers[name] = handler; },
      setAttribute(name: string, value: string) { (this as any)[name] = value; } });
    return elements.get(id);
  };
  const events = new Map<string, Function>();
  const W = { chatData: JSON.stringify({ state: 'Running tool', detail: '<script>untrusted()</script>', session: 'session', device: 'Laptop', event: 'session.tool.called', at: '2026-11-15T12:00:00.000Z' }),
    onEvent(name: string, handler: Function) { events.set(name, handler); } };
  const context = createContext({ window: { TelegramWidget: W }, document: { getElementById: element } });
  runInContext(/<script>([\s\S]*?)<\/script>/.exec(WIDGET_HTML)![1], context);
  assert.equal(element('detail').textContent, '<script>untrusted()</script>');
  element('toggle').handlers.click.call(element('toggle'));
  assert.equal(element('more').hidden, false);
  assert.equal(element('toggle')['aria-expanded'], 'true');
  W.chatData = JSON.stringify({ state: 'Completed' }); events.get('chatDataChanged')!();
  assert.equal(element('state').textContent, 'Completed');
});

test('status cards supplement original activity and edit isolated per-device widgets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-widget-'));
  const store = new Store(join(directory, 'pairing.sqlite'));
  const calls: { method: string; data: any }[] = [];
  const relay = createRelay(store, { async call(method, data) { calls.push({ method, data }); return { message_id: calls.length }; } }, 'AethraLiveBot');
  try {
    const pair = (chat: string) => { const p = store.createPair('Laptop'); store.pair(p.token, chat, chat); return store.authenticate(p.credential); };
    const a = pair('101'), b = pair('202');
    const started = render({ type: 'session.execution.started', created: 1000, data: { sessionID: 'session' } }, 0, {});
    assert.equal(started.actions[0].kind, 'status');
    assert.equal(started.actions.length, 1, 'internal lifecycle JSON must never be posted');
    for (const frame of started.actions) await relay.deliver(a, frame);
    const finished = render({ type: 'session.execution.succeeded', created: 2000, data: { sessionID: 'session' } }, 1, {});
    for (const frame of finished.actions) await relay.deliver(a, frame);
    for (const frame of started.actions) await relay.deliver(b, frame);
    assert.equal(calls.filter(c => c.method === 'sendWidget').length, 2);
    const edit = calls.find(c => c.method === 'editMessageWidgetData')!;
    assert.equal(edit.data.chat_id, '101');
    assert.equal(JSON.parse(edit.data.chat_data).state, 'Completed');
    assert.equal(edit.data.public_data, undefined);
  } finally { store.close(); if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true }); }
});

test('unsupported widgets do not stop the complete text stream', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aethralive-widget-'));
  const store = new Store(join(directory, 'pairing.sqlite'));
  const calls: string[] = [];
  const relay = createRelay(store, { async call(method) { calls.push(method); if (method === 'sendWidget') throw new TelegramError(404); return { message_id: calls.length }; } }, 'AethraLiveBot');
  try {
    const p = store.createPair('Laptop'); store.pair(p.token, '101', '101'); const device = store.authenticate(p.credential);
    for (let i = 0; i < 2; i++) {
      for (const frame of render({ type: 'session.execution.started', created: 1000, data: { sessionID: 'session' } }, i, {}).actions) await relay.deliver(device, frame);
    }
    assert.equal(calls.filter(m => m === 'sendWidget').length, 1);
    assert.equal(calls.filter(m => m === 'sendMessage').length, 1, 'one readable status card is created');
    assert.equal(calls.filter(m => m === 'editMessageText').length, 1, 'later state edits the same fallback card');
  } finally { store.close(); if (resolve(directory).startsWith(resolve(tmpdir()) + sep)) rmSync(directory, { recursive: true, force: true }); }
});
