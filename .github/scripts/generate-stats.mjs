#!/usr/bin/env node
/**
 * Gerador próprio dos cards do perfil GitHub de devluqeta.
 *
 * Fontes de dados (todas oficiais/públicas do GitHub):
 *  - API REST  /users/:user, /users/:user/repos, /repos/:owner/:repo/languages, /releases/latest
 *  - API GraphQL contributionsCollection (métricas de commits/PRs/issues/reviews dos últimos 12 meses)
 *  - Página pública de contribuições (https://github.com/users/:user/contributions), o mesmo
 *    gráfico exibido no perfil — usada para o calendário de 12 meses, sequências e totais.
 *    Se a leitura dessa página falhar, o calendário do GraphQL é usado como fallback.
 *
 * Nada é inventado: se uma métrica não puder ser obtida, ela não é exibida.
 * Se qualquer etapa crítica falhar, o script termina com erro e NÃO sobrescreve os
 * arquivos já existentes em assets/cards.
 *
 * Uso: GITHUB_TOKEN=... node .github/scripts/generate-stats.mjs
 */

import { mkdir, writeFile, rename, unlink, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'assets', 'cards');
const USER = process.env.PROFILE_USER || 'devluqeta';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const API = 'https://api.github.com';
const UA = 'devluqeta-profile-stats/1.0';

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const nf = new Intl.NumberFormat('pt-BR');

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortDate(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]}`;
}

function monthYear(iso) {
  const [y, m] = iso.split('-').map(Number);
  return `${MONTHS[m - 1]}/${y}`;
}

function longDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
}

function longMonthYear(iso) {
  const [y, m] = iso.split('-').map(Number);
  const full = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  return `${full[m - 1]} de ${y}`;
}

function formatBytes(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2).replace('.', ',')} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${bytes} B`;
}

function pct(value, total) {
  return `${((value / total) * 100).toFixed(1).replace('.', ',')}%`;
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

async function withRetry(url, options, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
      if (res.ok) return res;
      if (res.status === 404) return null;
      const transient = res.status === 403 || res.status === 429 || res.status >= 500;
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status} em ${url.replace(/\?.*$/, '')}${body ? ` — ${body.slice(0, 160)}` : ''}`);
      err.transient = transient;
      throw err;
    } catch (error) {
      lastError = error;
      if (attempt < retries && (error.transient || error.name === 'TimeoutError' || error.name === 'TypeError')) {
        await sleep(attempt * 1500);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function apiGet(endpoint) {
  const res = await withRetry(`${API}${endpoint}`, {
    headers: {
      'User-Agent': UA,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  });
  return res ? res.json() : null;
}

async function apiGraphql(query, variables) {
  if (!TOKEN) return null;
  const res = await withRetry(`${API}/graphql`, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res) return null;
  const json = await res.json();
  if (json.errors?.length) throw new Error(`GraphQL: ${json.errors[0].message}`);
  return json.data;
}

async function fetchPublicContributionsPage() {
  const res = await withRetry(`https://github.com/users/${USER}/contributions`, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
  });
  if (!res) throw new Error('Página pública de contribuições não encontrada');
  return res.text();
}

/* ------------------------------------------------------------------ */
/* Coleta de dados                                                     */
/* ------------------------------------------------------------------ */

