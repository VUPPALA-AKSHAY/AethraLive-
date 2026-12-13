/** Pure formatting shared by the hosted and local relays. Only emit markup
 * generated here. Never give a model control over Telegram HTML or media URLs. */
export const htmlEscape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
type TextActivity = { text: string; format?: string; title?: string };
type Layout = { basic: string; rich: string; table: boolean };

/** Normalize provider-specific tool names for presentation only. A title can
 * never grant a capability or decide a permission. */
export function toolRole(title: string) {
  const name = title.split(' · ')[0].toLowerCase().replace(/[ _.-]/g, '');
  if (/^questions?$/.test(name)) return 'Question';
  if (/^mcp/.test(name)) return 'Using MCP';
  if (/shell|terminal|bash|execcommand|runcommand|writestdin|^execute$/.test(name)) return 'Terminal';
  if (/edit|patch|write|replace|diff/.test(name)) return 'Editing files';
  if (/search|grep|glob|find|webfetch/.test(name)) return 'Searching';
  if (/^read|openfile|viewfile|listdir/.test(name)) return 'Reading files';
  return 'Using tools';
}

function inline(value: string) {
  return htmlEscape(value).replace(/`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~/g,
    (_, code, bold, strike) => code ? '<code>' + code + '</code>' : bold ? '<b>' + bold + '</b>' : '<s>' + strike + '</s>');
}

function cells(line: string) {
  const input = line.trim();
  if (!input.includes('|')) return [];
  const parts = [''];
  let code = false;
  for (let i = input.startsWith('|') ? 1 : 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\' && input[i + 1] === '|') { parts[parts.length - 1] += '|'; i++; continue; }
    if (ch === '`') code = !code;
    if (!code && ch === '|') {
      if (i < input.length - 1) parts.push('');
    } else parts[parts.length - 1] += ch;
  }
  return parts.map(s => s.trim());
}

function tableAt(lines: string[], i: number) {
  if (!lines[i + 1]?.includes('-')) return;
  const headings = cells(lines[i]), rules = cells(lines[i + 1]);
  if (headings.length < 2 || headings.length !== rules.length || !rules.every(s => /^:?-+:?$/.test(s))) return;
  const rows: string[][] = [];
  let end = i + 2;
  while (end < lines.length) {
    const row = cells(lines[end]);
    if (row.length !== headings.length) break;
    rows.push(row);
    end++;
  }
  return { headings, rules, rows, end };
}

