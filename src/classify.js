import { stripComments } from './markdown.js';
const AI_WORD = /\bAI\b/;
const AI_TERMS =
  /\b(?:LLMs?|large language models?|generative|gen-?AI|copilot|chatgpt|claude|gemini|machine-generated|coding agents?|autonomous agents?)\b/i;

const BAN_PATTERNS = [
  /\b(?:must not|may not|should not|shall not|do not|don't|never)\s+(?:be\s+)?(?:use|used|submit|submitted|open|opened|send|generate|generated|rely|work on|fix|contribute)\b/i,
  /\bnot to (?:use|open|submit|send|generate|contribute)\b/i,
  /\b(?:forbidden|prohibited|banned|disallowed|not allowed|not accepted|not acceptable|unacceptable|not permitted|(?:will|do|does) not accept|won't accept|don't accept|closed automatically|auto-closed|will be rejected)\b/i,
  /^\W*no\s+(?:[\w-]+\s+){0,3}?(?:PRs?|pull requests?|contributions?|code|patches|submissions?)\b/i,
  /^\W*no\s+(?:[\w-]+\s+){0,4}?(?:is|are|will be)\s+(?:allowed|permitted|accepted|welcome)\b/i,
  /\b(?:not|never) (?:be )?welcome\b|\bwill be (?:closed|rejected|deleted|removed)\b/i,
  /\b(?:do|does|will|shall|can)(?: not|n't|not) (?:allow|permit|accept|welcome)\b|\bwon't (?:allow|permit|accept)\b/i,
];
// A ban on AI agents only ("pull requests from AI agents are closed") still
// leaves other AI help, like autocomplete, allowed.
const AGENTS = /\b(?:AI |coding |autonomous )agents?\b/gi;
const onlyAgents = (sentence) => AGENTS.test(sentence) && !mentionsAI(sentence.replace(AGENTS, ' '));

const ALLOW =
  /\b(?:welcomes?|welcomed|acceptable|allowed|allows?|permitted|permits?|encouraged|is fine|are fine|is ok(?:ay)?|feel free to use|you (?:may|can) use|supports? (?:the use of|using)|no penalty for using)\b/i;
// Rules about AI-written comments and replies only ("AI should not be used to
// write comments") limit how you talk to maintainers, not your code.
const TALK = /\b(?:comments?|replies|replying|responses?|responding|answers?|answering|communicat\w*|messages? to maintainers)\b/i;
const WORK = /\b(?:code|PRs?|pull requests?|patch(?:es)?|changes?|contributions?|contributing|commits?|submissions?)\b/i;
const onlyTalk = (sentence) => TALK.test(sentence) && !WORK.test(sentence);
// "PRs that don't follow this policy will be closed" enforces the rules
// around it; it is not a ban by itself.
const ENFORCES_RULES =
  /\botherwise\b[^.]{0,40}\bwill be (?:closed|rejected)\b|\b(?:does not|doesn't|do not|don't|fails? to|failing to)\s+(?:follow|comply with|meet|respect|adhere to)\s+(?:this|the|our|these)\s+(?:\w+ )?(?:policy|policies|rules?|guidelines?|requirements?)\b/i;
const LIMITED_KIND =
  /\b(?:unless|unreviewed|unchecked|unverified|fully automat\w*|automated|autonomous\w*|farms?|mass|bulk|bursts?|large|blobs?|vibe|prompt[- ]dump\w*|on (?:your|its|their) own|low[- ]effort|low[- ]quality|poor[- ]quality|slop|one[- ]shot|undisclosed|not substantial|insubstantial|little (?:or no )?human|spam\w*|media|images?|art(?:work)?|videos?|audio|illustrations?|logos?|(?:entirely|wholly|solely|purely|completely|fully|mostly|largely|primarily|mainly) (?:\w+ )?(?:by|with|from)|(?:entirely|wholly|solely|purely|completely|fully) (?:agentic|autonomous\w*|ai[- ]generated|llm[- ]generated|machine[- ]generated|generated)|unattended|descriptions?|commit messages?)\b|(?<!(?:closed|rejected|removed|deleted) )\bwithout (?:\w+ ){0,2}(?:review\w*|oversight|check\w*|understanding|test\w*|human)\b|\b(?:not|never) (?:been |yet )?(?:reviewed|checked|tested|verified|read|understood)\b/i;
// "AI is not banned", "there is no rule against AI": not a ban at all.
const NOT_BANNED =
  /\b(?:not|never|n't)\s+(?:be\s+)?(?:prohibited|banned|forbidden|disallowed)\b|\bno (?:rule|policy|ban) (?:against|on)\b|\b(?:do|does|will)(?: not|n't) (?:ban|prohibit|forbid|disallow)\b/i;
const BEGINNER = /good[\s-]first[\s-]issues?|beginner|first[\s-]timers?/i;
const DISCLOSE_WORDS = /\b(?:disclos\w*|declare|assisted-by|transparent|to which degree)\b/i;
// "Note in the PR which tool you used" only reads as disclosure when the
// sentence or its section is about AI ("Note that git log shows each commit" is not).
const DISCLOSE_NOTE = /\b(?:mention|state|note)\b.*\b(?:PR|pull request|description|commit)\b/i;
const DISCLOSE = new RegExp(`${DISCLOSE_WORDS.source}|${DISCLOSE_NOTE.source}`, 'i');
const UNDERSTAND = /\b(?:understand\w*|explain\w*|accountab\w*)\b/i;
const IF_YOU_CANNOT_UNDERSTAND =
  /\b(?:if|when) you (?:can't|cannot|can not|don't|do not|aren't able to|are not able to|are unable to)\s+(?:fully\s+)?(?:explain|understand|justify|defend)\b/i;
const CONTRIBUTION_WORDS = /\b(?:PRs?|pull requests?|issues?|contribut\w*|commits?)\b/i;

const AI_FILE = /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|copilot-instructions\.md$|AI[_-]?(?:POLICY)?\.md$/i;

export const mentionsAI = (text) => AI_WORD.test(text) || AI_TERMS.test(text);

export const isAIFile = (path) => AI_FILE.test(path);

function cleanInline(text) {
  return text
    .replace(/^\s*(?:>\s*|(?:[-*+]|\d+\.)\s+)/, '')
    .replace(/\[([^\]\n]{0,500})\]\([^)\n]{0,1000}\)/g, '$1')
    .replace(/\[([^\]\n]{0,500})\]\[[^\]\n]{0,200}\]/g, '$1')
    .replace(/<[^<>]{1,1000}>/g, ' ')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// AGENTS.md and similar files are all for AI tools, so a title like "Copilot