function attr(tag, name) {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`));
  return m ? m[1] : null;
}

function parseContributionsHtml(html) {
  const tips = new Map();
  for (const m of html.matchAll(/<tool-tip\b[^>]*\bfor="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/g)) {
    tips.set(m[1], m[2].trim());
  }
  const days = [];
  for (const m of html.matchAll(/<td\b[^>]*>/g)) {
    const tag = m[0];
    const date = attr(tag, 'data-date');
    const id = attr(tag, 'id');
    const level = attr(tag, 'data-level');
    if (!date || !id || level === null) continue;
    const tip = tips.get(id) || '';
    let count;
    if (/^No contributions/i.test(tip)) count = 0;
    else {
      const n = tip.match(/^(\d[\d,]*)\s+contributions?/i);
      if (!n) continue;
      count = Number(n[1].replace(/,/g, ''));
    }
    days.push({ date, count, level: Number(level) });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  return days;
}

function validateDays(days) {
  if (!Array.isArray(days) || days.length < 350 || days.length > 380) return false;
  for (let i = 0; i < days.length; i += 1) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(days[i].date)) return false;
    if (!Number.isFinite(days[i].count) || days[i].count < 0) return false;
    if (i > 0) {
      const prev = new Date(`${days[i - 1].date}T00:00:00Z`).getTime();
      const cur = new Date(`${days[i].date}T00:00:00Z`).getTime();
      if (cur - prev !== 86400000) return false;
    }
  }
  return days.some((d) => d.count > 0);
}

async function getContributions() {
  // 1) Calendário público (idêntico ao exibido no perfil)
  try {
    const html = await fetchPublicContributionsPage();
    const days = parseContributionsHtml(html);
    if (validateDays(days)) return { days, source: 'public-profile' };
    console.warn('Aviso: calendário público veio incompleto; usando fallback do GraphQL.');
  } catch (error) {
    console.warn(`Aviso: não foi possível ler o calendário público (${error.message}); usando fallback do GraphQL.`);
  }
  // 2) Fallback: GraphQL contributionsCollection
  const data = await apiGraphql(
    `query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar { weeks { contributionDays { date contributionCount } } }
        }
      }
    }`,
    { login: USER },
  );
  const weeks = data?.user?.contributionsCollection?.contributionCalendar?.weeks;
  if (!weeks) throw new Error('Não foi possível obter o calendário de contribuições.');
  const days = weeks
    .flatMap((w) => w.contributionDays)
    .map((d) => ({ date: d.date, count: d.contributionCount, level: Math.min(4, d.contributionCount > 0 ? Math.ceil(Math.log2(d.contributionCount + 1)) : 0) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!validateDays(days)) throw new Error('Calendário de contribuições inválido.');
  return { days, source: 'graphql' };
}

function computeContributionStats(days) {
  const last = days[days.length - 1];
  const total = days.reduce((sum, d) => sum + d.count, 0);
  const activeDays = days.filter((d) => d.count > 0).length;

  // maior sequência
  let longest = 0;
  let longestStart = null;
  let longestEnd = null;
  let run = 0;
  let runStart = null;
  for (const day of days) {
    if (day.count > 0) {
      if (run === 0) runStart = day.date;
      run += 1;
      if (run > longest) {
        longest = run;
        longestStart = runStart;
        longestEnd = day.date;
      }
    } else {
      run = 0;
      runStart = null;
    }
  }

  const peak = days.reduce((best, d) => (d.count > best.count ? d : best), days[0]);

  // totais por mês (últimos 12 meses de calendário, terminando no mês do último dia)
  const lastMonthKey = last.date.slice(0, 7);
  const monthKeys = [];
  {
    let [y, m] = lastMonthKey.split('-').map(Number);
    for (let i = 0; i < 12; i += 1) {
      monthKeys.unshift(`${y}-${String(m).padStart(2, '0')}`);
      m -= 1;
      if (m === 0) { m = 12; y -= 1; }
    }
  }
  const monthMap = new Map(monthKeys.map((k) => [k, 0]));
  for (const day of days) {
    const key = day.date.slice(0, 7);
    if (monthMap.has(key)) monthMap.set(key, monthMap.get(key) + day.count);
  }
  const months = monthKeys.map((key) => ({
    key,
    label: MONTHS[Number(key.slice(5, 7)) - 1],
    year: Number(key.slice(0, 4)),
    total: monthMap.get(key),
  }));
  const peakMonth = months.reduce((best, m) => (m.total > best.total ? m : best), months[0]);


  return {
    first: days[0].date,
    last: last.date,
    total,
    activeDays,
    daysCount: days.length,
    longest,
    longestStart,
    longestEnd,
    peak,
    months,
    peakMonth,
  };
}

async function getContributionTypes() {
  try {
    const data = await apiGraphql(
      `query($login: String!) {
        user(login: $login) {
          contributionsCollection {
            totalCommitContributions
            totalIssueContributions
            totalPullRequestContributions
            totalPullRequestReviewContributions
          }
        }
      }`,
      { login: USER },
    );
    const c = data?.user?.contributionsCollection;
    if (!c) return null;
    return {
      commits: c.totalCommitContributions,
      issues: c.totalIssueContributions,
      pullRequests: c.totalPullRequestContributions,
      reviews: c.totalPullRequestReviewContributions,
    };
  } catch (error) {
    console.warn(`Aviso: métricas por tipo de contribuição indisponíveis (${error.message}).`);
    return null;
  }
}

async function getProfile() {
  const profile = await apiGet(`/users/${USER}`);
  if (!profile) throw new Error(`Perfil público não encontrado: ${USER}`);
  return profile;
}

async function getRepos() {
  const repos = await apiGet(`/users/${USER}/repos?per_page=100&type=owner&sort=pushed&direction=desc`);
  if (!Array.isArray(repos)) throw new Error('Não foi possível listar os repositórios públicos.');
  return repos.filter((r) => !r.fork && !r.private && r.name !== USER);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function getLanguageTotals(repos) {
  const perRepo = await mapLimit(repos, 4, async (repo) => {
    const langs = await apiGet(`/repos/${USER}/${repo.name}/languages`);
    return { repo: repo.name, langs: langs || {} };
  });
  const totals = new Map();
  for (const { langs } of perRepo) {
    for (const [name, bytes] of Object.entries(langs)) {
      totals.set(name, (totals.get(name) || 0) + bytes);
    }
  }
  const all = [...totals.entries()]
    .map(([name, bytes]) => ({ name, bytes }))
    .sort((a, b) => b.bytes - a.bytes);
  const sum = all.reduce((acc, l) => acc + l.bytes, 0);
  if (!all.length || sum <= 0) throw new Error('Não foi possível calcular as linguagens dos repositórios.');
  return { all, totalBytes: sum, repoCount: repos.length };
}

async function getLatestRelease(repo) {
  try {
    const release = await apiGet(`/repos/${USER}/${repo}/releases/latest`);
    return release?.tag_name || null;
  } catch {
    return null;
  }
}


/* ------------------------------------------------------------------ */
/* SVG — moldura e tipografia                                          */
/* ------------------------------------------------------------------ */

const FONT_CSS = `.s{font-family:'Segoe UI','Helvetica Neue',Arial,sans-serif}.m{font-family:'Cascadia Code','JetBrains Mono',Consolas,'Courier New',monospace}text{text-rendering:geometricPrecision}`;

function cardOpen({ id, w, h, title, desc }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="${id}-t ${id}-d">
<title id="${id}-t">${esc(title)}</title>
<desc id="${id}-d">${esc(desc)}</desc>
<style>${FONT_CSS}</style>`;
}

