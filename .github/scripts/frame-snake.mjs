#!/usr/bin/env node
/**
 * Emoldura os SVGs da cobrinha (Platane/snk) em um painel visual coerente com o
 * portfólio do perfil: cabeçalho, legenda de intensidade, moldura, grade de pontos
 * e rodapé — em variantes para tema escuro e tema claro.
 *
 * Entrada : <inDir>/github-contribution-grid-snake-dark.svg
 *           <inDir>/github-contribution-grid-snake.svg
 * Saída   : <outDir>/... (padrão: mesmo diretório da entrada), escrita atômica (tmp + rename).
 *
 * Uso: node .github/scripts/frame-snake.mjs [inDir=dist] [outDir=inDir]
 *
 * No workflow, o snk (ação Docker) grava "dist/" como root; por isso a saída vai para
 * outro diretório ("framed/"), que o runner cria e o deploy publica.
 *
 * Se a entrada já estiver emoldurada (marcador data-framed="snake-panel"), ela é apenas
 * copiada quando outDir for diferente de inDir. Em caso de erro, o script termina com
 * código 1 e preserva os arquivos existentes.
 */

import { readFile, writeFile, rename, unlink, mkdir } from 'node:fs/promises';
import path from 'node:path';

const IN_DIR = path.resolve(process.argv[2] || 'dist');
const OUT_DIR = path.resolve(process.argv[3] || process.argv[2] || 'dist');
const FILES = [
  { name: 'github-contribution-grid-snake-dark.svg', theme: 'dark' },
  { name: 'github-contribution-grid-snake.svg', theme: 'light' },
];

const FONT = `.s{font-family:'Segoe UI','Helvetica Neue',Arial,sans-serif}.m{font-family:'Cascadia Code','JetBrains Mono',Consolas,'Courier New',monospace}text{text-rendering:geometricPrecision}`;

const THEMES = {
  dark: {
    bg0: '#070C17', bg1: '#0A1428', aura: '#2F7DFF', auraOp: '.24',
    dot: '#2E4B7C', dotOp: '.5',
    kicker: '#5CC8FF', title: '#F8FAFC', meta: '#8FA6C4', dim: '#5E7699', faint: '#4C6284',
    line: '#1B2C4B', edge: ['#4C93FF', '#1C2F52', '#38BDF8'],
    holes: ['#0F1B2D', '#0C2F5E', '#1554AD', '#2F7DFF', '#8CC8FF'],
    snake: '#38BDF8',
  },
  light: {
    bg0: '#F4F8FE', bg1: '#E9F1FC', aura: '#7FB2FF', auraOp: '.35',
    dot: '#A9BEDC', dotOp: '.55',
    kicker: '#1D4ED8', title: '#0B1B35', meta: '#4B6185', dim: '#6B82A6', faint: '#7A90B0',
    line: '#C6D6EC', edge: ['#7FB2FF', '#C3D5EC', '#2F7DFF'],
    holes: ['#E8EEF7', '#C7DCFF', '#7FB2FF', '#2F82F0', '#0B3D91'],
    snake: '#1D4ED8',
  },
};

function unwrapSnake(raw, name) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('<svg')) throw new Error(`${name}: não parece ser um SVG`);
  if (!trimmed.endsWith('</svg>')) throw new Error(`${name}: SVG incompleto`);
  const open = trimmed.match(/^<svg\b[^>]*>/);
  if (!open) throw new Error(`${name}: tag <svg> inválida`);
  const inner = trimmed.slice(open[0].length, -'</svg>'.length).trim();
  if (!inner) throw new Error(`${name}: SVG sem conteúdo`);
  return inner;
}