// instructions" says nothing about contributors; only a heading about rules does.
const POLICY_HEADING = /\b(?:polic\w*|rules?|contribut\w*|guidelines?|use of|usage|disclos\w*|allowed|banned)\b/i;

export function splitSentences(markdown, { aiFile = false } = {}) {
  const lines = stripComments(markdown.replace(/\r\n?/g, '\n'), '\n').split('\n');
  let fence = null;

  const sentences = [];
  let buffer = [];
  let aiSection = false;
  let sectionLevel = 0;

  // Underlined headings: reStructuredText ("AI policy" over a line of = or -),
  // and the same style in Markdown. RST ranks them by the order the underline
  // characters first appear.
  const underlines = [];
  const startSection = (level, title) => {
    if (mentionsAI(title) && (!aiFile || POLICY_HEADING.test(title))) {
      aiSection = true;
      sectionLevel = level;
    } else if (aiSection && level <= sectionLevel) {
      aiSection = false;
    }
  };

  const flush = () => {
    if (!buffer.length) return;
    const flat = cleanInline(buffer.join(' '));
    buffer = [];
    for (const part of flat.split(/(?<=[.!?:])\s+(?=["“*(\[]?[A-Z])/)) {
      const text = part.trim();
      if (text.length >= 3) sentences.push({ text, aiSection });
    }
  };

  for (const line of lines) {
    const fenceMark = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (fenceMark && fenceMark[1][0] === fence[0] && fenceMark[1].length >= fence.length) fence = null;
      continue;
    }
    // "Title\n~~~~~" underlines an RST heading; it opens a Markdown code
    // block only when shorter than the line above it, or after other text.
    const rstTilde = fenceMark && /^~{3,}\s*$/.test(line) && buffer.length === 1 && line.trim().length >= buffer[0].trim().length;
    if (fenceMark && !rstTilde) {
      flush();
      fence = fenceMark[1];
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      startSection(heading[1].length, heading[2]);
      continue;
    }
    const underline = line.match(/^ {0,3}([=\-~^"'`#+:.])\1{2,}\s*$/);
    if (underline) {
      if (buffer.length === 1 && !/^\s*(?:[-*+]|\d+\.)\s/.test(buffer[0])) {
        const title = buffer[0].trim();
        buffer = [];
        if (!underlines.includes(underline[1])) underlines.push(underline[1]);
        startSection(underlines.indexOf(underline[1]) + 1, title);
      } else {
        flush();
      }
      continue;
    }
    // Quoted lines ("> ..."): read the text without the quote marks.
    const body = line.replace(/^(?:\s{0,3}>\s?)+/, '');
    if (!body.trim()) {
      flush();
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s/.test(body)) flush();
    buffer.push(body);
  }
  flush();
  return sentences;
}

export function classifySentence(sentence, { aiFile = false, aiSection = false } = {}) {
  const ai = mentionsAI(sentence);
  if (!ai && !aiFile && !aiSection) return null;

  const relevantAction = ai || CONTRIBUTION_WORDS.test(sentence);
  // "If you can't explain your change, do not contribute" asks you to
  // understand your code. It does not ban AI help.
  if (IF_YOU_CANNOT_UNDERSTAND.test(sentence)) return 'understand';
  if (ENFORCES_RULES.test(sentence)) return null;
  // "AI is not banned" is not a ban, unless the rest of the sentence bans something.
  if (ai && NOT_BANNED.test(sentence) && !BAN_PATTERNS.some((p) => p.test(sentence.replace(NOT_BANNED, ' ')))) return 'allow';
  if (relevantAction && BAN_PATTERNS.some((pattern) => pattern.test(sentence))) {
    if (BEGINNER.test(sentence)) return 'beginner-ban';
    if (!ai && !aiSection) return null;
    return LIMITED_KIND.test(sentence) || onlyAgents(sentence) || onlyTalk(sentence) ? 'limit' : 'ban';
  }
  if (ai && ALLOW.test(sentence)) return 'allow';

  const strongContext = ai || aiSection;
  if ((strongContext || relevantAction) && DISCLOSE_WORDS.test(sentence)) return 'disclose';
  if (strongContext && DISCLOSE_NOTE.test(sentence)) return 'disclose';
  if (strongContext && UNDERSTAND.test(sentence)) return 'understand';
  return ai ? 'mention' : null;
}

const normalize = (sentence) => sentence.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function analyze(files) {
  const seen = new Set();
  const evidence = [];
  const counts = { ban: 0, limit: 0, 'beginner-ban': 0, allow: 0, disclose: 0, understand: 0, mention: 0 };

  for (const file of files) {
    const aiFile = isAIFile(file.path);
    const wholeFileIsPolicy = /AI[_-]?POLICY/i.test(file.path);
    for (const { text, aiSection } of splitSentences(file.text, { aiFile })) {
      if (text.split(' ').length < 4) continue;
      const kind = classifySentence(text, { aiFile, aiSection: aiSection || wholeFileIsPolicy });
      if (!kind) continue;
      const key = normalize(text);
      if (seen.has(key)) continue;
      seen.add(key);
      counts[kind] += 1;
      if (kind !== 'mention') evidence.push({ file: file.label ?? file.path, kind, sentence: text });
    }
  }

  return {
    verdict: decideVerdict(counts),
    beginnerBan: counts['beginner-ban'] > 0,
    limits: counts.limit > 0,
    disclosure: evidence.some((e) => e.kind === 'disclose' || DISCLOSE.test(e.sentence)),
    mustUnderstand: evidence.some((e) => e.kind === 'understand' || UNDERSTAND.test(e.sentence)),
    counts,
    evidence,
  };
}

function decideVerdict(counts) {
  if (counts.ban > 0 && counts.ban >= counts.allow) return 'banned';
  if (counts.allow > 0) {
    const limited = counts.ban > 0 || counts.limit > 0 || counts['beginner-ban'] > 0;
    return limited ? 'allowed-with-limits' : 'allowed';
  }
  // A rule that limits some kinds of AI use ("do not submit unreviewed AI
  // code") leaves the rest allowed, even when no sentence says "allowed".
  if (counts.limit > 0 && counts.ban === 0) return 'allowed-with-limits';
  if (Object.values(counts).some((n) => n > 0)) return 'unclear';
  return 'no-policy';
}
