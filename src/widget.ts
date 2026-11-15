import { deflateSync } from 'node:zlib';
import type { RawEvent } from './protocol.js';

export type WidgetStatus = { session: string; state: string; event: string; detail: string; at: string };
export function utf8Clip(value: string, bytes: number) {
  let text = '';
  for (const char of value.replace(/[\u0000-\u001f\u007f]/g, ' ')) { if (Buffer.byteLength(text + char) > bytes) break; text += char; }
  return text;
}

/** A native Telegram message widget: no libraries, network calls, or agent-control buttons. */
export const WIDGET_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui;color:var(--tg-theme-text-color);margin:16px;line-height:1.4}
header{display:flex;justify-content:space-between;align-items:center;gap:12px}strong{font-size:15px}
.hint{color:var(--tg-theme-hint-color);font-size:13px}h1{font-size:22px;font-weight:600;margin:14px 0 4px}
p{margin:6px 0;overflow-wrap:anywhere}#detail{font-family:monospace;font-size:13px;max-height:76px;overflow:hidden;white-space:pre-wrap}
button{margin-top:10px;min-height:44px;width:100%}#more{margin-top:8px;border-top:1px solid var(--tg-theme-section-separator-color);padding-top:8px}
</style></head><body><header><strong>AethraLive</strong><span class="hint" id="agent">Agent</span></header>
<h1 id="state">Waiting for activity</h1><p id="detail">Session data will appear here.</p>
<p class="hint" id="device"></p><button id="toggle" aria-expanded="false">Show session details</button>
<section id="more" hidden><p class="hint">Session</p><p id="session"></p><p class="hint">Agent</p><p id="event"></p><p class="hint" id="at"></p></section>
<script>(function(){var W=window.TelegramWidget;if(!W)return;function draw(){var d={};try{d=JSON.parse(W.chatData||'{}')}catch(e){}['state','detail','session','event','device'].forEach(function(k){document.getElementById(k).textContent=d[k]||'Not available'});document.getElementById('agent').textContent=d.event||'Agent';document.getElementById('at').textContent=d.at?'Observed '+d.at:'No observation time';}document.getElementById('toggle').addEventListener('click',function(){var panel=document.getElementById('more');panel.hidden=!panel.hidden;this.textContent=panel.hidden?'Show session details':'Hide session details';this.setAttribute('aria-expanded',String(!panel.hidden));});W.onEvent('chatDataChanged',draw);draw();})();</script></body></html>`;

export function widgetSize(html = WIDGET_HTML) { return { html: Buffer.byteLength(html), compressed: deflateSync(html, { level: 9 }).length }; }
export function widgetData(status: WidgetStatus, device: string) {
  const data = JSON.stringify({ ...status, device: utf8Clip(device, 100) });
  if (Buffer.byteLength(data) > 1024) throw new Error('Widget state exceeds Telegram byte limit.');
  return data;
}
export function statusFor(event: RawEvent): WidgetStatus | undefined {
  const states: Record<string, string> = {
    'aethralive.watching': 'Watching session', 'aethralive.capture-gap': 'Connection interrupted',
    'session.execution.started': 'Running', 'session.execution.succeeded': 'Completed',
    'session.execution.failed': 'Failed', 'session.execution.interrupted': 'Interrupted',
    'session.idle': 'Idle', 'session.reasoning.started': 'Reasoning', 'session.text.started': 'Writing',
    'session.tool.input.started': 'Preparing tool', 'session.tool.called': 'Running tool',
    'session.tool.success': 'Tool completed', 'session.tool.failed': 'Tool failed',
    'permission.asked': 'Waiting for permission', 'permission.replied': 'Permission answered',
    'session.retry.scheduled': 'Retry scheduled', 'session.shell.started': 'Shell running', 'session.shell.ended': 'Shell ended',
  };
  const state = states[event.type], data = event.data ?? {};
  if (!state || typeof data.sessionID !== 'string') return;
  const input = data.input as Record<string, unknown> | undefined;
  const detail = [data.name, input?.command, input?.filePath, data.action].find(v => typeof v === 'string') ?? event.type;
  const timestamp = typeof event.created === 'number' ? event.created : undefined;
  const date = timestamp === undefined ? undefined : new Date(timestamp);
  return { session: utf8Clip(data.sessionID, 120), state, event: utf8Clip(event.type, 100),
    detail: utf8Clip(String(detail), 160), at: date && !Number.isNaN(date.valueOf()) ? date.toISOString() : '' };
}
