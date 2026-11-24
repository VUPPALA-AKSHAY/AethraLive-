 /** Pure formatting shared by the hosted and local relays. */
export const htmlEscape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function formattedText(text: string): string {
  // Preserve incomplete fences during streaming and never interpret source HTML.
  return text.split(/(```[\s\S]*?(?:```|$))/g).map(part => {
    if (!part.startsWith('```')) return htmlEscape(part);
    const match = /^```([\w+-]*)\n([\s\S]*?)(?:```)?$/.exec(part);
    if (!match) return htmlEscape(part);
    return `<pre><code${match[1] ? ` class="language-${match[1]}"` : ''}>${htmlEscape(match[2])}</code></pre>`;
  }).join('');
}
export function activityText(a: { text: string; format?: string; title?: string }): string {
  if (a.format === 'thought') return `<b>Thought</b>\n<blockquote>${htmlEscape(a.text)}</blockquote>`;
  if (a.format === 'tool') {
    const title = htmlEscape(a.title ?? 'Tool');
    if (/shell|terminal|bash|powershell/i.test(a.title ?? '')) return `<b>${title}</b>\n<pre>${htmlEscape(a.text)}</pre>`;
    const expandable = /completed|failed|error|cancelled/i.test(a.title ?? '') ? ' expandable' : '';
    return `<b>${title}</b>\n<blockquote${expandable}>${htmlEscape(a.text)}</blockquote>`;
  }
  return formattedText(a.text);
}
