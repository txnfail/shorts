import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { app, safeStorage } from 'electron';
import type { CaptionStyle, Project, Settings, Story } from '../types';
import { frames, probe } from './media';
import { cleanCaptions, transcriptLines } from './text';

const MODEL = 'claude-opus-5-5';
// shortcut: the price is the main model's; a refusal fallback billed at another model's rate is counted at this one.
const USD_PER_MTOK = { input: 4, output: 20 };

// ---------- Settings: API key (encrypted) + monthly spend cap ----------
type Stored = { capUsd: number; spent: { month: string; usd: number }; key?: string; intro?: string; outro?: string; captions?: CaptionStyle };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const month = () => new Date().toISOString().slice(0, 7);

function load(): Stored {
  try {
    const s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as Stored;
    if (s.spent.month !== month()) s.spent = { month: month(), usd: 0 };
    return s;
  } catch {
    return { capUsd: 5, spent: { month: month(), usd: 0 } };
  }
}
const save = (s: Stored) => fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));

export function getSettings(): Settings {
  const s = load();
  return { capUsd: s.capUsd, spent: s.spent, hasKey: !!s.key || !!process.env.ANTHROPIC_API_KEY, intro: s.intro, outro: s.outro, captions: cleanCaptions(s.captions) };
}

export function setSettings(capUsd: number, apiKey?: string) {
  const s = load();
  if (!(capUsd >= 0)) throw new Error('Limite inválido');
  s.capUsd = capUsd;
  if (apiKey) s.key = safeStorage.encryptString(apiKey.trim()).toString('base64');
  save(s);
}

// Videos that open (intro) and close (outro) every exported short; undefined removes one.
export function setClip(kind: 'intro' | 'outro', file?: string) {
  const s = load();
  s[kind] = file;
  save(s);
}

export function setCaptions(c: Partial<CaptionStyle>) {
  const s = load();
  s.captions = cleanCaptions(c);
  save(s);
}

function client() {
  const s = load();
  if (s.spent.usd >= s.capUsd)
    throw new Error(`Limite mensal atingido (${s.spent.usd.toFixed(2)} $ de ${s.capUsd} $). Aumenta-o nas Definições.`);
  // No stored key → the SDK falls back to ANTHROPIC_API_KEY or `ant auth login`.
  return s.key ? new Anthropic({ apiKey: safeStorage.decryptString(Buffer.from(s.key, 'base64')) }) : new Anthropic();
}

function charge(usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) {
  const s = load();
  const input = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) * 0.1 + (usage.cache_creation_input_tokens ?? 0) * 1.25;
  s.spent.usd += (input * USD_PER_MTOK.input + usage.output_tokens * USD_PER_MTOK.output) / 1e6;
  save(s);
}

async function ask<T extends z.ZodType>(schema: T, system: string, content: Anthropic.Beta.BetaContentBlockParam[]): Promise<z.infer<T>> {
  const res = await client().beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content }],
  });
  charge(res.usage);
  if (res.stop_reason === 'refusal') throw new Error('O Shorts não conseguiu tratar este pedido. Tenta reformular a intenção.');
  if (!res.parsed_output) throw new Error(`Resposta incompleta do Shorts (${res.stop_reason}).`);
  return res.parsed_output as z.infer<T>;
}

// ---------- Phase 3: pick the moments and write the narration ----------
const StorySchema = z.object({
  title: z.string(),
  description: z.string(),
  hashtags: z.array(z.string()),
  segments: z.array(z.object({
    video: z.number().int(),
    start: z.number(),
    end: z.number(),
    why: z.string(),
    crop: z.enum(['left', 'center', 'right']),
  })),
  lines: z.array(z.object({ text: z.string(), segment: z.number().int() })),
  introAt: z.number().int(),
});

