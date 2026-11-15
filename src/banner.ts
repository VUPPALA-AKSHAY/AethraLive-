export function printBanner() {
  // Plain ASCII remains readable in Windows terminals and redirected logs.
  const letters: Record<string, string[]> = {
    A: [' ### ', '#   #', '#####', '#   #', '#   #'], E: ['#####', '#    ', '#### ', '#    ', '#####'],
    T: ['#####', '  #  ', '  #  ', '  #  ', '  #  '], H: ['#   #', '#   #', '#####', '#   #', '#   #'],
    R: ['#### ', '#   #', '#### ', '#  # ', '#   #'], L: ['#    ', '#    ', '#    ', '#    ', '#####'],
    I: ['#####', '  #  ', '  #  ', '  #  ', '#####'], V: ['#   #', '#   #', '#   #', ' # # ', '  #  '],
  };
  const wide = !process.stdout.isTTY || (process.stdout.columns ?? 80) >= 61;
  console.log('');
  if (wide) {
    const white = process.stdout.isTTY && !process.env.NO_COLOR;
    const rows = Array.from({ length: 5 }, (_, row) => [...'AETHRALIVE'].map(c => letters[c][row]).join(' ')).join('\n');
    console.log(white ? '\x1b[97m' + rows.replaceAll('#', '\u2588') + '\x1b[0m' : rows);
  } else console.log('=== AETHRALIVE ===');
  console.log('AethraLive | Your coding session, in Telegram\n');
}
