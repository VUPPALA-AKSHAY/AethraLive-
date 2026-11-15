// Windows scheduled tasks for Ghost Mode recovery. Per-user, no administrator rights.
// Onlogon covers shutdown-mid-ghost; the 5-minute check covers watcher crashes while running.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECOVERY_TASK = 'AethraLiveGhostRecovery';
export const CHECK_TASK = 'AethraLiveGhostRecoveryCheck';

type Exec = (file: string, args: string[]) => Promise<{ stdout: string }>;
export function systemExec(): Exec {
  return (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) { error.message = stderr?.trim() || error.message; reject(error); return; }
      resolve({ stdout });
    });
  });
}

function taskCommand(node: string, recovery: string, home: string) {
  return `"${node}" "${recovery}" --home "${home}"`;
}

/** Idempotent install; re-creating with /f keeps the tasks pointing at the current paths. */
export async function installTasks(home: string, exec: Exec = systemExec()): Promise<string> {
  const node = process.execPath;
  const recovery = fileURLToPath(new URL('./recovery-main.js', import.meta.url));
  const command = taskCommand(node, recovery, home);
  await exec('schtasks', ['/create', '/tn', RECOVERY_TASK, '/tr', command, '/sc', 'onlogon', '/rl', 'limited', '/f']);
  await exec('schtasks', ['/create', '/tn', CHECK_TASK, '/tr', command, '/sc', 'minute', '/mo', '5', '/rl', 'limited', '/f']);
  return 'Recovery agent installed.';
}

export async function removeTasks(exec: Exec = systemExec()): Promise<string> {
  const removed: string[] = [];
  for (const task of [CHECK_TASK, RECOVERY_TASK]) {
    try { await exec('schtasks', ['/delete', '/tn', task, '/f']); removed.push(task); }
    catch { /* Not installed is fine. */ }
  }
  return removed.length ? `Removed: ${removed.join(', ')}.` : 'No recovery tasks were installed.';
}

export async function taskStatus(exec: Exec = systemExec()): Promise<string> {
  const lines: string[] = [];
  for (const task of [RECOVERY_TASK, CHECK_TASK]) {
    try { await exec('schtasks', ['/query', '/tn', task]); lines.push(`${task}: installed`); }
    catch { lines.push(`${task}: not installed`); }
  }
  return lines.join('\n');
}