function cardDefs(id, w, h) {
  return `<defs>
<linearGradient id="${id}-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0A1120"/><stop offset=".5" stop-color="#060A14"/><stop offset="1" stop-color="#0A1528"/></linearGradient>
<linearGradient id="${id}-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4C93FF" stop-opacity=".7"/><stop offset=".45" stop-color="#1C2F52"/><stop offset="1" stop-color="#38BDF8" stop-opacity=".45"/></linearGradient>
<linearGradient id="${id}-top" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".4" stop-color="#7DD3FC"/><stop offset=".6" stop-color="#38BDF8"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
<radialGradient id="${id}-aura" cx=".88" cy="0" r=".85"><stop offset="0" stop-color="#2F7DFF" stop-opacity=".22"/><stop offset=".55" stop-color="#1D4ED8" stop-opacity=".06"/><stop offset="1" stop-color="#1D4ED8" stop-opacity="0"/></radialGradient>
<pattern id="${id}-dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1.2" cy="1.2" r="1" fill="#2E4B7C" opacity=".42"/></pattern>
<clipPath id="${id}-clip"><rect x="0" y="0" width="${w}" height="${h}" rx="22"/></clipPath>
</defs>`;
}

function cardFrame(id, w, h) {
  return `<g clip-path="url(#${id}-clip)">
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-bg)"/>
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-aura)"/>
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-dots)" opacity=".55"/>
<rect x="0" y="0" width="${w}" height="2" fill="url(#${id}-top)" opacity=".9"/>
<path d="M22 12V22H12" fill="none" stroke="#4C93FF" stroke-width="1.6" stroke-linecap="round" opacity=".65"/>
<path d="M${w - 22} ${h - 12}V${h - 22}H${w - 12}" fill="none" stroke="#38BDF8" stroke-width="1.6" stroke-linecap="round" opacity=".55"/>
</g>
<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="21.25" fill="none" stroke="url(#${id}-edge)" stroke-width="1.5"/>`;
}

function hairline(x1, x2, y) {
  return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#1B2C4B" stroke-width="1"/>`;
}

function kicker(x, y, text, size = 13.5) {
  return `<text x="${x}" y="${y}" class="m" font-size="${size}" font-weight="700" letter-spacing="1.8" fill="#5CC8FF">${esc(text)}</text>`;
}

function metaRight(x, y, text, size = 12) {
  return `<text x="${x}" y="${y}" class="m" font-size="${size}" letter-spacing="1" fill="#7089AD" text-anchor="end">${esc(text)}</text>`;
}

/* ------------------------------------------------------------------ */
/* Card 1 — Visão geral                                                */
/* ------------------------------------------------------------------ */

