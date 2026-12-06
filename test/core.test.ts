import { describe, expect, it, vi } from 'vitest';
import { buildAss, transcriptLines, wordsFromWhisper } from '../src/main/text';

vi.mock('electron', () => ({ app: {}, safeStorage: {} }));
const { validateStory } = await import('../src/main/ai');

const words = [
  { t0: 0, t1: 0.4, text: 'olá' },
  { t0: 0.4, t1: 0.9, text: 'arroz' },
  { t0: 0.9, t1: 1.5, text: 'doce' },
  { t0: 3, t1: 3.5, text: 'mexer{x}' },
];

describe('whisper parsing', () => {
  it('converts ms to s and drops non-speech tags', () => {
    const w = wordsFromWhisper({ transcription: [
      { offsets: { from: 1200, to: 1500 }, text: ' Olá' },
      { offsets: { from: 1500, to: 2000 }, text: '[BLANK_AUDIO]' },
    ] });
    expect(w).toEqual([{ t0: 1.2, t1: 1.5, text: 'Olá' }]);
  });
});

describe('transcriptLines', () => {
  it('breaks on pauses longer than 0.6 s', () => {
    expect(transcriptLines(words)).toEqual(['[0.0-1.5] olá arroz doce', '[3.0-3.5] mexer{x}']);
  });
});

describe('buildAss', () => {
  const ass = buildAss(words);
  const events = ass.split('\n').filter((l) => l.startsWith('Dialogue'));
  it('makes one event per word, highlighting it within its group of 3', () => {
    expect(events).toHaveLength(4);
    expect(events[1]).toBe('Dialogue: 0,0:00:00.40,0:00:00.90,Cap,,0,0,0,,OLÁ {\\c&H00FFFF&}ARROZ{\\c&HFFFFFF&} DOCE');
  });
  it('strips ASS override characters from speech', () => {
    expect(events[3]).toContain('MEXERX');
  });
});

describe('validateStory', () => {
  const videos = [{ file: 'a', duration: 10, width: 1920, height: 1080, hasAudio: true, words: [] }];
  it('clamps times, drops bad segments and lines pointing at them', () => {
    const s = validateStory({
      title: 't',
      segments: [
        { video: 0, start: -2, end: 4, why: '', crop: 'center' },
        { video: 5, start: 0, end: 2, why: '', crop: 'center' },
        { video: 0, start: 8, end: 99, why: '', crop: 'left' },
      ],
      lines: [{ text: 'a', segment: 0 }, { text: 'b', segment: 2 }, { text: ' ', segment: 0 }],
    }, { videos });
    expect(s.segments.map((g) => [g.start, g.end])).toEqual([[0, 4], [8, 10]]);
    expect(s.lines).toEqual([{ text: 'a', segment: 0 }, { text: 'b', segment: 1 }]);
  });

  it('recounts introAt over the segments kept', () => {
    const seg = (video: number) => ({ video, start: 0, end: 2, why: '', crop: 'center' as const });
    const s = validateStory({ title: 't', segments: [seg(0), seg(5), seg(0)], lines: [], introAt: 2 }, { videos });
    expect(s.introAt).toBe(1);
  });
});
