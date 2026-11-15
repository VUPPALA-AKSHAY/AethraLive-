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
export const pairingHelp = 'Open OpenCode, then run on your laptop:\nnpx aethralive\nSend the AL- code printed there directly into this chat, or scan the QR and tap Start. Keep the terminal running. Never share your pairing code.';