function layout(raw: string, literal = false): Layout {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const basic: string[] = [], rich: string[] = [];
  let table = false;
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    // Keep console grids and box-drawing borders in a fixed-width font.
    if (/^\s*(?:[┌╔╭][─═]|\+-{2,}\+)/.test(line)) {
      const start = i++;
      while (i < lines.length && /^\s*[│┃║|┌┬┐├┼┤└┴┘╔╦╗╠╬╣╚╩╝╭╰╮╯+]/.test(lines[i])) i++;
      const grid = '<pre>' + htmlEscape(lines.slice(start, i).join('\n')) + '</pre>';
      basic.push(grid); rich.push(grid);
      continue;
    }
    const fence = /^\s*(?:```|~~~)([\w+-]*)\s*$/.exec(line);
    if (fence && !literal) {
      const marker = line.trim().slice(0, 3);
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== marker) i++;
      const code = lines.slice(start, i).join('\n');
      if (i < lines.length) i++;
      const lang = fence[1] ? ' class="language-' + fence[1] + '"' : '';
      const pre = code.trim() ? '<pre><code' + lang + '>' + htmlEscape(code) + '</code></pre>' : htmlEscape(line);
      basic.push(pre); rich.push(pre);
      continue;
    }
    const data = tableAt(lines, i);
    if (data && data.rows.length) {
      table = true;
      const { headings, rules, rows, end } = data;
      const fmt = literal ? htmlEscape : inline;
      const head = headings.map(h => '<th>' + fmt(h) + '</th>').join('');
      const body = rows.map(row => '<tr>' + row.map((c, n) => {
        const align = rules[n].endsWith(':') ? rules[n].startsWith(':') ? 'center' : 'right' : 'left';
        return '<td align="' + align + '">' + fmt(c) + '</td>';
      }).join('') + '</tr>').join('');
      rich.push('<table bordered striped compact><tr>' + head + '</tr>' + body + '</table>');
      // On older bot servers, let values wrap below the first column instead
      // of relying on a particular font width, screen size or emoji width.
      basic.push(rows.map(row => row.map((v, n) => '<b>' + htmlEscape(headings[n]) + '</b>  ' + (fmt(v) || '—')).join('\n')).join('\n\n'));
      i = end;
      continue;
    }
    const heading = !literal && /^#{1,6}\s+(.+)$/.exec(line);
    const value = literal ? htmlEscape(line) : heading ? '<b>' + htmlEscape(heading[1].replace(/\*\*/g, '')) + '</b>'
      : inline(line.replace(/^(\s*)[-*]\s+/, '$1• '));
    basic.push(value);
    rich.push(value ? '<p>' + value + '</p>' : '');
    i++;
  }
  const text = basic.join('\n');
  const tooLong = text.replace(/<[^>]+>/g, '').replace(/&(?:amp|lt|gt);/g, 'x').length > 3800;
  return { basic: tooLong ? '<pre>' + htmlEscape(raw) + '</pre>' : text, rich: rich.join(''), table };
}

export function formattedText(text: string) { return layout(text).basic; }

function markup(source: TextActivity) {
  // Terminal colors and cursor movement have no meaning in Telegram.
  const clean = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const a = { ...source, text: clean(source.text), title: source.title && clean(source.title) };
  const tool = a.format === 'tool', thought = a.format === 'thought';
  const title = htmlEscape(thought ? 'Thought' : a.title || 'Tool');
  const done = /completed|failed|error|cancelled/i.test(a.title ?? '');
  const role = toolRole(a.title ?? '');
  const fixedWidth = tool && (['Terminal', 'Editing files', 'Reading files'].includes(role) ||
    /^(?:\s*[┌╔╭][─═]|\s*\+-{2,}\+|@@ -\d+)/m.test(a.text));
  const long = a.text.length > 340 || a.text.split('\n').length > (role === 'Searching' ? 3 : 6);
  const content = layout(a.text, tool);
  if (!tool && !thought) return { text: content.basic, rich: content.table ? content.rich : undefined };
  const collapsed = tool ? done : long;
  const inner = content.table ? content.basic : htmlEscape(a.text);
  const body = fixedWidth && !content.table && !(done && long) ? '<pre>' + inner + '</pre>'
    : '<blockquote' + (collapsed ? ' expandable' : '') + '>' + inner + '</blockquote>';
  const text = '<b>' + title + '</b>\n' + body;
  if (!content.table && !(tool && done && long)) return { text };
  const detail = content.table ? content.rich : '<pre>' + htmlEscape(a.text) + '</pre>';
  return { text, rich: '<details' + (collapsed && long ? '' : ' open') + '><summary>' + title + '</summary>' + detail + '</details>' };
}

export function activityText(a: TextActivity) { return markup(a).text; }

/** A rich edit keeps the original message id. A fallback is only safe after
 * Telegram has explicitly rejected a request, never on a timeout or 429. */
export function activityDelivery(a: TextActivity, chat: string, message?: number, buttons?: unknown) {
  const { text, rich } = markup(a);
  const shared = { chat_id: chat, ...(message === undefined ? { disable_notification: true } : { message_id: message }),
    ...(buttons ? { reply_markup: buttons } : {}) };
  const basic = { method: message === undefined ? 'sendMessage' : 'editMessageText',
    data: { ...shared, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } } };
  return { basic, rich: rich ? { method: message === undefined ? 'sendRichMessage' : 'editMessageText',
    data: { ...shared, rich_message: { html: rich } } } : undefined };
}

/** Keep a table header or a code fence with the next group of streamed lines. */
export function continuationPrefix(text: string, tail: string) {
  const lines = text.trimEnd().split('\n');
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].trim();
    if (fence) { if (marker === fence.slice(0, 3)) fence = ''; continue; }
    if (/^(?:```|~~~)[\w+-]*$/.test(marker)) { fence = marker; continue; }
    const data = tableAt(lines, i);
    if (!data) continue;
    if (data.end === lines.length && text.endsWith('\n') && !/\n\s*\n$/.test(text) &&
        tail.slice(0, 3600).split('\n', 1)[0].includes('|')) return lines[i] + '\n' + lines[i + 1] + '\n';
    i = data.end - 1;
  }
  return fence ? fence + '\n' : '';
}
