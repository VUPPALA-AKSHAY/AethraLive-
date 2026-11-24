import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleLive, resolveLiveConfig, liveStartupLine } from '../live.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function cleanEnv() {
  delete process.env.VDO_STREAM_ID;
  delete process.env.ADMIN_USER_ID;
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
    // With ADMIN_USER_ID set, only that exact Telegram id passes.
    process.env.ADMIN_USER_ID = '111111111';
    const adminConfig = resolveLiveConfig(home);
    const admin = handleLive('111111111', adminConfig);
    assert.match(admin.reply, /LIVE SCREEN SHARE/);
    const other = handleLive('222222222', adminConfig);
    assert.match(other.reply, /restricted to the AethraLive admin/);
    assert.equal(other.buttons.length, 0);
    // No user id at all must never reveal the link.
    const unknown = handleLive(undefined, adminConfig);
    assert.match(unknown.reply, /restricted/);
    // Startup text prints the host URL for the laptop.
    const startup = liveStartupLine(adminConfig);
    assert.match(startup, /vdo\.ninja\/\?push=/);
    assert.match(startup, /Stream id: /);
  } finally { rmSync(home, { recursive: true, force: true }); cleanEnv(); }
});
