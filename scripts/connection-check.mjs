import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Service } from '@opencode/client/service';
import { OpenCode } from '@opencode/client';
const config = JSON.parse(readFileSync(join(homedir(), '.aethralive/config.json'), 'utf8'));
const response = await fetch(config.relay + '/device', { headers: { authorization: 'Bearer ' + config.credential }, signal: AbortSignal.timeout(10000) });
console.log('Pairing HTTP:', response.status);
console.log('Saved session:', config.session);
const endpoint = await Service.discover();
console.log('OpenCode discovered:', Boolean(endpoint));
if (endpoint) {
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  const session = await client.session.get({ sessionID: config.session }, { signal: AbortSignal.timeout(10000) });
  console.log('Saved session exists:', Boolean(session.id));
  console.log('Session state:', (session.time.busy ?? 0) > (session.time.idle ?? 0) ? 'busy' : 'idle');
}
