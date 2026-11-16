// Inspect one OpenCode session's recent messages (diagnostic only).
const sessionID = process.argv[2];
const { Service } = await import('@opencode/client/service');
const endpoint = await Service.discover();
if (!endpoint) { console.error('No OpenCode service found.'); process.exit(1); }
const url = `${endpoint.url}/api/session/${encodeURIComponent(sessionID)}/message?limit=50`;
const res = await fetch(url, { headers: Service.headers(endpoint) });
const body = await res.json();
console.log(`GET ${url} -> ${res.status}, messages: ${body.data?.length ?? 0}`);
for (const m of body.data ?? []) {
  const parts = (m.content ?? []).map(p => p.type === 'text' ? p.text : p.type === 'tool' ? `[tool ${p.tool?.name ?? p.tool ?? ''}]` : `[${p.type}]`).join(' ');
  const when = m.time?.created ? new Date(m.time.created).toLocaleString() : '';
  console.log(`--- ${m.type} ${when}\n${String(parts).slice(0, 300)}`);
}