function buildOverview(d) {
  const id = 'ov';
  const w = 640;
  const h = 352;
  const updated = `ATUALIZADO EM ${longDate(d.today).toUpperCase()}`;
  const desc = `Resumo real do GitHub de ${USER}: ${nf.format(d.stats.total)} contribuições nos últimos 12 meses, ${d.stats.activeDays} dias ativos, maior sequência de ${d.stats.longest} dias, ${d.profile.public_repos} repositórios públicos.`;

  const colsX = [282, 448];
  const rowsY = [
    { label: 92, value: 136 },
    { label: 196, value: 240 },
  ];

  const tiles = [];
  if (d.types && Number.isFinite(d.types.commits)) {
    tiles.push({ label: 'COMMITS (12M)', value: nf.format(d.types.commits), unit: '' });
  } else {
    tiles.push({ label: 'SEGUIDORES', value: nf.format(d.profile.followers), unit: '' });
  }
  tiles.push({ label: 'DIAS ATIVOS', value: nf.format(d.stats.activeDays), unit: `de ${d.stats.daysCount}` });
  tiles.push({ label: 'MAIOR SEQUÊNCIA', value: nf.format(d.stats.longest), unit: d.stats.longest === 1 ? 'dia' : 'dias' });
  tiles.push({ label: 'REPOS PÚBLICOS', value: nf.format(d.profile.public_repos), unit: '' });

  const tilesSvg = tiles
    .map((tile, i) => {
      const x = colsX[i % 2];
      const y = rowsY[Math.floor(i / 2)];
      const valueFont = tile.value.length > 3 ? 32 : 38;
      return `<g>
<rect x="${x}" y="${y.label - 12}" width="3" height="58" rx="1.5" fill="#2F7DFF" opacity=".85"/>
<text x="${x + 14}" y="${y.label}" class="m" font-size="13.5" letter-spacing="1.1" fill="#8FA6C4">${esc(tile.label)}</text>
<text x="${x + 14}" y="${y.value}" class="s" font-size="${valueFont}" font-weight="700" fill="#F8FAFC">${esc(tile.value)}${tile.unit ? `<tspan class="s" font-size="15" font-weight="600" fill="#8FA6C4" dx="7">${esc(tile.unit)}</tspan>` : ''}</text>
</g>`;
    })
    .join('\n');

  const since = Number.isFinite(d.profile.created_at?.length) ? longMonthYear(d.profile.created_at.slice(0, 10)) : null;

  return `${cardOpen({ id, w, h, title: 'GitHub em números — visão geral', desc })}
${cardDefs(id, w, h)}
<defs>
<linearGradient id="ov-num" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#7CC4FF"/></linearGradient>
<linearGradient id="ov-div" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".5" stop-color="#3B82F6" stop-opacity=".7"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
</defs>
${cardFrame(id, w, h)}
${kicker(30, 40, 'GITHUB // TELEMETRIA')}
${metaRight(610, 40, updated)}
${hairline(30, 610, 56)}

<text x="30" y="162" class="s" font-size="96" font-weight="800" letter-spacing="-2" fill="url(#ov-num)">${esc(nf.format(d.stats.total))}</text>
<rect x="32" y="180" width="38" height="4" rx="2" fill="#38BDF8"/>
<text x="30" y="212" class="m" font-size="15" font-weight="700" letter-spacing="1.2" fill="#A9BDD9">CONTRIBUIÇÕES · 12 MESES</text>
<text x="30" y="238" class="s" font-size="15" fill="#7DD3FC">pico de ${nf.format(d.stats.peak.count)} em ${shortDate(d.stats.peak.date)}</text>

<line x1="262" y1="78" x2="262" y2="282" stroke="url(#ov-div)" stroke-width="1.5"/>
${tilesSvg}

${hairline(30, 610, 296)}
<text x="30" y="326" class="s" font-size="14.5" fill="#8FA6C4">${since ? `No GitHub desde ${esc(since)}` : `Perfil público de ${esc(USER)}`}</text>
<text x="610" y="326" class="m" font-size="12.5" fill="#5E7699" text-anchor="end">fonte: API + gráfico públicos</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Card 2 — Linguagens                                                 */
/* ------------------------------------------------------------------ */

const LANG_COLORS = ['#7CC4FF', '#3B82F6', '#2563EB', '#60A5FA', '#1D4ED8'];
const OTHER_COLOR = '#3F4F6B';

function buildLanguages(d) {
  const id = 'lg';
  const w = 640;
  const h = 396;
  const { all, totalBytes, repoCount } = d.languages;

  const top = all.slice(0, 5).map((l, i) => ({ ...l, color: LANG_COLORS[i] }));
  const rest = all.slice(5);
  const restBytes = rest.reduce((sum, l) => sum + l.bytes, 0);
  const rows = restBytes > 0 ? [...top, { name: 'Outros', bytes: restBytes, color: OTHER_COLOR, other: true }] : top;

  const barX = 30;
  const barY = 140;
  const barW = 580;
  const barH = 26;
  const gap = 3;

  // segmentos da barra empilhada
  const segs = [];
  let cursor = barX;
  rows.forEach((row, i) => {
    const raw = (row.bytes / totalBytes) * barW;
    const isLast = i === rows.length - 1;
    const width = isLast ? barX + barW - cursor : Math.max(8, raw - gap);
    segs.push(`<rect x="${cursor.toFixed(2)}" y="${barY}" width="${Math.max(4, width).toFixed(2)}" height="${barH}" fill="${row.color}"/>`);
    cursor += Math.max(8, raw - gap) + gap;
  });
  // garante que a barra termine exatamente em barX + barW
  if (cursor - gap < barX + barW) {
    segs.push(`<rect x="${(cursor - gap).toFixed(2)}" y="${barY}" width="${(barX + barW - (cursor - gap)).toFixed(2)}" height="${barH}" fill="${rows[rows.length - 1].color}"/>`);
  }

  // legenda em 2 colunas × 3 linhas
  const colX = [30, 320];
  const rowY = [212, 262, 312];
  const legend = rows
    .map((row, i) => {
      const x = colX[Math.floor(i / 3)];
      const y = rowY[i % 3];
      const name = row.other ? `Outros (${rest.length})` : row.name;
      return `<g>
<rect x="${x}" y="${y - 14}" width="13" height="13" rx="3.5" fill="${row.color}"/>
<text x="${x + 24}" y="${y}" class="s" font-size="20" font-weight="600" fill="#F1F5F9">${esc(name)}</text>
<text x="${x + 276}" y="${y}" class="m" font-size="18" font-weight="700" fill="${row.color === OTHER_COLOR ? '#A9BDD9' : '#9BD8FF'}" text-anchor="end">${esc(pct(row.bytes, totalBytes))}</text>
<text x="${x + 24}" y="${y + 19}" class="m" font-size="13" fill="#7089AD">${esc(formatBytes(row.bytes))} de código</text>
</g>`;
    })
    .join('\n');

  const restNames = rest.map((l) => l.name).join(', ');
  const desc = `Distribuição por bytes de código nos ${repoCount} repositórios com código: ${rows.map((r) => `${r.other ? 'Outros' : r.name} ${pct(r.bytes, totalBytes)}`).join(', ')}.`;

  return `${cardOpen({ id, w, h, title: 'Linguagens nos repositórios públicos', desc })}
${cardDefs(id, w, h)}
<defs>
<clipPath id="lg-bar"><rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="13"/></clipPath>
<linearGradient id="lg-shine" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity=".28"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
</defs>
${cardFrame(id, w, h)}
${kicker(30, 40, 'LINGUAGENS // VOLUME DE CÓDIGO')}
${metaRight(610, 40, `${repoCount} REPOS COM CÓDIGO`)}
${hairline(30, 610, 56)}

<text x="30" y="94" class="s" font-size="26" font-weight="700" fill="#F8FAFC">Distribuição por linguagem</text>
<text x="30" y="118" class="s" font-size="14.5" fill="#8FA6C4">Participação por bytes de código nos repositórios públicos</text>

<g clip-path="url(#lg-bar)">
${segs.join('\n')}
<rect x="${barX}" y="${barY}" width="${barW}" height="9" fill="url(#lg-shine)"/>
</g>

${legend}

${hairline(30, 610, 348)}
<text x="30" y="374" class="m" font-size="12.5" fill="#5E7699">Outros: ${esc(restNames || '—')}</text>
<text x="610" y="374" class="m" font-size="12.5" fill="#5E7699" text-anchor="end">total: ${esc(formatBytes(totalBytes))}</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Card 3 — Atividade mensal                                           */
/* ------------------------------------------------------------------ */

function buildActivity(d) {
  const id = 'ac';
  const w = 640;
  const h = 420;
  const { months, peak, activeDays, peakMonth } = d.stats;

  const chartX = 30;
  const chartW = 580;
  const baseY = 318;
  const topY = 152;
  const maxVal = Math.max(1, ...months.map((m) => m.total));
  const slot = chartW / months.length;
  const barW = 30;

  const gridLines = [0.25, 0.5, 0.75].map((frac) => {
    const y = baseY - frac * (baseY - topY);
    return `<line x1="${chartX}" y1="${y.toFixed(1)}" x2="${chartX + chartW}" y2="${y.toFixed(1)}" stroke="#1E3357" stroke-width="1" stroke-dasharray="3 6"/>`;
  }).join('\n');

  const bars = months.map((m, i) => {
    const cx = chartX + slot * i + slot / 2;
    const x = cx - barW / 2;
    const hgt = m.total > 0 ? Math.max(6, (m.total / maxVal) * (baseY - topY)) : 2;
    const y = baseY - hgt;
    const isPeak = m.key === peakMonth.key;
    const fill = isPeak ? 'url(#ac-bar-hot)' : 'url(#ac-bar)';
    const r = Math.min(6, hgt);
    const path = m.total > 0
      ? `M${x.toFixed(1)} ${baseY} V${(y + r).toFixed(1)} Q${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)} H${(x + barW - r).toFixed(1)} Q${(x + barW).toFixed(1)} ${y.toFixed(1)} ${(x + barW).toFixed(1)} ${(y + r).toFixed(1)} V${baseY} Z`
      : `M${x.toFixed(1)} ${baseY} V${baseY - 2} H${(x + barW).toFixed(1)} V${baseY} Z`;
    const valueY = y - 9;
    return `<g>
${isPeak ? `<rect x="${(x - 4).toFixed(1)}" y="${(y - 4).toFixed(1)}" width="${barW + 8}" height="${(hgt + 4).toFixed(1)}" rx="8" fill="#2F7DFF" opacity=".14"/>` : ''}
<path d="${path}" fill="${fill}"/>
<text x="${cx.toFixed(1)}" y="${valueY.toFixed(1)}" class="m" font-size="14" font-weight="${isPeak ? 700 : 500}" fill="${isPeak ? '#D6EEFF' : m.total === 0 ? '#4B6285' : '#B9CDE8'}" text-anchor="middle">${nf.format(m.total)}</text>
<text x="${cx.toFixed(1)}" y="342" class="m" font-size="14.5" font-weight="${isPeak ? 700 : 500}" fill="${isPeak ? '#7DD3FC' : '#8FA6C4'}" text-anchor="middle">${esc(m.label)}</text>
</g>`;
  }).join('\n');

  const firstMonth = months[0];
  const lastMonth = months[months.length - 1];
  const rangeLabel = firstMonth.year === lastMonth.year
    ? `${firstMonth.label} – ${lastMonth.label} de ${lastMonth.year}`
    : `${firstMonth.label}/${firstMonth.year} – ${lastMonth.label}/${lastMonth.year}`;
  const desc = `Contribuições mês a mês (${rangeLabel}): ${months.map((m) => `${m.label} ${m.total}`).join(', ')}. Pico de ${peak.count} contribuições em ${shortDate(peak.date)}; ${activeDays} dias com contribuição.`;

  return `${cardOpen({ id, w, h, title: 'Contribuições mês a mês', desc })}
${cardDefs(id, w, h)}
<defs>
<linearGradient id="ac-bar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5FA8FF"/><stop offset="1" stop-color="#1D4ED8"/></linearGradient>
<linearGradient id="ac-bar-hot" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#BAE6FD"/><stop offset=".45" stop-color="#38BDF8"/><stop offset="1" stop-color="#2563EB"/></linearGradient>
<linearGradient id="ac-base" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".5" stop-color="#4C93FF" stop-opacity=".8"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
</defs>
${cardFrame(id, w, h)}
${kicker(30, 40, 'ATIVIDADE // ÚLTIMOS 12 MESES')}
${metaRight(610, 40, `PICO: ${nf.format(peak.count)} EM ${shortDate(peak.date).toUpperCase()} ${peak.date.slice(0, 4)}`)}
${hairline(30, 610, 56)}

<text x="30" y="92" class="s" font-size="26" font-weight="700" fill="#F8FAFC">Contribuições mês a mês</text>
<text x="30" y="116" class="s" font-size="14.5" fill="#8FA6C4">Calendário público do GitHub · ${esc(rangeLabel)}</text>

${gridLines}
<line x1="${chartX}" y1="${baseY}" x2="${chartX + chartW}" y2="${baseY}" stroke="url(#ac-base)" stroke-width="1.5"/>
${bars}

${hairline(30, 610, 366)}
<text x="30" y="392" class="s" font-size="14.5" fill="#9FB3D1">Mês mais ativo: <tspan font-weight="700" fill="#E2ECFA">${esc(peakMonth.label)} (${nf.format(peakMonth.total)})</tspan> · pico diário: <tspan font-weight="700" fill="#E2ECFA">${nf.format(peak.count)} em ${esc(shortDate(peak.date))}</tspan></text>
<text x="610" y="392" class="m" font-size="13" fill="#7DD3FC" text-anchor="end">${nf.format(activeDays)} dias ativos</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Cards de projetos em destaque                                       */
/* ------------------------------------------------------------------ */

const PROJECTS = [
  {
    repo: 'cabra',
    index: '01',
    kicker: 'DESKTOP · IA · OPEN SOURCE',
    title: 'Cabra',
    desc: ['Centro de controle desktop para provedores,', 'modelos, cotas, agentes e mascotes de IA.'],
    tech: ['Electron', 'React', 'TypeScript', 'Vite', 'MIT'],
    motif: 'cabra',
  },
  {
    repo: 'noticias-juridicas-feed',
    index: '02',
    kicker: 'DADOS PÚBLICOS · AUTOMAÇÃO',
    title: 'Notícias Jurídicas',
    desc: ['Coleta automática e publicação em JSON das', 'notícias oficiais do TRF3, STJ e STF.'],
    tech: ['Node.js', 'TypeScript', 'Cheerio', 'GitHub Actions'],
    motif: 'noticias',
  },
  {
    repo: 'Feira-Etec',
    index: '03',
    kicker: 'WEB · EDUCAÇÃO · PHP',
    title: 'Feira ETEC 2024',
    desc: ['Cadastro de visitantes da Feira de Ciências da', 'ETEC 2024, com triagem e aviso via WhatsApp.'],
    tech: ['PHP', 'MySQL', 'JavaScript', 'Bootstrap'],
    motif: 'feira',
  },
];

function motifCabra(cx, cy) {
  return `<g transform="translate(${cx} ${cy})">
<ellipse cx="6" cy="10" rx="86" ry="70" fill="#2F7DFF" opacity=".10"/>
<g transform="rotate(5 10 14)">
<rect x="-52" y="-30" width="134" height="92" rx="14" fill="#0B1A33" stroke="#2A4A7E" stroke-width="1.5" opacity=".9"/>
</g>
<g transform="rotate(-5 -6 -2)">
<rect x="-74" y="-58" width="142" height="98" rx="14" fill="url(#pj-win)" stroke="#4C93FF" stroke-width="1.6"/>
<circle cx="-58" cy="-42" r="3.2" fill="#FF1738"/><circle cx="-46" cy="-42" r="3.2" fill="#38BDF8"/><circle cx="-34" cy="-42" r="3.2" fill="#2F7DFF"/>
<line x1="-74" y1="-32" x2="68" y2="-32" stroke="#24406E" stroke-width="1.2"/>
<rect x="-62" y="-16" width="76" height="7" rx="3.5" fill="#1C3A66"/>
<rect x="-62" y="-16" width="46" height="7" rx="3.5" fill="#38BDF8"/>
<circle cx="-12" cy="-12.5" r="6" fill="#E0F2FF" stroke="#2F7DFF" stroke-width="2"/>
<rect x="-62" y="4" width="96" height="7" rx="3.5" fill="#1C3A66"/>
<rect x="-62" y="4" width="68" height="7" rx="3.5" fill="#2F7DFF"/>
<circle cx="10" cy="7.5" r="6" fill="#E0F2FF" stroke="#2F7DFF" stroke-width="2"/>
<rect x="-62" y="24" width="58" height="7" rx="3.5" fill="#1C3A66"/>
<rect x="-62" y="24" width="28" height="7" rx="3.5" fill="#4C93FF"/>
</g>
<circle cx="58" cy="-42" r="19" fill="url(#pj-orb)"/>
<circle cx="58" cy="-42" r="25" fill="none" stroke="#38BDF8" stroke-width="1.3" stroke-dasharray="4 5" opacity=".8"/>
<circle cx="58" cy="-42" r="32" fill="none" stroke="#FF1738" stroke-width="1.2" opacity=".5"/>
<circle cx="82" cy="-60" r="4.5" fill="#FF1738"/>
<circle cx="82" cy="-60" r="8.5" fill="#FF1738" opacity=".22"/>
</g>`;
}

function motifNoticias(cx, cy) {
  return `<g transform="translate(${cx} ${cy})">
<ellipse cx="0" cy="6" rx="84" ry="70" fill="#2F7DFF" opacity=".10"/>
<g transform="rotate(-14 -52 -10)">
<rect x="-70" y="-34" width="36" height="46" rx="6" fill="#0C1B34" stroke="#2E4E80" stroke-width="1.4"/>
<rect x="-63" y="-24" width="20" height="4" rx="2" fill="#38BDF8"/><rect x="-63" y="-15" width="22" height="3" rx="1.5" fill="#2F5B9E"/><rect x="-63" y="-7" width="16" height="3" rx="1.5" fill="#2F5B9E"/>
</g>
<g transform="rotate(13 56 -12)">
<rect x="36" y="-38" width="36" height="46" rx="6" fill="#0C1B34" stroke="#2E4E80" stroke-width="1.4"/>
<rect x="43" y="-28" width="20" height="4" rx="2" fill="#38BDF8"/><rect x="43" y="-19" width="22" height="3" rx="1.5" fill="#2F5B9E"/><rect x="43" y="-11" width="16" height="3" rx="1.5" fill="#2F5B9E"/>
</g>
<line x1="-34" y1="-8" x2="-22" y2="-2" stroke="#38BDF8" stroke-width="1.4" stroke-dasharray="3 4"/>
<line x1="36" y1="-10" x2="24" y2="-3" stroke="#38BDF8" stroke-width="1.4" stroke-dasharray="3 4"/>
<path d="M0 -62 L40 -40 L40 12 L0 34 L-40 12 L-40 -40 Z" fill="#0B1A33" stroke="#4C93FF" stroke-width="1.8"/>
<path d="M0 -48 V16" stroke="#BAE6FD" stroke-width="2.4" stroke-linecap="round"/>
<path d="M-26 -30 H26" stroke="#BAE6FD" stroke-width="2.4" stroke-linecap="round"/>
<path d="M-26 -30 L-32 -8 H-20 Z" fill="none" stroke="#7DD3FC" stroke-width="1.8" stroke-linejoin="round"/>
<path d="M26 -30 L20 -8 H32 Z" fill="none" stroke="#7DD3FC" stroke-width="1.8" stroke-linejoin="round"/>
<path d="M-14 16 H14" stroke="#BAE6FD" stroke-width="2.4" stroke-linecap="round"/>
<circle cx="0" cy="-48" r="4" fill="#38BDF8"/>
<text x="50" y="42" class="m" font-size="20" font-weight="700" fill="#38BDF8">{ }</text>
<circle cx="-58" cy="32" r="3.5" fill="#38BDF8"/><circle cx="-48" cy="46" r="2.5" fill="#2F7DFF"/><circle cx="-64" cy="52" r="2" fill="#7DD3FC"/>
</g>`;
}

function motifFeira(cx, cy) {
  return `<g transform="translate(${cx} ${cy})">
<ellipse cx="0" cy="8" rx="84" ry="68" fill="#2F7DFF" opacity=".10"/>
<g transform="rotate(-10 -4 4)">
<rect x="-66" y="-38" width="128" height="76" rx="14" fill="url(#pj-win)" stroke="#4C93FF" stroke-width="1.8"/>
<circle cx="-66" cy="0" r="7" fill="#060A14" stroke="#4C93FF" stroke-width="1.6"/>
<circle cx="62" cy="0" r="7" fill="#060A14" stroke="#4C93FF" stroke-width="1.6"/>
<line x1="-38" y1="-38" x2="-38" y2="38" stroke="#2C4C80" stroke-width="1.4" stroke-dasharray="3 4"/>
<path d="M-28 -12 L-4 -22 L20 -12 L-4 -2 Z" fill="#38BDF8" opacity=".9"/>
<path d="M-20 -8 V2 C-20 8 -12 12 -4 12 C4 12 12 8 12 2 V-8 L-4 0 Z" fill="#1D4ED8"/>
<line x1="-4" y1="-2" x2="-4" y2="14" stroke="#BAE6FD" stroke-width="1.6"/>
<rect x="-20" y="22" width="34" height="6" rx="3" fill="#2F5B9E"/>
<circle cx="34" cy="-14" r="9" fill="none" stroke="#7DD3FC" stroke-width="1.8"/>
<path d="M29 -14 L33 -10 L40 -18" fill="none" stroke="#7DD3FC" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="28" y="4" width="18" height="5" rx="2.5" fill="#2F5B9E"/>
<rect x="28" y="14" width="12" height="5" rx="2.5" fill="#2F5B9E"/>
</g>
<g opacity=".9">
<rect x="52" y="34" width="10" height="10" rx="2.5" fill="#7DD3FC"/><rect x="66" y="34" width="10" height="10" rx="2.5" fill="#2F7DFF"/><rect x="80" y="34" width="8" height="10" rx="2.5" fill="#2F5B9E"/><rect x="52" y="48" width="10" height="10" rx="2.5" fill="#2F5B9E"/><rect x="66" y="48" width="8" height="10" rx="2.5" fill="#38BDF8"/><rect x="78" y="50" width="10" height="8" rx="2.5" fill="#7DD3FC"/>
</g>
<circle cx="-66" cy="42" r="4" fill="#38BDF8"/><circle cx="-78" cy="26" r="2.5" fill="#2F7DFF"/><circle cx="-54" cy="56" r="2" fill="#7DD3FC"/>
</g>`;
}

function buildProject(d, cfg) {
  const id = 'pj';
  const w = 640;
  const h = 240;
  const repo = d.projectRepos[cfg.repo];

  const indicators = [];
  if (repo) {
    if (repo.language) indicators.push(repo.language);
    if (repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION') indicators.push(repo.license.spdx_id);
    if (d.releases[cfg.repo]) indicators.push(d.releases[cfg.repo]);
    if (repo.stargazers_count > 0) indicators.push(`★ ${nf.format(repo.stargazers_count)}`);
    if (repo.forks_count > 0) indicators.push(`⑂ ${nf.format(repo.forks_count)}`);
    if (repo.pushed_at) indicators.push(`atualizado em ${monthYear(repo.pushed_at.slice(0, 10))}`);
  }

  // pills de tecnologia
  const pills = [];
  let px = 30;
  const pillY = 165;
  for (const tech of cfg.tech) {
    const pw = Math.round(22 + tech.length * 8.2);
    if (px + pw > 440) break;
    pills.push(`<rect x="${px}" y="${pillY}" width="${pw}" height="26" rx="13" fill="#0D1B32" stroke="#24426F" stroke-width="1.2"/>
<text x="${px + 11}" y="${pillY + 17.5}" class="m" font-size="13" fill="#C4D8F3">${esc(tech)}</text>`);
    px += pw + 6;
  }

  const motif = cfg.motif === 'cabra' ? motifCabra(536, 116) : cfg.motif === 'noticias' ? motifNoticias(536, 114) : motifFeira(536, 112);
  const desc = `${cfg.title} (${USER}/${cfg.repo}): ${cfg.desc.join(' ')} Tecnologias: ${cfg.tech.join(', ')}. ${indicators.join(', ')}.`;

  return `${cardOpen({ id: `${id}${cfg.index}`, w, h, title: `Projeto em destaque — ${cfg.title}`, desc })}
${cardDefs(`${id}${cfg.index}`, w, h)}
<defs>
<linearGradient id="pj-win" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#12294D"/><stop offset="1" stop-color="#081326"/></linearGradient>
<radialGradient id="pj-orb" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#E0F2FF"/><stop offset=".45" stop-color="#38BDF8"/><stop offset="1" stop-color="#1D4ED8"/></radialGradient>
</defs>
${cardFrame(`${id}${cfg.index}`, w, h)}
<text x="606" y="222" class="s" font-size="150" font-weight="800" fill="#2F7DFF" opacity=".07" text-anchor="end">${esc(cfg.index)}</text>

${kicker(30, 42, `${cfg.index} // ${cfg.kicker}`, 12.5)}
<text x="588" y="42" class="m" font-size="11.5" font-weight="700" letter-spacing="1.2" fill="#7DD3FC" text-anchor="end">VER REPOSITÓRIO</text>
<path d="M594 42 L604 32 M596 32 H604 V40" fill="none" stroke="#7DD3FC" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>

<text x="30" y="92" class="s" font-size="36" font-weight="800" letter-spacing="-.5" fill="#F8FAFC">${esc(cfg.title)}</text>
<text x="30" y="124" class="s" font-size="18" fill="#B9C8E0">${esc(cfg.desc[0])}</text>
<text x="30" y="147" class="s" font-size="18" fill="#B9C8E0">${esc(cfg.desc[1])}</text>

${pills.join('\n')}

${hairline(30, 610, 204)}
<text x="30" y="225" class="m" font-size="13" fill="#7D93B2">${esc(USER)}/${esc(cfg.repo)}</text>
<text x="596" y="225" class="m" font-size="12.5" fill="#93A9C7" text-anchor="end">${esc(indicators.join(' · '))}</text>
${motif}
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Validação e escrita atômica                                         */
/* ------------------------------------------------------------------ */

function validateSvg(name, svg) {
  if (typeof svg !== 'string') throw new Error(`${name}: SVG vazio`);
  if (!svg.startsWith('<svg ') || !svg.trimEnd().endsWith('</svg>')) throw new Error(`${name}: estrutura SVG inválida`);
  if (/(undefined|NaN|\[object Object\])/.test(svg)) throw new Error(`${name}: contém valor inválido (undefined/NaN)`);
  if (Buffer.byteLength(svg, 'utf8') > 90000) throw new Error(`${name}: SVG muito grande`);
}

async function writeAllAtomically(files) {
  await mkdir(OUT_DIR, { recursive: true });
  const entries = Object.entries(files);
  const temps = [];

  // 1) grava tudo em arquivos temporários
  for (const [name, svg] of entries) {
    validateSvg(name, svg);
    const tmp = path.join(OUT_DIR, `.${name}.tmp`);
    await writeFile(tmp, svg, 'utf8');
    temps.push([tmp, path.join(OUT_DIR, name)]);
  }

  // 2) só depois de tudo gravado com sucesso, substitui os arquivos finais
  for (const [tmp, dest] of temps) {
    try {
      await rename(tmp, dest);
    } catch {
      await unlink(dest).catch(() => {});
      await rename(tmp, dest);
    }
  }

  // 3) limpa temporários órfãos de execuções anteriores
  for (const f of await readdir(OUT_DIR)) {
    if (/^\.(stat|project)-.*\.svg\.tmp$/.test(f)) await unlink(path.join(OUT_DIR, f)).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

async function main() {
  console.log(`Coletando dados públicos de ${USER}${TOKEN ? '' : ' (sem token: limite de API reduzido)'}...`);

  const [profile, repos, contributions, types] = await Promise.all([
    getProfile(),
    getRepos(),
    getContributions(),
    getContributionTypes(),
  ]);

  const languages = await getLanguageTotals(repos);

  const stats = computeContributionStats(contributions.days);
  if (stats.total <= 0) throw new Error('Calendário de contribuições sem dados.');

  const projectRepos = {};
  for (const cfg of PROJECTS) {
    const found = repos.find((r) => r.name.toLowerCase() === cfg.repo.toLowerCase());
    if (found) projectRepos[cfg.repo] = found;
    else console.warn(`Aviso: repositório ${cfg.repo} não encontrado entre os públicos; card será gerado sem indicadores dinâmicos.`);
  }
  const releases = {};
  await Promise.all(PROJECTS.map(async (cfg) => { releases[cfg.repo] = await getLatestRelease(cfg.repo); }));

  const data = {
    today: todayIso(),
    profile,
    repos,
    languages,
    stats,
    types,
    projectRepos,
    releases,
    contributionsSource: contributions.source,
  };

  const files = {
    'stat-overview.svg': buildOverview(data),
    'stat-languages.svg': buildLanguages(data),
    'stat-activity.svg': buildActivity(data),
    ...Object.fromEntries(PROJECTS.map((cfg) => {
      const slug = cfg.repo.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return [`project-${slug}.svg`, buildProject(data, cfg)];
    })),
  };

  await writeAllAtomically(files);

  console.log(`Fonte do calendário: ${contributions.source}`);
  console.log(`Contribuições (12m): ${stats.total} | dias ativos: ${stats.activeDays} | maior sequência: ${stats.longest} | pico: ${stats.peak.count} em ${stats.peak.date}`);
  if (types) console.log(`Commits públicos: ${types.commits} | PRs: ${types.pullRequests} | Issues: ${types.issues} | Reviews: ${types.reviews}`);
  console.log(`Linguagens: ${languages.all.slice(0, 5).map((l) => `${l.name} ${pct(l.bytes, languages.totalBytes)}`).join(', ')}`);
  console.log(`Arquivos atualizados: ${Object.keys(files).join(', ')}`);
}

main().catch((error) => {
  console.error(`Falha ao gerar os cards (os arquivos anteriores foram preservados): ${error.message}`);
  process.exitCode = 1;
});
