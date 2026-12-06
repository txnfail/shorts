import type { Word } from '../types';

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
const esc = (t: string) => t.replace(/[{}\\]/g, '').toUpperCase();

// Short-style captions: groups of up to 3 words, the word being spoken in yellow.
export function buildAss(words: Word[]): string {
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Arial,84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,2,80,80,520,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const sorted = [...words].sort((a, b) => a.t0 - b.t0);
  const events: string[] = [];
  for (let i = 0; i < sorted.length; i += 3) {
    const group = sorted.slice(i, i + 3);
    group.forEach((w, k) => {
      const end = k + 1 < group.length ? group[k + 1].t0 : w.t1;
      if (end <= w.t0) return;
      const text = group.map((g, j) => (j === k ? `{\\c&H00FFFF&}${esc(g.text)}{\\c&HFFFFFF&}` : esc(g.text))).join(' ');
      events.push(`Dialogue: 0,${assTime(w.t0)},${assTime(end)},Cap,,0,0,0,,${text}`);
    });
  }
  return head + events.join('\n') + '\n';
}
