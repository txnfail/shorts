import { describe, expect, it, vi } from 'vitest';
import { afterTakeDeleted, buildAss, cleanCaptions, transcriptLines, wordsFromWhisper } from '../src/main/text';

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
    expect(events[1]).toBe('Dialogue: 0,0:00:00.40,0:00:00.90,Cap,,0,0,0,,olá {\\c&H0000E5FF&\\fscx112\\fscy112}arroz{\\r} doce');
  });
  it('lets the last word of a group linger, but not into the next group', () => {
    expect(events[2]).toContain('0:00:00.90,0:00:01.90');
  });
  it('strips ASS override characters and trailing punctuation from speech', () => {
    expect(events[3]).toContain('mexerx');
    const [ev] = buildAss([{ t0: 0, t1: 1, text: 'fim.' }]).split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(ev).toMatch(/}fim\{/);
  });
  it('applies the chosen style', () => {
    const ass = buildAss(words, { ...cleanCaptions(), font: 'Impact', color: '#ff0000', highlight: '#00ff00', position: 'top', upper: true, words: 1, box: true, size: 96 });
    expect(ass).toContain('Style: Cap,Impact,96,&H000000FF,&H000000FF,&H00181818,&H80000000,0,0,0,0,100,100,1,0,3,14,0,8,90,90,320,1');
    const ev = ass.split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(ev[0]).toContain('{\\c&H0000FF00&}OLÁ{\\r}'); // box mode: colour only
    expect(ev[1]).not.toContain('OLÁ'); // one word at a time
  });
  it('falls back to defaults on invalid style input', () => {
    expect(cleanCaptions({ font: 'x' as never, color: 'red', size: 9999, words: 0, position: 'side' as never })).toEqual({ ...cleanCaptions(), size: 140, words: 1 });
  });
  it('starts a new group after a sentence end', () => {
    const ev = buildAss([{ t0: 0, t1: 0.3, text: 'Olá.' }, { t0: 0.3, t1: 0.6, text: 'Hoje' }]).split('\n').filter((l) => l.startsWith('Dialogue'));
    expect(ev[1]).not.toContain('Olá');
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

  it('normalises hashtags', () => {
    const s = validateStory({ title: 't', hashtags: ['receita', '#arroz doce', '#', ''], segments: [], lines: [] }, { videos });
    expect(s.hashtags).toEqual(['#receita', '#arrozdoce']);
  });
});

describe('afterTakeDeleted', () => {
  it('unpicks the deleted take and shifts later ones', () => {
    expect(afterTakeDeleted({ take: 1, reason: 'r' }, 1)).toEqual({ take: -1, reason: '' });
    expect(afterTakeDeleted({ take: 2, reason: 'r' }, 0)).toEqual({ take: 1, reason: 'r' });
    expect(afterTakeDeleted({ take: 0, reason: 'r' }, 1)).toEqual({ take: 0, reason: 'r' });
  });
});
