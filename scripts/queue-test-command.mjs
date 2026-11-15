// One-off live end-to-end test: queues a real /models command for the user's
// device through the production relay, exactly like a Telegram message would.
// The running watcher should pick it up, execute it, and deliver the reply.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(process.env.USERPROFILE + '/.aethralive/config.json', 'utf8'));
const chat = process.argv[2];
const text = process.argv[3] ?? '/models';
const args = JSON.stringify({ updateId: Date.now(), user: chat, chat, text, now: Date.now() });
const out = execFileSync(process.execPath, ['node_modules/convex/bin/main.js', 'run', 'state:telegramCommand', '--prod', args], { encoding: 'utf8' });
console.log('queued:', out.trim());
console.log('device relay:', config.relay);
