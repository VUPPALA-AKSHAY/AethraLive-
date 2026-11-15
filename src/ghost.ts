import { execFile } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, saveJson } from './local.js';

export const EXPIRY_MS = 8 * 60 * 60 * 1000;

const SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347';
const LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936';
const SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20';
const STANDBYIDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da';
const HIBERNATEIDLE = '9d7815a6-7ee4-497e-8888-515a05f02364';

// Every touched setting is queried and saved (AC and DC) before anything changes,
// so a restore can always put back the exact original values.
const TARGETS = [
  { key: 'lid', group: SUB_BUTTONS, setting: LIDACTION },
  { key: 'standby', group: SUB_SLEEP, setting: STANDBYIDLE },
  { key: 'hibernate', group: SUB_SLEEP, setting: HIBERNATEIDLE },
] as const;

export type Indexes = { ac: number; dc: number };
export type GhostMarker = {
  home: string;
  scheme: string;
  saved: { lid: Indexes; standby: Indexes; hibernate: Indexes };
  created: number;
  expires: number;
  pid: number;
  instance: string;
};

export type Runner = (args: string[]) => Promise<{ stdout: string }>;

/** Runs powercfg. Windows only; every other platform reports unsupported without touching anything. */
export function systemRunner(): Runner {
  return args => new Promise((resolve, reject) => {
    execFile('powercfg', args, { windowsHide: true, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error) { error.message = stderr?.trim() || error.message; reject(error); return; }
      resolve({ stdout });
    });
  });
}

export const markerPath = (home: string) => join(home, 'ghost.json');
export const readMarker = (home: string) => readJson<GhostMarker | undefined>(markerPath(home), undefined);

const GUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
function schemeOf(output: string): string | undefined {
  // First GUID line of /getactivescheme, independent of the localized plan name.
  return GUID.exec(output)?.[0]?.toLowerCase();
}
function indexesOf(output: string): Indexes | undefined {
  // /q prints possible settings first, then "Current AC" and "Current DC" values last.
  // Taking the trailing two 0x values is locale-independent.
  const values = [...output.matchAll(/0x([0-9a-fA-F]+)/g)].map(m => Number.parseInt(m[1], 16));
  if (values.length < 2) return undefined;
  const [ac, dc] = values.slice(-2);
  return Number.isSafeInteger(ac) && Number.isSafeInteger(dc) ? { ac, dc } : undefined;
}

export async function readState(home: string, runner: Runner = systemRunner()) {
  const scheme = schemeOf((await runner(['/getactivescheme'])).stdout);
  if (!scheme) throw new Error('Could not identify the active power plan.');
  const saved = {} as GhostMarker['saved'];
  for (const target of TARGETS) {
    // LIDACTION and the sleep timers are hidden settings: /qh reveals them, /q may
    // print only the header. Try /qh first, fall back to /q, then refuse safely.
    let value: Indexes | undefined, lastError: unknown;
    for (const flag of ['/qh', '/q']) {
      try { value = indexesOf((await runner([flag, scheme, target.group, target.setting])).stdout); }
      catch (error) { lastError = error; }
      if (value) break;
    }
    if (!value) throw new Error(`Could not read the current ${target.key} setting; nothing was changed.${lastError instanceof Error ? ` (${lastError.message})` : ''}`);
    saved[target.key] = value;
  }
  return { scheme, saved };
}

async function setValues(runner: Runner, scheme: string, key: keyof GhostMarker['saved'], value: Indexes) {
  const target = TARGETS.find(t => t.key === key)!;
  await runner(['/setacvalueindex', scheme, target.group, target.setting, `0x${value.ac.toString(16).padStart(8, '0')}`]);
  await runner(['/setdcvalueindex', scheme, target.group, target.setting, `0x${value.dc.toString(16).padStart(8, '0')}`]);
}

async function activate(runner: Runner, scheme: string) {
  await runner(['/setactive', scheme]);
}

/** Restores the exact saved values from a marker. Shared by /ghost off and the recovery agent. */
export async function restore(marker: GhostMarker, runner: Runner = systemRunner()): Promise<string[]> {
  const problems: string[] = [];
  for (const key of Object.keys(marker.saved) as (keyof GhostMarker['saved'])[]) {
    try { await setValues(runner, marker.scheme, key, marker.saved[key]); }
    catch (error) { problems.push(`${key}: ${error instanceof Error ? error.message : error}`); }
  }
  try { await activate(runner, marker.scheme); }
  catch (error) { problems.push(`activate: ${error instanceof Error ? error.message : error}`); }
  return problems;
}

