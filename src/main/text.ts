import { CAPTION_FONTS, DEFAULT_CAPTIONS, type CaptionStyle, type Word } from '../types';

// Whisper JSON (-oj with -ml 1 -sow): one entry per word, offsets in ms.
export function wordsFromWhisper(json: { transcription?: { offsets: { from: number; to: number }; text: string }[] }): Word[] {
  return (json.transcription ?? [])
    .map((w) => ({ t0: w.offsets.from / 1000, t1: w.offsets.to / 1000, text: w.text.trim() }))
    .filter((w) => w.text && !/^\[.*\]$/.test(w.text)); // drop [MUSIC], [BLANK_AUDIO]...
}

// Words → readable lines "[12.3-15.8] texto" for the prompt: break on pauses or every 14 words.
export function transcriptLines(words: Word[]): string[] {
  const out: string[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (cur.length) out.push(`[${cur[0].t0.toFixed(1)}-${cur[cur.length - 1].t1.toFixed(1)}] ${cur.map((w) => w.text).join(' ')}`);
    cur = [];
  };
  for (const w of words) {
    if (cur.length && (w.t0 - cur[cur.length - 1].t1 > 0.6 || cur.length >= 14)) flush();
    cur.push(w);
  }
  flush();
  return out;
}

const assTime = (s: number) => {
  const cs = Math.max(0, Math.round(s * 100));
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, sec = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
// Speech as said (no caps), without ASS override characters or the trailing commas/periods captions don't need.
const esc = (t: string) => t.replace(/[{}\\]/g, '').replace(/[,.;:…]+$/, '');

// Renderer input is a trust boundary: anything invalid falls back to the default.
export function cleanCaptions(c: Partial<CaptionStyle> = {}): CaptionStyle {
  const d = DEFAULT_CAPTIONS;
  const hex = (v: unknown, def: string) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : def);
  const num = (v: unknown, lo: number, hi: number, def: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : def);
  return {
    font: CAPTION_FONTS.includes(c.font as never) ? c.font! : d.font,
    size: num(c.size, 40, 140, d.size),
    color: hex(c.color, d.color),
    highlight: hex(c.highlight, d.highlight),
    position: ['bottom', 'middle', 'top'].includes(c.position as never) ? c.position! : d.position,
    box: typeof c.box === 'boolean' ? c.box : d.box,
    upper: typeof c.upper === 'boolean' ? c.upper : d.upper,
    words: num(c.words, 1, 4, d.words),
  };
}

const assColor = (hex: string) => `&H00${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}&`.toUpperCase(); // #rrggbb → &H00BBGGRR&
const PLACE = { bottom: [2, 560], middle: [5, 0], top: [8, 320] } as const; // ASS alignment, MarginV

// Instagram-style captions: short groups (split on pauses and sentence ends),
// the word being spoken in the highlight colour and slightly bigger.
export function buildAss(words: Word[], style: CaptionStyle = DEFAULT_CAPTIONS): string {
  const s = cleanCaptions(style);
  const [align, marginV] = PLACE[s.position];
  const bold = s.font === 'Arial Black' || s.font === 'Impact' ? 0 : -1; // already heavy; faux bold looks smudged
  const color = assColor(s.color).slice(0, -1);
  // In box mode a bigger word would get a taller box than its neighbours, so only the colour changes.
  const word = (t: string) => (s.upper ? esc(t).toUpperCase() : esc(t));
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${s.font},${s.size},${color},${color},${s.box ? '&H00181818' : '&H00000000'},&H80000000,${bold},0,0,0,100,100,1,0,${s.box ? '3,14,0' : '1,7,3'},${align},90,90,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const sorted = [...words].sort((a, b) => a.t0 - b.t0);
  const groups: Word[][] = [];
  for (const w of sorted) {
    const g = groups[groups.length - 1];
    const prev = g?.[g.length - 1];
    if (!g || g.length >= s.words || w.t0 - prev!.t1 > 0.5 || /[.?!…]$/.test(prev!.text)) groups.push([w]);
    else g.push(w);
  }
  const events: string[] = [];
  groups.forEach((group, gi) => {
    const nextStart = groups[gi + 1]?.[0].t0 ?? Infinity;
    group.forEach((w, k) => {
      // the last word lingers a little so captions don't flicker off between groups
      const end = k + 1 < group.length ? group[k + 1].t0 : Math.min(nextStart, w.t1 + 0.4);
      if (end <= w.t0) return;
      const text = group.map((g, j) => (j === k ? `{\\c${assColor(s.highlight)}${s.box ? '' : '\\fscx112\\fscy112'}}${word(g.text)}{\\r}` : word(g.text))).join(' ');
      events.push(`Dialogue: 0,${assTime(w.t0)},${assTime(end)},Cap,,0,0,0,,${text}`);
    });
  });
  return head + events.join('\n') + '\n';
}

// The chosen take of a line after take `deleted` is removed: unpicked if it was that one, shifted down if after it.
export function afterTakeDeleted(c: { take: number; reason: string }, deleted: number) {
  return c.take === deleted ? { take: -1, reason: '' } : c.take > deleted ? { ...c, take: c.take - 1 } : c;
}
