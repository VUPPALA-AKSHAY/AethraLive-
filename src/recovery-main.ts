// Standalone recovery agent: aethralive-ghost-recovery [--home DIR]
// Runs from Windows scheduled tasks at logon and every 5 minutes. Its only job is
// to undo Ghost Mode power settings when the watcher can no longer do it itself:
// watcher process dead, session expired, or the laptop was shut down mid-session.
import { parseArgs } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readMarker, restore, systemRunner, type Runner } from './ghost.js';

function watcherState(home: string): 'alive' | 'dead' | 'none' {
  const path = join(home, 'watcher.json');
  if (!existsSync(path)) return 'none';
  try {
    const lock = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number };
    if (typeof lock.pid !== 'number') return 'none';
    process.kill(lock.pid, 0); // Throws when the process is gone; EPERM means it exists.
    return 'alive';
  } catch (error: any) {
    return error?.code === 'EPERM' ? 'alive' : 'dead';
  }
}

export async function recoverOnce(home: string, runner: Runner = systemRunner()): Promise<'healthy' | 'restored' | 'failed' | 'inactive'> {
  const marker = readMarker(home);
  if (!marker) return 'inactive';
  const expired = Date.now() >= marker.expires;
  // A dead watcher means nobody can respond to /ghost off anymore: restore now.
  // No watcher at all is a manual session; the expiry deadline still guards it.
  if (!expired && watcherState(home) !== 'dead') return 'healthy';
  const problems = await restore(marker, runner);
  const log = join(home, 'ghost-recovery.log');
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  const line = `${new Date().toISOString()} ${expired ? 'expired' : 'watcher gone'} — restored${problems.length ? ' with problems: ' + problems.join('; ') : ' cleanly'}\n`;
  try { appendFileSync(log, line); } catch { /* The restore itself is what matters. */ }
  try { unlinkSync(join(home, 'ghost.json')); } catch { /* Already removed is fine. */ }
  return problems.length ? 'failed' : 'restored';
}

async function main() {
  const { values } = parseArgs({ allowPositionals: false, options: { home: { type: 'string' } } });
  const home = resolve(values.home ?? process.env.AETHRALIVE_HOME ?? join(homedir(), '.aethralive'));
  if (!existsSync(home)) return;
  await recoverOnce(home);
}

if (process.argv[1] && /recovery-main\.[cm]?js$/.test(process.argv[1].replaceAll('\\', '/'))) {
  main().catch(() => { process.exitCode = 1; });
}