export const ghostOnText = (expires: number) =>
  `👻 Ghost Mode is ON. The laptop now stays awake when the lid is closed (plugged in or on battery).\nPower settings restore automatically on /ghost off, or at ${new Date(expires).toLocaleString()} even if this chat is unreachable.\n⚠️ Keep it on a hard surface with vents clear. Never in a bag or under a blanket while Ghost Mode is on — it can get hot.`;

export async function ghostOn(home: string, context: { pid: number; instance: string }, runner: Runner = systemRunner()): Promise<string> {
  if (process.platform !== 'win32') return 'Ghost Mode needs Windows power settings. This machine is not running Windows, so nothing was changed.';
  const existing = readMarker(home);
  if (existing && Date.now() < existing.expires) {
    return `Ghost Mode is already ON until ${new Date(existing.expires).toLocaleString()}.\nSend /ghost off to restore your original power settings.`;
  }
  const state = await readState(home, runner); // Fails before any change when a value is unreadable.
  const now = Date.now();
  const marker: GhostMarker = { home, scheme: state.scheme, saved: state.saved, created: now, expires: now + EXPIRY_MS, pid: context.pid, instance: context.instance };
  for (const key of Object.keys(state.saved) as (keyof GhostMarker['saved'])[]) await setValues(runner, state.scheme, key, { ac: 0, dc: 0 });
  await activate(runner, state.scheme);
  saveJson(markerPath(home), marker);
  return ghostOnText(marker.expires);
}

export async function ghostOff(home: string, runner: Runner = systemRunner()): Promise<string> {
  if (process.platform !== 'win32') return 'Ghost Mode needs Windows power settings. This machine is not running Windows.';
  const marker = readMarker(home);
  if (!marker) return 'Ghost Mode is already OFF.';
  const problems = await restore(marker, runner);
  if (existsMarker(home)) removeMarker(home);
  return problems.length
    ? `⚠️ Ghost Mode was turned off, but some settings could not be restored automatically:\n${problems.join('\n')}\nSet them in Control Panel → Power Options if they still look wrong.`
    : '👻 Ghost Mode is OFF. Your original power settings are restored — closing the lid behaves exactly like before.';
}

// Kept separate from readMarker so recovery code can delete without re-reading.
const existsMarker = (home: string) => existsSync(markerPath(home));
const removeMarker = (home: string) => unlinkSync(markerPath(home));

export async function ghostStatus(home: string): Promise<string> {
  const marker = readMarker(home);
  if (!marker) {
    return 'Ghost Mode is OFF.\n/ghost on — keep the laptop awake with the lid closed\n/ghost off — restore your original power settings';
  }
  const expired = Date.now() >= marker.expires;
  const lid = marker.saved.lid;
  return `Ghost Mode is ${expired ? 'EXPIRED (restoring automatically)' : 'ON'}.\nExpires: ${new Date(marker.expires).toLocaleString()}\nSaved originals: lid ${lid.ac}/${lid.dc}, sleep ${marker.saved.standby.ac}/${marker.saved.standby.dc}, hibernate ${marker.saved.hibernate.ac}/${marker.saved.hibernate.dc} (AC/DC)\n/ghost off restores them now.`;
}

/** Telegram entry point: "/ghost", "/ghost on|off|status". Ghost commands never reach the agent. */
export async function handleGhost(input: string, context: { home: string; pid: number; instance: string }): Promise<string> {
  const arg = input.trim().split(/\s+/).slice(1)[0]?.toLowerCase() ?? 'status';
  try {
    if (arg === 'on') return await ghostOn(context.home, context);
    if (arg === 'off') return await ghostOff(context.home);
    if (arg === 'status') return await ghostStatus(context.home);
    return 'Use /ghost on, /ghost off or /ghost status.';
  } catch (error) {
    return `Ghost Mode could not be changed. Nothing may have been modified.\n${error instanceof Error ? error.message : error}`;
  }
}
