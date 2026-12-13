import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleLive, resolveLiveConfig, liveStartupLine, captureTarget, captureBrowserArgs, stopHostCapture, captureRunning } from '../live.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function cleanEnv() {
  delete process.env.VDO_STREAM_ID;
  delete process.env.ADMIN_USER_ID;
  delete process.env.VDO_CAPTURE_WINDOW;
  delete process.env.VDO_CAPTURE_SCREEN;
}

test('live stream id is generated once and stays consistent across restarts', () => {
  cleanEnv();
  const home = mkdtempSync(join(tmpdir(), 'aethralive-live-'));
  try {
    const first = resolveLiveConfig(home);
    assert.match(first.streamId, /^[A-Za-z0-9]{24}$/);
    const second = resolveLiveConfig(home);
    assert.equal(second.streamId, first.streamId, 'the persisted id must survive restarts');
    assert.equal(JSON.parse(readFileSync(join(home, 'live.json'), 'utf8')).streamId, first.streamId);
    assert.match(first.hostUrl, /^https:\/\/vdo\.ninja\/\?push=/);
    assert.ok(first.hostUrl.includes('&screenshare&sharp'));
    assert.ok(first.hostUrl.includes('&easyexit'), 'the exit control must not ask for confirmation');
    assert.match(first.viewUrl, new RegExp(`^https://vdo\\.ninja/\\?view=${first.streamId}`));
  } finally { rmSync(home, { recursive: true, force: true }); cleanEnv(); }
});

test('an explicit VDO_STREAM_ID wins over the saved one and is used verbatim', () => {
  cleanEnv();
  const home = mkdtempSync(join(tmpdir(), 'aethralive-live-'));
  try {
    process.env.VDO_STREAM_ID = 'my-custom-stream-id-123456';
    const config = resolveLiveConfig(home);
    assert.equal(config.streamId, 'my-custom-stream-id-123456');
    assert.ok(config.viewUrl.includes('?view=my-custom-stream-id-123456'));
  } finally { rmSync(home, { recursive: true, force: true }); cleanEnv(); }
});

test('the capture window targets the agent editor and skips the media picker', () => {
  cleanEnv();
  // Default: the VS Code window where OpenCode runs.
  const byDefault = captureTarget({});
  assert.deepEqual(byDefault, { kind: 'window', title: 'Visual Studio Code' });
  // Overrides for other editors/terminals and the whole-screen fallback.
  assert.deepEqual(captureTarget({ VDO_CAPTURE_WINDOW: 'Windows PowerShell' }), { kind: 'window', title: 'Windows PowerShell' });
  assert.deepEqual(captureTarget({ VDO_CAPTURE_SCREEN: '1' }), { kind: 'screen' });

  const url = 'https://vdo.ninja/?push=abc&screenshare&sharp&autostart';
  const windowArgs = captureBrowserArgs(url, 'C:\\home\\capture-profile', byDefault);
  assert.ok(windowArgs.includes(`--app=${url}`));
  assert.ok(windowArgs.includes('--user-data-dir=C:\\home\\capture-profile'));
  assert.ok(windowArgs.includes('--auto-select-window-capture-source-by-title=Visual Studio Code'));
  assert.ok(!windowArgs.some(arg => arg.startsWith('--auto-select-desktop-capture-source')), 'only one auto-select flag may be present');
  const screenArgs = captureBrowserArgs(url, '/home/capture-profile', { kind: 'screen' });
  assert.ok(screenArgs.includes('--auto-select-desktop-capture-source=Entire screen'));
  assert.ok(!screenArgs.some(arg => arg.startsWith('--auto-select-window-capture-source-by-title')));
});

test('/live is strictly admin-only and answers with a watch-link URL button', () => {
  cleanEnv();
  const home = mkdtempSync(join(tmpdir(), 'aethralive-live-'));
  try {
    const config = resolveLiveConfig(home);
    // Without ADMIN_USER_ID the paired owner (the only possible requester) is served.
    const open = handleLive('1697152458', config);
    assert.match(open.reply, /LIVE SCREEN SHARE/);
    assert.equal(open.buttons[0][0].text, 'Watch Live Screen');
    assert.equal(open.buttons[0][0].url, config.viewUrl);
    assert.equal(open.buttons[0][0].data, undefined);
    // The viewer can cut the share from the same message.
    assert.equal(open.buttons[1][0].text, 'End Live');
    assert.equal(open.buttons[1][0].data, '/live off');
    // Stopping when nothing was launched is harmless.
    assert.equal(captureRunning(), false);
    assert.equal(stopHostCapture(), false);
    // The reply reports the auto-opened capture window.
    const launched = handleLive('1697152458', config, { launched: true, target: 'Window “Visual Studio Code”' });
    assert.match(launched.reply, /Capture window opened on the laptop: Window “Visual Studio Code”/);
    const already = handleLive('1697152458', config, { launched: true, already: true, target: 'Window “Visual Studio Code”' });
    assert.match(already.reply, /Capture window is already open/);
    const failed = handleLive('1697152458', config, { launched: false, target: 'Entire screen', error: 'No Chrome or Edge installation was found.' });
    assert.match(failed.reply, /No Chrome or Edge installation was found/);
    // With ADMIN_USER_ID set, only that exact Telegram id passes — and the admin
    // id is persisted so a later start without .env keeps the same restriction.
    process.env.ADMIN_USER_ID = '111111111';
    const adminConfig = resolveLiveConfig(home);
    const admin = handleLive('111111111', adminConfig);
    assert.match(admin.reply, /LIVE SCREEN SHARE/);
    const other = handleLive('222222222', adminConfig);
    assert.match(other.reply, /restricted to the AethraLive admin/);
    assert.equal(other.buttons.length, 0);
    const persisted = JSON.parse(readFileSync(join(home, 'live.json'), 'utf8'));
    assert.equal(persisted.adminUserId, '111111111');
    delete process.env.ADMIN_USER_ID;
    const afterRestart = handleLive('222222222', resolveLiveConfig(home));
    assert.match(afterRestart.reply, /restricted to the AethraLive admin/);
    // No user id at all must never reveal the link.
    const unknown = handleLive(undefined, adminConfig);
    assert.match(unknown.reply, /restricted/);
    // Startup text prints the host URL for the laptop.
    const startup = liveStartupLine(adminConfig);
    assert.match(startup, /vdo\.ninja\/\?push=/);
    assert.match(startup, /Stream id: /);
    assert.match(startup, /Tap \/live in Telegram/);
  } finally { rmSync(home, { recursive: true, force: true }); cleanEnv(); }
});
