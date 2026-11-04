// Rule-based softener. Used when there is no Claude key ("basic mode"), when a
// Claude request fails, and to skip the API for trivial backchannel replies.
// It is deliberately conservative: it removes abuse but keeps the content.

const PROFANE_INTENSIFIERS =
  /\b(?:fucking|fuckin'?|motherfucking|freaking|freakin'?|frickin'?|effing|bloody|goddamn(?:ed)?|god damn(?:ed)?|damn(?:ed)?|bleeding|sodding)\s+/gi;

const INSULT_NOUNS =
  /\b(?:idiots?|morons?|imbeciles?|clowns?|muppets?|amateurs?|assholes?|arseholes?|dickheads?|dicks?|bastards?|bitch(?:es)?|jackass(?:es)?|pricks?|twats?|wankers?|cunts?|dumbass(?:es)?|losers?|halfwits?|numpties?)\b/gi;

// Adjectives aimed at people or their work, mapped to calmer equivalents so the
// sentence still reads ("You're incompetent" -> "You're not meeting expectations").
const ADJECTIVE_MAP = {
  stupid: 'unhelpful',
  idiotic: 'unhelpful',
  dumb: 'unclear',
  moronic: 'unhelpful',
  pathetic: 'disappointing',
  ridiculous: 'frustrating',
  absurd: 'frustrating',
  useless: 'not working',
  worthless: 'not useful',
  incompetent: 'not meeting expectations',
  clueless: 'unsure',
  hopeless: 'difficult',
  lazy: 'slow',
  garbage: 'poor',
  rubbish: 'poor',
  shitty: 'poor',
  crappy: 'poor',
  terrible: 'disappointing',
  awful: 'disappointing',
  horrible: 'disappointing',
  disgusting: 'unacceptable',
};

const RULES = [
  // Whole phrases first.
  [/\b(?:are you(?: guys| people| all)?|you(?:'re| are)(?: guys| people| all)?) (?:completely |totally |utterly |just |so |really |actually |fucking |bloody )*(?:incompetent|useless|stupid|clueless|hopeless|pathetic|lazy|idiots?|morons?|amateurs?)\b\s*\?*/gi, "I'm not happy with how this has gone."],
  [/\byou people are (?:\w+ )?(?:useless|incompetent|hopeless|pathetic|clueless|lazy|idiots|morons|a joke)\b/gi, "your team isn't delivering"],
  [/\bi (?:don'?t|do not) give a (?:shit|fuck|damn|toss|crap) (?:about|for) ([^.?!,]+)/gi, "$1 isn't my priority"],
  [/\b(what|why|where|how|who|when) (?:the )?(?:fuck|fucking|hell|heck|f\*+k)\b/gi, '$1'],
  [/\bfor (?:fuck'?s|christ'?s|god'?s|pete'?s|heaven'?s) sake\b[,!.]?\s*/gi, ''],
  [/\b(?:fuck|screw|damn|sod) (?:you|this|that|it|off|them)\b[!.,]?\s*/gi, ''],
  [/\b(?:go to hell|piss off|get lost|bugger off)\b[!.,]?\s*/gi, ''],
  [/\bshut (?:the (?:fuck|hell) )?up\b/gi, 'please let me finish'],
  [/\bare you (?:fucking |freaking |bloody )?(?:kidding|joking|serious|for real)(?: me)?\s*\?*/gi, "I'm surprised."],
  [/\byou(?:'ve| have) got to be kidding(?: me)?\s*[?!.]*/gi, "I'm surprised."],
  [/\bi (?:don'?t|do not) give a (?:shit|fuck|damn|toss|crap)\b/gi, "that isn't my priority"],
  [/\b(?:i'?m|i am) (?:sick and tired|sick|tired) of\b/gi, "I'm frustrated with"],
  [/\b(?:you|you're|you are|ur) (?:a |an |such an? |complete |total |absolute |fucking )*(?:idiot|moron|imbecile|clown|joke|amateur|muppet|loser|disgrace)s?\b[!.,]?\s*/gi, ''],
  [/\bwhat is wrong with you(?: people| guys)?\s*\?*/gi, "I don't understand what happened."],
  [/\bwhat'?s wrong with you(?: people| guys)?\s*\?*/gi, "I don't understand what happened."],
  [/\bdo your (?:damn |fucking |bloody )?job\b/gi, 'please take care of this'],
  [/\bget your act together\b/gi, 'please sort this out'],
  [/\byou people\b/gi, 'your team'],
  [/\bjust please\b/gi, 'please'],
  [/\blisten to me\b/gi, 'please hear me out'],
  [/\bbullshit\b/gi, 'not right'],
  [/\bbs\b/gi, 'not right'],
  [/\bto hell with\b/gi, 'forget'],
  [/\bpissed(?: off)?\b/gi, 'upset'],
  [/\bsucks\b/gi, "isn't good"],
  [/\bsucked\b/gi, "wasn't good"],
  [PROFANE_INTENSIFIERS, ''],
  [/\b(?:fuck(?:ing|ed|er|ers)?|motherfuck(?:er|ers|ing)?|f\*+k|shit(?:s)?|crap|damn(?:it)?|goddammit|hell)\b/gi, (m) => (/^(?:shit|crap)/i.test(m) ? 'stuff' : '')],
  [INSULT_NOUNS, ''],
];

const ADJECTIVE_RE = new RegExp(`\\b(${Object.keys(ADJECTIVE_MAP).join('|')})\\b`, 'gi');

const HEAT_PATTERNS = [
  // [pattern, points per hit]
  [/\b(?:fuck\w*|shit\w*|damn\w*|hell|bullshit|crap\w*|bloody|goddamn\w*|piss\w*)\b/gi, 1.5],
  [/\b(?:idiot\w*|moron\w*|stupid|incompetent|useless|pathetic|ridiculous|clueless|hopeless|disgrace\w*|amateur\w*|garbage|rubbish)\b/gi, 2],
  [/\b(?:lawyers?|sue|suing|legal action|cancel\w* (?:the |our |this )?(?:contract|deal|account|order)|withhold\w* (?:the )?payment|your (?:manager|boss|supervisor)|escalat\w*|report you)\b/gi, 2],
  [/\b(?:shut up|are you (?:kidding|serious|joking)|worst|unacceptable|sick and tired|what(?:'s| is) wrong with you|how hard can it be|for the last time|i told you)\b/gi, 1.5],
];

const FILLERS = new Set([
  'yeah', 'yes', 'yep', 'yup', 'no', 'nope', 'ok', 'okay', 'right', 'sure', 'fine', 'alright', 'all right',
  'uh', 'um', 'uh huh', 'uh-huh', 'mm', 'mhm', 'mm-hmm', 'mmhmm', 'hmm', 'hm', 'ah', 'oh', 'so', 'well',
  'thanks', 'thank you', 'cool', 'great', 'got it', 'i see', 'hello', 'hi', 'hey', 'bye', 'sorry',
]);

function capitalizeSentences(text) {
  return text.replace(/(^|[.!?]\s+)([a-z])/g, (_, p, c) => p + c.toUpperCase());
}

function tidy(text) {
  return capitalizeSentences(
    text
      .replace(/!+/g, '.') // calmer punctuation
      .replace(/\?{2,}/g, '?')
      .replace(/\?\s*\./g, '?')
      .replace(/\.{4,}/g, '...')
      .replace(/(?<!\.)\.\.(?!\.)/g, '.')
      .replace(/\s+([,.;:?])/g, '$1')
      .replace(/([,;:])(?=[^\s\d])/g, '$1 ')
      .replace(/(^|[.?]\s*),\s*/g, '$1')
      .replace(/,\s*([.?])/g, '$1')
      .replace(/\b(\w+)\s+\1\b/gi, (m, w) => (/^(?:that|had|very)$/i.test(w) ? m : w))
      .replace(/\s{2,}/g, ' ')
      .replace(/^[\s,.;:]+/, '')
      .trim(),
  );
}

/** True for short acknowledgements that need no rewriting ("yeah", "okay, sure"). */
export function isBackchannel(text) {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/[^a-z\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return true;
  if (FILLERS.has(norm)) return true;
  const words = norm.split(' ');
  if (words.length > 4) return false;
  // "okay sure", "yeah yeah", "uh huh okay"
  let i = 0;
  while (i < words.length) {
    const two = i + 1 < words.length ? `${words[i]} ${words[i + 1]}` : null;
    if (two && FILLERS.has(two)) { i += 2; continue; }
    if (FILLERS.has(words[i])) { i += 1; continue; }
    return false;
  }
  return true;
}

/** Rough 0-10 hostility estimate for text, used when Claude is unavailable. */
export function estimateHeat(text) {
  const s = String(text || '');
  let score = 0;
  for (const [re, pts] of HEAT_PATTERNS) score += (s.match(re) || []).length * pts;
  score += (s.match(INSULT_NOUNS) || []).length * 2.5;
  score += Math.min((s.match(/!/g) || []).length, 3);
  const letters = s.replace(/[^a-z]/gi, '');
  if (letters.length >= 8 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6) score += 2; // shouting
  return Math.max(0, Math.min(10, Math.round(score)));
}

/** Soften text with local rules. Returns { text, heat }. */
export function soften(text) {
  const original = String(text || '').trim();
  if (!original) return { text: '', heat: 0 };
  const heat = estimateHeat(original);
  let out = original;
  // Shouting in caps -> sentence case.
  const letters = out.replace(/[^a-z]/gi, '');
  if (letters.length >= 8 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.6) out = out.toLowerCase();
  else out = out.replace(/\b[A-Z]{5,}\b/g, (w) => w.toLowerCase());
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  out = out.replace(ADJECTIVE_RE, (m) => {
    const rep = ADJECTIVE_MAP[m.toLowerCase()];
    return m[0] === m[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep;
  });
  out = tidy(out);
  // Nothing left but abuse: say so briefly instead of going silent.
  if (!/[a-z0-9]/i.test(out)) out = "I'm frustrated.";
  return { text: out, heat };
}
