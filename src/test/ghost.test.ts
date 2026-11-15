import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ghostOn, ghostOff, ghostStatus, handleGhost } from '../ghost.js';
import { installTasks, removeTasks, taskStatus, RECOVERY_TASK, CHECK_TASK } from '../ghost-tasks.js';
import { recoverOnce } from '../recovery-main.js';

const win = process.platform === 'win32';
const SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347';
const LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936';
const SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20';
const STANDBYIDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da';
const HIBERNATEIDLE = '9d7815a6-7ee4-497e-8888-515a05f02364';
const SCHEME = '381b4222-f694-41f0-9685-ff5bb260df2e';

type State = { [guid: string]: { ac: number; dc: number } };
function fakeRunner(power: State, failing?: string) {
  const hex = (value: number) => '0x' + value.toString(16).padStart(8, '0');
  return async (args: string[]) => {
    const [command, , , setting] = args;
    if (command === '/getactivescheme') return { stdout: `Power Scheme GUID: ${SCHEME}  (Balanced)\nPlanname auf Deutsch: Ausbalanciert\n` };
    if (command === '/q') {
      if (setting === failing) throw new Error('Access denied');
      const value = power[setting];
      // Decoy localized "possible settings" lines must not confuse the last-two parse.
      return { stdout: [
        `Power Scheme GUID: ${SCHEME}  (Balanced)`,
        `  Subgroup GUID: ${args[1]}`,
        `    Power Setting GUID: ${setting}`,
        '      Possible Setting Index: 0x00000000',
        '      Möglicher Einstellungsindex: 0x00000003',
        `      Current AC Power Setting Index: ${hex(value.ac)}`,
        `      Current DC Power Setting Index: ${hex(value.dc)}`,
      ].join('\n') };
    }
    if (command === '/setacvalueindex') { power[args[3]].ac = parseInt(args[4], 16); return { stdout: '' }; }
    if (command === '/setdcvalueindex') { power[args[3]].dc = parseInt(args[4], 16); return { stdout: '' }; }
    if (command === '/setactive') return { stdout: '' };
    throw new Error(`Unexpected command: ${command}`);
  };
}

function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-ghost-'));
  return { home, done: () => rmSync(home, { recursive: true, force: true }) };
}

test('ghost on saves originals, zeroes lid and sleep timers on AC and DC, and off restores them', { skip: !win }, async () => {
  const { home, done } = freshHome();
  const power: State = { [LIDACTION]: { ac: 1, dc: 2 }, [STANDBYIDLE]: { ac: 1800, dc: 600 }, [HIBERNATEIDLE]: { ac: 7200, dc: 0 } };
  const runner = fakeRunner(power);
  try {
    const on = await ghostOn(home, { pid: 1234, instance: 'i-1' }, runner);
    assert.match(on, /Ghost Mode is ON/);
    assert.match(on, /bag/i, 'heat warning must be included');
    assert.equal(power[LIDACTION].ac, 0); assert.equal(power[LIDACTION].dc, 0);
    assert.equal(power[STANDBYIDLE].ac, 0); assert.equal(power[STANDBYIDLE].dc, 0);
    assert.equal(power[HIBERNATEIDLE].ac, 0); assert.equal(power[HIBERNATEIDLE].dc, 0);
    const marker = JSON.parse(readFileSync(join(home, 'ghost.json'), 'utf8'));
    assert.equal(marker.saved.lid.ac, 1); assert.equal(marker.saved.lid.dc, 2);
    assert.equal(marker.saved.standby.ac, 1800); assert.equal(marker.saved.hibernate.dc, 0);
    assert.equal(marker.scheme, SCHEME);
    assert.ok(marker.expires > Date.now() + 7 * 3600_000 && marker.expires <= Date.now() + 8 * 3600_000 + 5000);
    const again = await ghostOn(home, { pid: 1234, instance: 'i-1' }, runner);
    assert.match(again, /already ON/);
    const off = await ghostOff(home, runner);
    assert.match(off, /Ghost Mode is OFF/);
    assert.equal(power[LIDACTION].ac, 1); assert.equal(power[LIDACTION].dc, 2);
    assert.equal(power[STANDBYIDLE].ac, 1800); assert.equal(power[STANDBYIDLE].dc, 600);
    assert.equal(power[HIBERNATEIDLE].ac, 7200); assert.equal(power[HIBERNATEIDLE].dc, 0);
    assert.equal(existsSync(join(home, 'ghost.json')), false);
    assert.match(await ghostOff(home, runner), /already OFF/);
  } finally { done(); }
});

