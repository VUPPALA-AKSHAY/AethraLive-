import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

test('heartbeat retries before offline cutoff while a task poll and the first heartbeat are stalled', { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'aethra-heartbeat-'));
  const retry = Promise.withResolvers<number>();
  let first = 0, taskPolls = 0;
  const relay = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (req.url === '/commands/poll') {
      if (!JSON.parse(data).heartbeatOnly) { taskPolls++; return; }
      if (!first) { first = Date.now(); return; }
      retry.resolve(Date.now() - first);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const events = join(home, 'source.jsonl');
  writeFileSync(events, '');
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    relay: 'http://127.0.0.1:' + (relay.address() as any).port, credential: 'x'.repeat(43), device: 'test', journal: 'history',
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), '--home', home,
    '--agent', 'jsonl', '--events', events], { windowsHide: true });
  const exit = once(child, 'exit');
  const deadline = setTimeout(() => retry.reject(new Error('No heartbeat retry before offline cutoff')), 22000);
  try {
    const elapsed = await Promise.race([retry.promise, exit.then(() => -1)]);
    assert.ok(elapsed > 0 && elapsed < 20000, 'watcher must renew the lease before the relay marks it offline');
    assert.equal(taskPolls, 1, 'the original command claim must remain in flight');
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) child.kill();
    await exit;
    relay.closeAllConnections();
    relay.close();
    if (resolve(home).startsWith(resolve(tmpdir()) + sep)) rmSync(home, { recursive: true, force: true });
  }
});