export async function makeStory(p: Project): Promise<Story> {
  const maxFrames = Math.max(8, Math.floor(120 / p.videos.length)); // ~120 frames in total keeps the call cheap
  const content: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: 'text', text: `Intenção do autor:\n${p.intent.text}\n\nDuração-alvo: ${p.intent.targetSec} s. Tom: ${p.intent.tone}.` },
  ];
  for (const [i, v] of p.videos.entries()) {
    const lines = transcriptLines(v.words);
    content.push({
      type: 'text',
      text: `\n=== Vídeo ${i} (${v.duration.toFixed(1)} s, ${v.width}x${v.height}) ===\nFala:\n${lines.length ? lines.join('\n') : '(sem fala)'}\nImagens (t = segundos):`,
    });
    for (const f of await frames(v, path.join(p.dir, 'frames', String(i)), maxFrames)) {
      content.push({ type: 'text', text: `t=${f.t}` });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpg.toString('base64') } });
    }
  }
  const intro = load().intro;
  const introSec = intro && fs.existsSync(intro) ? (await probe(intro)).duration : 0;
  const story = await ask(
    StorySchema,
    `És um editor de vídeos curtos verticais (Reels, Shorts, TikTok). Recebes vídeos em bruto (fala transcrita com tempos e imagens de amostra) e a intenção do autor.
Monta a melhor história possível:
- Escolhe segmentos (vídeo, início, fim em segundos) pela ordem em que devem aparecer. Gancho forte nos primeiros 2 segundos. Cortes vivos, sem tempos mortos, sem cortar palavras a meio.
- A soma das durações deve ficar perto da duração-alvo.
- "crop": que parte da imagem mostrar ao cortar para 9:16 (left, center, right), conforme onde está a ação.
- "lines": frases curtas de narração que o autor vai gravar, cada uma ligada ao índice do segmento onde começa. Não narres por cima de segmentos onde a fala original já conta a história. Escreve na língua do autor.
- "why": uma frase a explicar a escolha do segmento.
- Metadados para publicar (Reels, Shorts, TikTok), na língua do autor: "title" curto e apelativo (até 60 caracteres, sem hashtags); "description" com 1 a 3 frases que dão vontade de ver, sem hashtags; "hashtags" com 3 a 8 hashtags relevantes, sem o "#".
${introSec
    ? `- "introAt": o autor tem um vídeo de intro (${introSec.toFixed(1)} s, a marca do canal) que entra uma vez no short. Diz quantos segmentos passam antes dela (0 = logo no início). Em regra fica melhor mostrar primeiro o gancho e só depois a intro, num corte natural (fim de frase, mudança de cena). A intro não conta para a duração-alvo.`
    : '- "introAt": não há intro; devolve 0.'}`,
    content,
  );
  return validateStory({ ...story, introAt: introSec ? story.introAt : undefined }, p);
}

// Model output is a trust boundary: clamp times and drop references that don't exist.
export function validateStory(s: Story, p: Pick<Project, 'videos'>): Story {
  const newIndex: number[] = []; // original segment index → index after dropping bad ones
  const segments: Story['segments'] = [];
  s.segments.forEach((g, i) => {
    const dur = p.videos[g.video]?.duration;
    if (dur === undefined) return;
    const start = Math.min(Math.max(0, g.start), dur);
    const end = Math.min(Math.max(start, g.end), dur);
    if (end - start < 0.3) return;
    newIndex[i] = segments.push({ ...g, start, end }) - 1;
  });
  const lines = s.lines
    .filter((l) => l.text.trim() && newIndex[l.segment] !== undefined)
    .map((l) => ({ ...l, segment: newIndex[l.segment] }));
  // introAt counts segments before the intro: recount only the ones kept.
  const introAt = s.introAt === undefined ? undefined : newIndex.filter((k, i) => k !== undefined && i < s.introAt!).length;
  const hashtags = s.hashtags?.map((h) => '#' + h.replace(/[#\s]/g, '')).filter((h) => h.length > 1);
  return { title: s.title, description: s.description, hashtags, segments, lines, introAt };
}

// ---------- Phase 4: pick the best take of each line ----------
const TakesSchema = z.object({ choices: z.array(z.object({ line: z.number().int(), take: z.number().int(), reason: z.string() })) });

export async function pickTakes(p: Project): Promise<Project['chosen']> {
  const lines = p.story?.lines ?? [];
  const text = lines
    .map((l, li) => {
      const takes = (p.takes[li] ?? []).map((t, ti) =>
        `  take ${ti}: "${t.words.map((w) => w.text).join(' ')}" | ${t.duration.toFixed(1)} s | volume ${t.lufs} LUFS | silêncio ${t.silence} s | começa a falar aos ${(t.words[0]?.t0 ?? 0).toFixed(1)} s`);
      return `Linha ${li}: "${l.text}"\n${takes.join('\n') || '  (sem takes)'}`;
    })
    .join('\n\n');
  const res = await ask(
    TakesSchema,
    `Escolhe o melhor take de narração de cada linha de um vídeo curto. Critérios por ordem: diz o texto do guião sem erros; sem hesitações ("hum", "eh", repetições, frases recomeçadas); ritmo vivo (pouco silêncio, sem pausa longa no início); volume adequado (perto de -16 LUFS, nunca abaixo de -30). Ignora linhas sem takes. "reason" numa frase curta.`,
    [{ type: 'text', text }],
  );
  const chosen: Project['chosen'] = lines.map(() => ({ take: -1, reason: '' }));
  for (const c of res.choices) if (p.takes[c.line]?.[c.take]) chosen[c.line] = { take: c.take, reason: c.reason };
  return chosen;
}
