const t = await (await fetch('https://skillry.dev/ai-videos/opus-5-5/leowenai-125931')).text();
console.log([...new Set(t.match(/https:[^\s"<>]*leowenai[^\s"<>]*/g))].join('\n'));