function buildPanel(inner, theme) {
  const c = THEMES[theme];
  const W = 880, H = 344;
  const holes = c.holes.map((color, i) => `<rect x="${716 + i * 15}" y="58" width="11" height="11" rx="3" fill="${color}"/>`).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="fs-t fs-d" data-framed="snake-panel">
<title id="fs-t">Painel de contribuições — cobrinha percorrendo o gráfico de devluqeta</title>
<desc id="fs-d">Painel visual com a animação da cobrinha (Platane/snk) percorrendo o gráfico de contribuições de devluqeta nos últimos 12 meses. Cada célula representa um dia de contribuição, do tom mais claro (menos) ao mais forte (mais). Gerado diariamente por GitHub Actions e publicado no branch output.</desc>
<style>${FONT}</style>
<defs>
<linearGradient id="fs-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c.bg0}"/><stop offset=".55" stop-color="${c.bg0}"/><stop offset="1" stop-color="${c.bg1}"/></linearGradient>
<radialGradient id="fs-aura" cx=".88" cy="0" r=".85"><stop offset="0" stop-color="${c.aura}" stop-opacity="${c.auraOp}"/><stop offset=".6" stop-color="${c.aura}" stop-opacity="0"/></radialGradient>
<linearGradient id="fs-top" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${c.edge[0]}" stop-opacity="0"/><stop offset=".42" stop-color="${c.edge[0]}"/><stop offset=".6" stop-color="${c.edge[2]}"/><stop offset="1" stop-color="${c.edge[2]}" stop-opacity="0"/></linearGradient>
<linearGradient id="fs-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c.edge[0]}" stop-opacity=".75"/><stop offset=".45" stop-color="${c.edge[1]}"/><stop offset="1" stop-color="${c.edge[2]}" stop-opacity=".55"/></linearGradient>
<pattern id="fs-dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1.2" cy="1.2" r="1" fill="${c.dot}" opacity="${c.dotOp}"/></pattern>
<clipPath id="fs-clip"><rect x="0" y="0" width="${W}" height="${H}" rx="22"/></clipPath>
</defs>

<g clip-path="url(#fs-clip)">
<rect width="${W}" height="${H}" fill="url(#fs-bg)"/>
<rect width="${W}" height="${H}" fill="url(#fs-dots)"/>
<rect width="${W}" height="${H}" fill="url(#fs-aura)"/>
<rect x="0" y="0" width="${W}" height="2" fill="url(#fs-top)" opacity=".9"/>
<path d="M21 11V21H11" fill="none" stroke="${c.edge[0]}" stroke-width="1.5" stroke-linecap="round" opacity=".65"/>
<path d="M${W - 21} ${H - 11}V${H - 21}H${W - 11}" fill="none" stroke="${c.edge[2]}" stroke-width="1.5" stroke-linecap="round" opacity=".55"/>
</g>

<text x="28" y="38" class="m" font-size="13.5" font-weight="700" letter-spacing="1.8" fill="${c.kicker}">CONTRIBUIÇÕES // GRAPH</text>
<text x="852" y="38" class="m" font-size="12" letter-spacing="1" fill="${c.meta}" text-anchor="end">DEVLuqeta // ÚLTIMOS 12 MESES</text>
<text x="28" y="74" class="s" font-size="26" font-weight="700" fill="${c.title}">Ritmo de contribuição</text>
<text x="684" y="68" class="m" font-size="10.5" fill="${c.dim}" text-anchor="end">menos</text>
${holes}
<text x="852" y="68" class="m" font-size="10.5" fill="${c.dim}" text-anchor="end">mais</text>
<line x1="28" y1="90" x2="852" y2="90" stroke="${c.line}" stroke-width="1"/>

<svg x="14" y="96" width="852" height="186" viewBox="-16 -32 880 192" preserveAspectRatio="xMidYMid meet">
${inner}
</svg>

<line x1="28" y1="298" x2="852" y2="298" stroke="${c.line}" stroke-width="1"/>
<circle cx="34" cy="318" r="3" fill="${c.snake}"/>
<text x="46" y="322" class="m" font-size="11" fill="${c.dim}">cada célula = 1 dia de contribuição · a cobrinha percorre o histórico</text>
<text x="852" y="322" class="m" font-size="11" fill="${c.dim}" text-anchor="end">GitHub Actions · branch output</text>

<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="21.25" fill="none" stroke="url(#fs-edge)" stroke-width="1.5"/>
</svg>`;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const sameDir = path.resolve(IN_DIR) === path.resolve(OUT_DIR);
  const outputs = [];
  for (const file of FILES) {
    const src = path.join(IN_DIR, file.name);
    const dest = path.join(OUT_DIR, file.name);
    const raw = await readFile(src, 'utf8');
    if (raw.includes('data-framed="snake-panel"')) {
      if (sameDir) {
        console.log(`${file.name}: já está emoldurado, mantendo.`);
        continue;
      }
      outputs.push({ dest, panel: raw, name: file.name, label: 'já estava emoldurado, copiado' });
      continue;
    }
    const inner = unwrapSnake(raw, file.name);
    if (!/class="c\b|class='c\b|--c0/.test(inner)) throw new Error(`${file.name}: conteúdo da cobrinha não reconhecido`);
    const panel = buildPanel(inner, file.theme);
    if (!panel.startsWith('<svg') || !panel.trimEnd().endsWith('</svg>')) throw new Error(`${file.name}: painel inválido`);
    if (/undefined|NaN/.test(panel)) throw new Error(`${file.name}: valor inválido no painel`);
    outputs.push({ dest, panel, name: file.name, label: 'emoldurado' });
  }

  for (const { dest, panel, name, label } of outputs) {
    const tmp = `${dest}.framed.tmp`;
    await writeFile(tmp, panel, 'utf8');
    if (sameDir) {
      try {
        await rename(tmp, dest);
      } catch {
        await unlink(dest).catch(() => {});
        await rename(tmp, dest);
      }
    } else {
      await rename(tmp, dest);
    }
    console.log(`${name}: ${label} (${Buffer.byteLength(panel, 'utf8')} bytes) -> ${path.relative(process.cwd(), dest) || dest}`);
  }
}

main().catch((error) => {
  console.error(`Falha ao emoldurar a cobrinha (arquivos anteriores preservados): ${error.message}`);
  process.exitCode = 1;
});