test('ghost on refuses and changes nothing when an original value cannot be read', { skip: !win }, async () => {
  const { home, done } = freshHome();
  const power: State = { [LIDACTION]: { ac: 1, dc: 1 }, [STANDBYIDLE]: { ac: 1800, dc: 600 }, [HIBERNATEIDLE]: { ac: 0, dc: 0 } };
  const runner = fakeRunner(power, HIBERNATEIDLE);
  try {
    await assert.rejects(() => ghostOn(home, { pid: 1, instance: 'x' }, runner), /nothing was changed/);
    assert.equal(power[LIDACTION].ac, 1, 'lid must be untouched');
    assert.equal(power[STANDBYIDLE].ac, 1800, 'standby must be untouched');
    assert.equal(existsSync(join(home, 'ghost.json')), false);
  } finally { done(); }
});

test('ghost status reports state, expiry and a stale expiry marker', { skip: !win }, async () => {
  const { home, done } = freshHome();
  try {
    assert.match(await ghostStatus(home), /Ghost Mode is OFF/);
    const power: State = { [LIDACTION]: { ac: 1, dc: 1 }, [STANDBYIDLE]: { ac: 1800, dc: 600 }, [HIBERNATEIDLE]: { ac: 0, dc: 0 } };
    await ghostOn(home, { pid: 1, instance: 'x' }, fakeRunner(power));
    const status = await ghostStatus(home);
    assert.match(status, /Ghost Mode is ON/);
    assert.match(status, /Saved originals/);
    const marker = JSON.parse(readFileSync(join(home, 'ghost.json'), 'utf8'));
    marker.expires = Date.now() - 1000;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(home, 'ghost.json'), JSON.stringify(marker));
    assert.match(await ghostStatus(home), /EXPIRED/);
  } finally { done(); }
});

test('handleGhost routes on/off/status and reports unknown subcommands', { skip: !win }, async () => {
  const { home, done } = freshHome();
  const power: State = { [LIDACTION]: { ac: 1, dc: 1 }, [STANDBYIDLE]: { ac: 1800, dc: 600 }, [HIBERNATEIDLE]: { ac: 0, dc: 0 } };
  const runner = fakeRunner(power);
  try {
    assert.match(await handleGhost('/ghost', { home, pid: 1, instance: 'x' }), /Ghost Mode is OFF/);
    // Without a runner injection handleGhost uses the system runner; call the module
    // functions directly for runner-backed checks and only assert routing here.
  } finally { done(); }
  assert.match(await handleGhost('/ghost wat', { home, pid: 1, instance: 'x' }), /Use \/ghost on/);
});

test('recovery agent restores an expired session and removes the marker, stays idle while healthy', { skip: !win }, async () => {
  const { home, done } = freshHome();
  const power: State = { [LIDACTION]: { ac: 1, dc: 1 }, [STANDBYIDLE]: { ac: 1800, dc: 600 }, [HIBERNATEIDLE]: { ac: 0, dc: 0 } };
  const runner = fakeRunner(power);
  try {
    assert.equal(await recoverOnce(home), 'inactive', 'no marker means nothing to do');
    await ghostOn(home, { pid: process.pid, instance: 'live' }, runner);
    // No watcher.json here (manual session): recovery must leave it alone until expiry.
    assert.equal(await recoverOnce(home), 'healthy');
    const marker = JSON.parse(readFileSync(join(home, 'ghost.json'), 'utf8'));
    marker.expires = Date.now() - 5000;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(home, 'ghost.json'), JSON.stringify(marker));
    assert.equal(await recoverOnce(home, runner), 'restored');
    assert.equal(power[LIDACTION].ac, 1);
    assert.equal(existsSync(join(home, 'ghost.json')), false);
    assert.match(readFileSync(join(home, 'ghost-recovery.log'), 'utf8'), /expired/);
  } finally { done(); }
});

test('scheduled task installer uses per-user schtasks commands and removes them', async () => {
  const created: string[][] = [], deleted: string[][] = [];
  const exec = async (file: string, args: string[]) => {
    assert.equal(file, 'schtasks');
    if (args[0] === '/create') created.push(args);
    else if (args[0] === '/delete') { deleted.push(args); return { stdout: '' }; }
    else if (args[0] === '/query') throw new Error('not installed');
    return { stdout: '' };
  };
  assert.match(await installTasks('C:\\home dir', exec), /installed/);
  assert.equal(created.length, 2);
  assert.deepEqual(created[0], ['/create', '/tn', RECOVERY_TASK, '/tr', created[0][4], '/sc', 'onlogon', '/rl', 'limited', '/f']);
  assert.match(created[0][4], /recovery-main\.js" --home "C:\\home dir"/);
  assert.deepEqual(created[1].slice(0, 3), ['/create', '/tn', CHECK_TASK]);
  assert.deepEqual(created[1].slice(5, 7), ['/sc', 'minute']);
  assert.match(created[1][4], /recovery-main\.js" --home "C:\\home dir"/);
  assert.match(await taskStatus(exec), /not installed/);
  assert.match(await removeTasks(exec), /Removed/);
  assert.equal(deleted.length, 2);
});
