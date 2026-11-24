import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Live Screen Share via VDO.Ninja. The laptop opens the host link (screen
// publisher); the phone opens the watch link (viewer). Nothing is installed —
// vdo.ninja is a browser WebRTC service. The stream id is the access key.

export type LiveConfig = { adminUserId?: string; streamId: string; hostUrl: string; viewUrl: string };
export type LiveReply = { reply: string; buttons: Array<Array<{ text: string; data?: string; url?: string }>> };

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function generateStreamId(): string {
  const bytes = randomBytes(24);
  return Array.from(bytes, byte => ALPHABET[byte % ALPHABET.length]).join('');
}

// Resolves ADMIN_USER_ID and VDO_STREAM_ID from the environment, falling back
// to (and persisting) a home-directory file so the stream id stays consistent
// across restarts even when the variables are unset.
export function resolveLiveConfig(home: string): LiveConfig {
  const path = join(home, 'live.json');
  let saved: { streamId?: string } = {};
  try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { /* First use. */ }
  let streamId = process.env.VDO_STREAM_ID?.trim() || saved.streamId || '';
  if (!/^[\w-]{16,64}$/.test(streamId)) {
    streamId = generateStreamId();
    try { writeFileSync(path, JSON.stringify({ streamId }), 'utf8'); } catch { /* Read-only home: the id regenerates per process. */ }
  }
  const adminUserId = process.env.ADMIN_USER_ID?.trim() || undefined;
  return {
    adminUserId,
    streamId,
    hostUrl: `https://vdo.ninja/?push=${streamId}&screenshare&sharp&autostart`,
    viewUrl: `https://vdo.ninja/?view=${streamId}&autoview`,
  };
}

// `/live` answers with a watch-link URL button. Strictly admin-only: when
// ADMIN_USER_ID is set, only that Telegram id gets the link; when unset, the
// paired device owner (the only requester that can reach this device) does.
export function handleLive(requesterUserId: string | undefined, config: LiveConfig): LiveReply {
  if (config.adminUserId && requesterUserId !== config.adminUserId) {
    return { reply: 'This command is restricted to the AethraLive admin.', buttons: [] };
  }
  return {
    reply: '<b>LIVE SCREEN SHARE</b>\n<blockquote>Tap below to watch the laptop screen live.\nOn the laptop, open the host link printed in the aethralive terminal and share the screen when the browser asks.</blockquote>\n<i>The stream id is the access key. Share it with nobody.</i>',
    buttons: [[{ text: 'Watch Live Screen', url: config.viewUrl }], [{ text: 'Menu', data: '/menu' }]],
  };
}

// Printed on watcher startup so the host link is always at hand.
export function liveStartupLine(config: LiveConfig): string {
  const adminNote = config.adminUserId ? '' : '\nADMIN_USER_ID is not set; /live answers the paired owner only.';
  return `Live screen share is ready.\nHost URL (open on the laptop, share the screen):\n${config.hostUrl}\nStream id: ${config.streamId}${adminNote}`;
}
