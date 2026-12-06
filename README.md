# Shorts

Editor rápido de vídeos curtos verticais (Instagram, YouTube, TikTok) com IA.

1. **Importar**: arrastas os vídeos; a fala é transcrita localmente (Whisper).
2. **Intenção**: gravas ou escreves o que queres que o vídeo seja.
3. **História**: o Claude vê as transcrições e imagens de amostra e escolhe os segmentos e a narração.
4. **Narração**: gravas vários takes de cada linha; o Claude escolhe o melhor.
5. **Exportar**: MP4 1080×1920 com narração, som original a baixar por baixo da voz e legendas.

## Preparar (uma vez)

```bash
npm install
```

Mac: o `whisper-cli` tem de estar em `bin/` (ou no PATH). Num Mac com chip Apple basta `brew install whisper-cpp`. Em Macs Intel o Homebrew já não tem pacotes prontos, por isso compila-se a partir do código ([whisper.cpp](https://github.com/ggml-org/whisper.cpp)) com `cmake` e copia-se `build/bin/whisper-cli` para `bin/`. Se as Command Line Tools não encontrarem os cabeçalhos C++, junta `-DCMAKE_CXX_FLAGS="-isystem $(xcrun --show-sdk-path)/usr/include/c++/v1"`.

No Windows: descarrega `whisper-bin-x64.zip` das releases de whisper.cpp no GitHub e põe `whisper-cli.exe` (e as DLLs) em `bin/`.
O modelo de transcrição (`ggml-small`, 466 MB) descarrega sozinho na primeira transcrição.

Chave da API: em **Definições** na app, ou `ANTHROPIC_API_KEY` no ambiente, ou `ant auth login`.
Limite de gastos: define um teto mensal na app **e** no workspace da chave na Claude Console (é esse que a Anthropic impõe).

## Correr

```bash
npm start
npm test
npm run dist   # instalador .dmg / .exe (copia antes o whisper-cli para bin/)
```

Os projetos ficam em `~/Library/Application Support/shorts/projects/` (Mac) ou `%APPDATA%\shorts\projects\` (Windows).

## Instalador para Windows (automático)

O GitHub gera o instalador numa máquina Windows (`.github/workflows/windows.yml`):

1. Faz commit das alterações e cria a etiqueta da nova versão (o número sai da etiqueta, não é preciso mexer no `package.json`):

```bash
git tag v0.3.0 && git push && git push --tags
```

2. Em poucos minutos, o `Shorts Setup 0.3.0.exe` aparece em **Releases** no GitHub.

Uma etiqueta sem commits novos gera um instalador com o mesmo código da versão anterior.

A app não está assinada: na instalação o Windows mostra "O Windows protegeu o PC" → "Mais informações" → "Executar mesmo assim".
