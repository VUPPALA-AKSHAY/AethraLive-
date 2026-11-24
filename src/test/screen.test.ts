import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleScreen, screenStatus, frameExtractor, isWindows } from '../screen.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('screen command handler reports state and guards misuse', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethralive-screen-'));
  try {
    const context = { home, relay: 'https://relay.test', credential: 'c'.repeat(43) };
    const off = await handleScreen('/screen off', context);
    assert.match(off, /not running|another terminal/);
    const unknown = await handleScreen('/screen start', context);
    assert.match(unknown, /Unknown screen action/);
    if (!isWindows) {
      const windows = await handleScreen('/screen on', context);
      assert.match(windows, /requires Windows/);
      assert.equal(screenStatus().running, false);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('capture stream extractor splits header and length-prefixed frames', () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1200, 7), Buffer.from([0xff, 0xd9])]);
  const record = Buffer.alloc(4 + jpeg.length);
  record.writeUInt32LE(jpeg.length, 0);
  jpeg.copy(record, 4);
  const extract = frameExtractor();
  // Header alone yields no frames yet.
  let result = extract.push(Buffer.from('AETHRALIVE-SCREEN 1280 720\n'));
  assert.equal(result.frames.length, 0);
  assert.deepEqual(extract.meta, { width: 1280, height: 720 });
  // One chunk, one frame.
  result = extract.push(record);
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].length, jpeg.length);
  assert.equal(result.frames[0][0], 0xff);
  assert.equal(result.frames[0][result.frames[0].length - 1], 0xd9);
  // A split frame across chunks is reassembled.
  const extract2 = frameExtractor();
  extract2.push(Buffer.from('AETHRALIVE-SCREEN 96 54\n'));
  extract2.push(record.subarray(0, 4 + 600));
  const rest = extract2.push(record.subarray(4 + 600));
  assert.equal(rest.frames.length, 1);
  // Broken headers and impossible lengths fail loudly.
  const bad = frameExtractor();
  assert.match(bad.push(Buffer.from('GARBAGE\n'))?.error ?? '', /Unexpected capture output/);
  const badLength = frameExtractor();
  badLength.push(Buffer.from('AETHRALIVE-SCREEN 96 54\n'));
  const oversized = Buffer.alloc(4 + 600 * 1024);
  oversized.writeUInt32LE(600 * 1024, 0);
  assert.match(badLength.push(oversized)?.error ?? '', /Corrupt capture stream/);
});
