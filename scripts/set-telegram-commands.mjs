// One-time setup: registers the Telegram command menu (the popup shown when the
// user types "/"). Uses TELEGRAM_BOT_TOKEN from .env; the token is never printed.
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(
  readFileSync(new URL('../.env', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])
);
const token = env.TELEGRAM_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN;
if (!token) { console.error('TELEGRAM_BOT_TOKEN missing from .env'); process.exit(1); }

const commands = [
  { command: 'plugins', description: 'List plugins installed in OpenCode' },
  { command: 'fork', description: 'Fork and select the current session' },
  { command: 'btw', description: 'Ask a side question without changing chat history' },
  { command: 'cd', description: 'View or change session working directory' },
  { command: 'undo', description: 'Revert the latest turn with confirmation' },
  { command: 'redo', description: 'Restore the reverted turn' },
  { command: 'skills', description: 'Browse and load skills into this session' },
  { command: 'mcps', description: 'View MCP servers and connection status' },
  { command: 'settings', description: 'Change button layout and control card style' },
  { command: 'app', description: 'Open the AethraLive dashboard' },
  { command: 'start', description: 'Connect or check your laptop connection' },
  { command: 'pair', description: 'Connect using the AL- code from your laptop' },
  { command: 'help', description: 'How AethraLive works' },
  { command: 'devices', description: 'List your active laptops/devices' },
  { command: 'use', description: 'Select which device receives your tasks' },
  { command: 'revoke', description: 'Disconnect all your devices' },
  { command: 'menu', description: 'Show every available control' },
  { command: 'sessions', description: 'List agent chats' },
  { command: 'continue', description: 'Select a chat: /continue ID' },
  { command: 'new', description: 'Create and select a new chat' },
  { command: 'agents', description: 'List available agents' },
  { command: 'agent', description: 'Select an agent: /agent ID' },
  { command: 'models', description: 'List available models' },
  { command: 'model', description: 'Select a model: /model provider/id' },
  { command: 'compact', description: 'Compact the chat context' },
  { command: 'stop', description: 'Interrupt the current run' },
  { command: 'diff', description: 'Changed files and patches' },
  { command: 'history', description: 'Conversation text' },
  { command: 'copy', description: 'Latest agent reply as plain text' },
  { command: 'status', description: 'Current chat, agent and model' },
  { command: 'permissions', description: 'Pending permission requests' },
  { command: 'approve', description: 'Approve a request: /approve ID' },
  { command: 'deny', description: 'Deny a request: /deny ID' },
  { command: 'questions', description: 'Pending questions/forms' },
  { command: 'answer', description: 'Answer a form: /answer FORM FIELD VALUE' },
  { command: 'submit', description: 'Submit form answers: /submit FORM' },
  { command: 'cancel', description: 'Cancel a form: /cancel FORM' },
  { command: 'commands', description: 'Discover registered agent commands' },
  { command: 'run', description: 'Run a registered command: /run NAME [args]' },
  { command: 'ghost', description: 'Keep laptop awake lid-closed: on|off|status' },
];

const response = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ commands, scope: { type: 'all_private_chats' } }),
  signal: AbortSignal.timeout(30000),
});
const result = await response.json();
if (!result.ok) { console.error('Telegram rejected the command menu:', result.description); process.exit(1); }
async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const result = await response.json();
  if (!result.ok) throw new Error(`Telegram rejected ${method}.`);
}
await telegram('setChatMenuButton', { menu_button: { type: 'commands' } });
await telegram('setMyName', { name: 'AethraLive' });
await telegram('setMyShortDescription', { short_description: 'Control your coding agent from Telegram, live.' });
await telegram('setMyDescription', { description: 'Pair your laptop once, watch coding-agent activity live, continue sessions, switch models and agents, answer permissions, and send the next task from Telegram.' });
console.log(`Registered ${commands.length} commands, the native menu button, and AethraLive bot profile text.`);
