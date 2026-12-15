export const MCP_LEASE_MS = 120_000;
export function validHandoff(body: any): body is { action: 'arm' | 'clear' | 'park' | 'claim'; key?: string; name?: string } {
  if (body?.action === 'clear' || body?.action === 'park') return !body.key && !body.name;
  if (typeof body?.key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.key)) return false;
  return body.action === 'arm' ? !body.name : body.action === 'claim' && typeof body.name === 'string' && !!body.name.trim() && body.name.length <= 100;
}
export const resumeCommand = /^\/(continue|contiune|conutine|resume)(?:@\w+)?$/i;
export const resumeWaiting = 'Waiting for the agent in this project. Telegram will resume when it connects within the next 10 minutes. Send /pause to cancel.';
export const mcpParked = 'Updates are paused. Open this project in an agent connected to AethraLive MCP, then send /continue.';
export const mcpEnded = 'Your previous Telegram bridge ended. In the project you want to control, ask your current agent to connect AethraLive to Telegram, then open its private link and tap Start.';
export const mcpStarting = 'Telegram approved. Connecting to your coding agent automatically. Wait for the ready message before sending a task. Keep your coding app open.';
export const mcpReconnecting = 'Reconnecting to your coding agent. Keep the app open. If it closed, ask it to reconnect AethraLive. Your message was not queued.';
// Twelve random base32 characters (60 bits); visually ambiguous characters omitted.
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export function pairingCode(bytes: Uint8Array): string {
  if (bytes.length < 12) throw new Error('Pairing code requires 12 random bytes.');
  return 'AL-' + Array.from(bytes.subarray(0, 12), b => alphabet[b & 31]).join('').match(/.{4}/g)!.join('-');
}
export function normalizeCode(value: string): string | undefined {
  const compact = value.trim().toUpperCase().replace(/[\s-]/g, '');
  return /^AL[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(compact) ? compact : undefined;
}
export function pairingInput(text: string): { token?: string; code?: string } | undefined {
  const match = /^\/(?:start|pair)(?:@\w+)?\s+(.+)$/i.exec(text.trim());
  const value = match?.[1] ?? text.trim();
  const code = normalizeCode(value);
  if (code) return { code };
  if (/^[A-Za-z0-9_-]{43}$/.test(value)) return { token: value };
}
export const pairingHelp = 'With the AethraLive MCP server, ask your agent to set up Telegram and open the private link. Or run on your laptop:\nnpx aethralive --agent codex\nChoose codex, claude, antigravity or opencode. Send the AL- code printed there directly into this chat, or scan the QR and tap Start. Keep the terminal running. Never share your pairing code.';
