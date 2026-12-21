// HTML comments (<!-- ... -->) in Markdown files, found in one pass.
// A regular expression like /<!--[\s\S]*?-->/g rescans the rest of the file
// for every "<!--" that is never closed, so a file full of them took minutes.
// An unclosed "<!--" is left as text, as before.

function commentRanges(text) {
  const ranges = [];
  let from = 0;
  while (true) {
    const start = text.indexOf('<!--', from);
    if (start === -1) break;
    const end = text.indexOf('-->', start + 4);
    if (end === -1) break; // no comment closes after this point, so none of the later "<!--" do either
    ranges.push([start, end + 3]);
    from = end + 3;
  }
  return ranges;
}

// The text with every comment replaced by `replacement`.
export function stripComments(text, replacement = '') {
  let out = '';
  let last = 0;
  for (const [start, end] of commentRanges(text)) {
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

// What is inside each comment.
export const commentBodies = (text) => commentRanges(text).map(([start, end]) => text.slice(start + 4, end - 3));
