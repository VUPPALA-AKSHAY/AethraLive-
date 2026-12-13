import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Live Screen Share via VDO.Ninja. The laptop opens the host link (screen
// publisher); the phone opens the watch link (viewer). Nothing is installed —
// vdo.ninja is a browser WebRTC service. The stream id is the access key.

export type LiveConfig = { adminUserId?: string; streamId: string; hostUrl: string; viewUrl: string };
export type LiveReply = { reply: string; buttons: Array<Array<{ text: string; data?: string; url?: string }>> };

export type CaptureTarget = { kind: 'window'; title: string } | { kind: 'screen' };
export type CaptureLaunch = { launched: boolean; target: string; browser?: string; error?: string; already?: boolean };

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function generateStreamId(): string {
  const bytes = randomBytes(24);
  return Array.from(bytes, byte => ALPHABET[byte % ALPHABET.length]).join('');
}

// Resolves ADMIN_USER_ID and VDO_STREAM_ID from the environment, falling back
// to (and persisting) a home-directory file so both values stay consistent
// across restarts even when the variables are unset. Explicit environment
// values always win and are written back, so a later `npx aethralive` without
// .env loading keeps the same admin id and stream id.
export function resolveLiveConfig(home: string): LiveConfig {
  const path = join(home, 'live.json');
  let saved: { streamId?: string; adminUserId?: string } = {};
  try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { /* First use. */ }
  let streamId = process.env.VDO_STREAM_ID?.trim() || saved.streamId || '';
  if (!/^[\w-]{16,64}$/.test(streamId)) {
    streamId = generateStreamId();
  }
  const adminUserId = process.env.ADMIN_USER_ID?.trim() || saved.adminUserId || undefined;
  if (streamId !== saved.streamId || adminUserId !== saved.adminUserId) {
    try { writeFileSync(path, JSON.stringify({ streamId, adminUserId }), 'utf8'); } catch { /* Read-only home: values regenerate per process. */ }
  }
  return {
    adminUserId,
    streamId,
    hostUrl: `https://vdo.ninja/?push=${streamId}&screenshare&sharp&autostart&easyexit`,
    viewUrl: `https://vdo.ninja/?view=${streamId}&autoview`,
  };
}

// Which capture source the auto-started browser should pick without showing
// Chrome's media picker. Defaults to the editor window in which the agent
// usually runs; VDO_CAPTURE_WINDOW overrides the title, VDO_CAPTURE_SCREEN=1
// captures the entire primary screen instead.
export function captureTarget(env: NodeJS.ProcessEnv = process.env): CaptureTarget {
  const screen = (env.VDO_CAPTURE_SCREEN ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'screen', 'entire'].includes(screen)) return { kind: 'screen' };
  return { kind: 'window', title: env.VDO_CAPTURE_WINDOW?.trim() || 'Visual Studio Code' };
}

// Chrome/Edge only honour --auto-select-*-capture-source on a freshly started
// process, so the capture window gets its own profile directory. The flags make
// the browser skip the screen picker and attach directly to the target window.
export function captureBrowserArgs(url: string, profile: string, target: CaptureTarget): string[] {
  const args = [
    `--app=${url}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--auto-accept-camera-and-microphone-capture',
  ];
  if (target.kind === 'screen') args.push('--auto-select-desktop-capture-source=Entire screen');
  else args.push(`--auto-select-window-capture-source-by-title=${target.title}`);
  return args;
}

function browserCandidates(): string[] {
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    return [
      ...roots.map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map(root => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
}

export function findCaptureBrowser(): string | null {
  for (const candidate of browserCandidates()) if (existsSync(candidate)) return candidate;
  return null;
}

function targetLabel(target: CaptureTarget) {
  return target.kind === 'screen' ? 'Entire screen' : `Window “${target.title}”`;
}

let lastLaunch = 0;
let capture: { child: import('node:child_process').ChildProcess } | null = null;

function killTree(child: import('node:child_process').ChildProcess) {
  try { child.kill(); } catch { /* Already gone. */ }
  // Chrome spawns helper processes; kill the whole tree so no sharing survives.
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      killer.unref();
    } catch { /* Best effort. */ }
  }
}

export function captureRunning(): boolean {
  return capture !== null && capture.child.exitCode === null;
}

// Stops the live share by closing the capture window, which disconnects the
// publisher immediately. Returns whether a capture was actually running.
export function stopHostCapture(): boolean {
  if (!capture) return false;
  const child = capture.child;
  capture = null; lastLaunch = 0;
  killTree(child);
  return true;
}

// Opens the broadcaster window on the laptop without any picker: Chrome starts
// with the stream URL and auto-selects the requested window or screen.
export function launchHostCapture(home: string, config: LiveConfig, env: NodeJS.ProcessEnv = process.env, now = Date.now()): CaptureLaunch {
  const target = captureTarget(env);
  const label = targetLabel(target);
  if (captureRunning()) return { launched: true, already: true, target: label };
  const browser = findCaptureBrowser();
  if (!browser) return { launched: false, target: label, error: 'No Chrome or Edge installation was found.' };
  // Tapping /live twice should focus the existing stream, not spawn windows.
  if (now - lastLaunch < 10000) return { launched: true, target: label, browser };
  try {
    const child = spawn(browser, captureBrowserArgs(config.hostUrl, join(home, 'capture-profile'), target), { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    capture = { child };
    child.once('exit', () => { if (capture?.child === child) { capture = null; lastLaunch = 0; } });
    lastLaunch = now;
    return { launched: true, target: label, browser };
  } catch (error) {
    return { launched: false, target: label, browser, error: error instanceof Error ? error.message : 'The capture window could not be opened.' };
  }
}

// `/live` answers with a watch-link URL button. Strictly admin-only: when
// ADMIN_USER_ID is set, only that Telegram id gets the link; when unset, the
// paired device owner (the only requester that can reach this device) does.
export function handleLive(requesterUserId: string | undefined, config: LiveConfig, launch?: CaptureLaunch): LiveReply {
  if (config.adminUserId && requesterUserId !== config.adminUserId) {
    return { reply: 'This command is restricted to the AethraLive admin.', buttons: [] };
  }
  const capture = launch
    ? launch.launched
      ? launch.already
        ? `\n<i>Capture window is already open: ${launch.target}.</i>`
        : `\n<i>Capture window opened on the laptop: ${launch.target}. Screensharing starts automatically.</i>`
      : `\n<i>Open the host URL on the laptop (${launch.error ?? 'capture window unavailable'}).</i>`
    : '';
  return {
    reply: `<b>LIVE SCREEN SHARE</b>\n<blockquote>Tap below to watch the laptop screen live.\nTap ${'End Live'} (or close the capture window) to cut the share.</blockquote><i>The stream id is the access key. Share it with nobody.</i>${capture}`,
    buttons: [[{ text: 'Watch Live Screen', url: config.viewUrl }], [{ text: 'End Live', data: '/live off' }, { text: 'Menu', data: '/menu' }]],
  };
}

// Printed on watcher startup so the host link is always at hand.
export function liveStartupLine(config: LiveConfig): string {
  const adminNote = config.adminUserId ? '' : '\nADMIN_USER_ID is not set; /live answers the paired owner only.';
  return `Live screen share is ready.\nHost URL (open on the laptop, share the screen):\n${config.hostUrl}\nStream id: ${config.streamId}\nTap /live in Telegram to open the capture window automatically.${adminNote}`;
}
