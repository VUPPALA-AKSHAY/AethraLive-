// Local design preview only; Telegram supplies this bridge and theme in production.
import { mkdirSync, writeFileSync } from 'node:fs';
import { WIDGET_HTML, widgetSize } from '../dist/widget.js';
mkdirSync('.taste-skill/widget', { recursive: true });
const sample = { state: 'Running tool', session: 'session-open-code', event: 'session.tool.called',
  detail: 'npm.cmd test', device: 'Development laptop', at: '2026-11-15T12:00:00.000Z' };
for (const theme of ['light', 'dark']) {
  const dark = theme === 'dark';
  const bridge = `<style>:root{--tg-theme-text-color:${dark ? '#f2f2f2' : '#202020'};--tg-theme-hint-color:${dark ? '#b0b0b0' : '#626262'};--tg-theme-section-separator-color:${dark ? '#444' : '#ddd'};background:${dark ? '#202020' : '#fff'}}body{max-width:560px}button{font:inherit;color:var(--tg-theme-text-color);background:transparent;border:1px solid var(--tg-theme-section-separator-color);border-radius:6px}</style><script>window.TelegramWidget={chatData:${JSON.stringify(JSON.stringify(sample))},onEvent:function(name,fn){this.change=fn}};</script>`;
  writeFileSync(`.taste-skill/widget/${theme}.html`, WIDGET_HTML.replace('</head>', '<meta name="viewport" content="width=device-width,initial-scale=1">' + bridge + '</head>'));
}
console.log('Native-widget preview generated:', widgetSize());
