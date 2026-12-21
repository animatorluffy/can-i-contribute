// Windows PowerShell and cmd decode a program's redirected or piped output
// in the console's old code page (850, 437...), not UTF-8, so "✓" turns into
// "Ô£ô". When that can happen, the output is written in plain ASCII instead.

const SYMBOLS = {
  '✓': '+',
  '✗': 'x',
  '•': '-',
  '★': '*',
  '·': '-',
  '…': '...',
  '░': '.',
  '█': '#',
  '—': '-',
  '–': '-',
  '→': '->',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
};

// Readable ASCII for text: symbols get look-alikes, accents are dropped
// ("café" -> "cafe"), emoji are left out, and anything else becomes "?".
export function toAscii(text) {
  return String(text)
    .replace(/[^\x00-\x7f]/gu, (ch) => SYMBOLS[ch] ?? ch)
    .replace(/\p{Extended_Pictographic}\uFE0F?\s?/gu, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x00-\x7f]/gu, '?');
}

// For JSON: \uXXXX escapes keep every character and stay valid JSON.
export function escapeNonAscii(json) {
  return String(json).replace(/[^\x00-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// Git Bash and other Unix-style shells set TERM and read UTF-8; PowerShell and cmd don't set it.
export function needsAscii(stream, { platform = process.platform, env = process.env } = {}) {
  return platform === 'win32' && !stream.isTTY && !env.TERM;
}

// A stream that writes ASCII (or escaped JSON) to the real one.
export function asciiStream(stream, { json = false } = {}) {
  const convert = json ? escapeNonAscii : toAscii;
  return {
    isTTY: stream.isTTY,
    write: (chunk, ...rest) => stream.write(typeof chunk === 'string' ? convert(chunk) : chunk, ...rest),
  };
}
