/** Agent-neutral presentation contract. Native envelopes stay in the local journal. */
export type Activity = { agent: string; session: string; kind: 'text' | 'thought' | 'tool' | 'status' | 'notice'; id: string; phase?: 'start' | 'delta' | 'end'; text?: string; title?: string; input?: string; state?: string; root?: boolean };
const string = (v: unknown) => typeof v === 'string' ? v : '';
export function readable(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(readable).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return value == null ? '' : String(value);
  const obj = value as Record<string, unknown>;
  for (const field of ['text', 'output', 'message', 'content', 'diff', 'patch']) if (obj[field] !== undefined) return readable(obj[field]);
  return Object.entries(obj).filter(([key]) => !['native', 'metadata', 'sessionID', 'assistantMessageID', 'type'].includes(key)).map(([key, item]) => `${key}: ${readable(item)}`).join('\n');
}
export function openCodeActivity(raw: { type: string; data?: Record<string, unknown> }): Activity | undefined {
  const d = raw.data ?? {}, session = string(d.sessionID);
  if (!session) return;
  const a: Activity = { agent: 'OpenCode', session, kind: 'notice', id: string(d.id) || string(d.assistantMessageID) || raw.type };
  const type = raw.type;
  if (/^session\.(text|reasoning)\.(started|delta|ended)$/.test(type)) {
    const thought = type.includes('reasoning');
    return { ...a, kind: thought ? 'thought' : 'text', id: `${thought ? 'thought' : 'text'}:${d.assistantMessageID ?? ''}:${d.ordinal ?? 0}`, phase: type.endsWith('started') ? 'start' : type.endsWith('delta') ? 'delta' : 'end', text: string(d.delta ?? d.text) };
  }
  if (type.startsWith('session.tool.')) {
    if (type.includes('input.delta') || type.includes('input.ended') || type.endsWith('progress')) return;
    if (string(d.name) === 'question' && d.input && typeof d.input === 'object') {
      const questions = (d.input as Record<string, unknown>).questions;
      if (Array.isArray(questions)) return { ...a, kind: 'tool', title: 'Questions', state: type.endsWith('success') ? 'Completed' : type.endsWith('failed') ? 'Failed' : 'Running', input: questions.map(q => {
        if (!q || typeof q !== 'object') return readable(q);
        const choices = Array.isArray(q.options) ? q.options.map((option: any, i: number) => `${i + 1}. ${string(option.label) || readable(option)}${option.description ? ` — ${string(option.description)}` : ''}`).join('\n') : '';
        return [string(q.question), choices].filter(Boolean).join('\n');
      }).join('\n\n'), text: type.endsWith('success') ? readable(d.content) : 'Use /questions to answer in this chat.' };
    }
    return { ...a, kind: 'tool', title: string(d.name), input: d.input === undefined ? undefined : readable(d.input), text: type.endsWith('success') ? readable(d.content) : type.endsWith('failed') ? readable(d.error) : undefined, state: type.endsWith('success') ? 'Completed' : type.endsWith('failed') ? 'Failed' : type.endsWith('called') ? 'Running' : 'Preparing' };
  }
  const status = d.status as Record<string, unknown> | undefined;
  const states: Record<string, string> = { 'session.execution.started': 'Running', 'session.execution.succeeded': 'Completed', 'session.execution.failed': 'Failed', 'session.execution.interrupted': 'Stopped', 'session.idle': 'Idle', 'session.deleted': 'Offline', 'permission.asked': 'Waiting for permission', 'permission.replied': 'Running', 'session.retry.scheduled': 'Retrying', 'aethralive.watching': 'Connected', 'aethralive.capture-gap': 'Offline' };
  const state = type === 'session.status' ? ({ busy: 'Running', idle: 'Idle', retry: 'Retrying' }[String(status?.type)]) : states[type];
  if (state) return { ...a, kind: 'status', state, text: type === 'permission.asked' ? [d.action, readable(d.resources)].filter(Boolean).join('\n') : undefined };
  if (type === 'session.shell.started' || type === 'session.shell.ended') {
    const shell = d.shell as Record<string, unknown> | undefined;
    const failed = shell?.status === 'timeout' || shell?.status === 'killed' || (typeof shell?.exit === 'number' && shell.exit !== 0);
    return { ...a, kind: 'tool', id: 'shell:' + (shell?.id ?? a.id), title: 'Terminal', input: string(shell?.command) || undefined,
      text: readable(d.output), state: type.endsWith('started') ? 'Running' : failed ? 'Failed' : 'Completed' };
  }
  if (type === 'session.step.failed') return { ...a, kind: 'notice', title: 'Error', text: readable(d.error) };
  if (type === 'session.skill.activated' || type === 'session.instructions.updated') return { ...a, kind: 'notice', title: type.includes('skill') ? 'Skill loaded' : 'Instructions updated', text: string(d.name) };
}
export function activityFor(raw: { type: string; activity?: Activity; data?: Record<string, unknown> }): Activity | undefined { return raw.activity ?? openCodeActivity(raw); }
export function isInterrupted(a: Activity | undefined) { return a?.kind === 'status' && ['Stopped', 'Offline'].includes(a.state ?? ''); }
