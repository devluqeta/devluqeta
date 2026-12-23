#!/usr/bin/env node
/**
 * Gerador próprio dos cards dinâmicos do perfil GitHub de devluqeta.
 *
 * Saída (assets/cards):
 *  - dashboard-metrics.svg + dashboard-metrics-mobile.svg  (KPIs: repos, estrelas, seguidores, contribuições, commits, dias ativos, sequência)
 *  - dashboard-insights.svg + dashboard-insights-mobile.svg (linguagens por bytes + contribuições mês a mês)
 *  - project-<slug>.svg + project-<slug>-mobile.svg         (Cabra, Notícias Jurídicas, Feira ETEC 2024 com capas conceituais)
 *
 * Fontes de dados (todas oficiais/públicas do GitHub):
 *  - API REST  /users/:user, /users/:user/repos, /repos/:owner/:repo/languages, /releases/latest
 *  - API GraphQL contributionsCollection (commits/PRs/issues/reviews dos últimos 12 meses)
 *  - Página pública de contribuições (https://github.com/users/:user/contributions) — o mesmo gráfico
 *    exibido no perfil; se a leitura falhar, o calendário do GraphQL é usado como fallback.
 *
 * Nada é inventado: se uma métrica não puder ser obtida, ela não é exibida.
 * Se qualquer etapa crítica falhar, o script termina com erro e NÃO sobrescreve os arquivos
 * já existentes em assets/cards (escrita atômica: temporários + rename).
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
  return repos.filter((r) => !r.fork && !r.private);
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
/* SVG — infraestrutura comum                                          */
/* ------------------------------------------------------------------ */

const FONT_CSS = `.s{font-family:'Segoe UI','Helvetica Neue',Arial,sans-serif}.m{font-family:'Cascadia Code','JetBrains Mono',Consolas,'Courier New',monospace}text{text-rendering:geometricPrecision}`;

const LINE = {
  repo: '<path d="M5 4.8A2.3 2.3 0 0 1 7.3 2.5H19v16H7.3A2.3 2.3 0 0 0 5 20.8Z"/><path d="M19 18.5v3H7.3"/>',
  star: '<path d="M12 3.4l2.6 5.5 6 .8-4.4 4.2 1.1 5.9L12 17l-5.3 2.8 1.1-5.9L3.4 9.7l6-.8Z"/>',
  users: '<circle cx="9" cy="8.4" r="3"/><path d="M3.2 19.4c.5-3.2 2.9-5 5.8-5s5.3 1.8 5.8 5"/><circle cx="17" cy="9.6" r="2.3"/><path d="M16.4 14.6c2.1.2 3.8 1.6 4.3 4.2"/>',
  commit: '<circle cx="12" cy="12" r="3.2"/><path d="M2.5 12h6.3M15.2 12h6.3"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  bolt: '<path d="M13 2.5 4.8 13.6H10l-1 7.9 8.2-11.1H12Z"/>',
  arrowUR: '<path d="M7 17 17 7M8.5 7H17v8.5"/>',
  code: '<path d="M8.5 8 5 12l3.5 4M15.5 8 19 12l-3.5 4M13.6 5.5l-3.2 13"/>',
  layers: '<path d="M12 3 21 8l-9 5-9-5Z"/><path d="M3 12.4l9 5 9-5"/><path d="M3 16.4l9 5 9-5"/>',
  scales: '<path d="M12 4.4v14.8M8.6 19.6h6.8M5 7.6h14"/><path d="M5 7.6 2.8 12.4h4.4ZM5 7.6l2.2 4.8"/><path d="M2.8 12.4a2.2 2.2 0 0 0 4.4 0"/><path d="M19 7.6l-2.2 4.8h4.4ZM19 7.6l2.2 4.8"/><path d="M16.8 12.4a2.2 2.2 0 0 0 4.4 0"/>',
  check: '<path d="M5 12.5l4.4 4.4L19 7.4"/>',
  spark: '<path d="M12 2.5 14.2 9.8 21.5 12 14.2 14.2 12 21.5 9.8 14.2 2.5 12 9.8 9.8Z"/>',
  chart: '<path d="M4.5 20V13M12 20V6M19.5 20V10.5"/>',
};

function lineIcon(name, x, y, size, color = '#CDE3FF', sw = 1.8) {
  const s = (size / 24).toFixed(4);
  return `<g transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${s})" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${LINE[name] || ''}</g>`;
}

function svgDoc({ w, h, title, desc }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<style>${FONT_CSS}</style>`;
}

function frameDefs(id, w, h, radius = 22) {
  return `<defs>
<linearGradient id="${id}-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0A1120"/><stop offset=".5" stop-color="#060A14"/><stop offset="1" stop-color="#0A1528"/></linearGradient>
<linearGradient id="${id}-edge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4C93FF" stop-opacity=".7"/><stop offset=".45" stop-color="#1C2F52"/><stop offset="1" stop-color="#38BDF8" stop-opacity=".45"/></linearGradient>
<linearGradient id="${id}-top" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".4" stop-color="#7DD3FC"/><stop offset=".6" stop-color="#38BDF8"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
<radialGradient id="${id}-aura" cx=".88" cy="0" r=".85"><stop offset="0" stop-color="#2F7DFF" stop-opacity=".22"/><stop offset=".55" stop-color="#1D4ED8" stop-opacity=".06"/><stop offset="1" stop-color="#1D4ED8" stop-opacity="0"/></radialGradient>
<radialGradient id="${id}-aura2" cx=".05" cy="1" r=".7"><stop offset="0" stop-color="#38BDF8" stop-opacity=".11"/><stop offset="1" stop-color="#38BDF8" stop-opacity="0"/></radialGradient>
<pattern id="${id}-dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1.2" cy="1.2" r="1" fill="#2E4B7C" opacity=".42"/></pattern>
<clipPath id="${id}-clip"><rect x="0" y="0" width="${w}" height="${h}" rx="${radius}"/></clipPath>
</defs>`;
}

function frame(id, w, h, radius = 22) {
  return `<g clip-path="url(#${id}-clip)">
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-bg)"/>
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-aura)"/>
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-aura2)"/>
<rect x="0" y="0" width="${w}" height="${h}" fill="url(#${id}-dots)" opacity=".5"/>
<rect x="0" y="0" width="${w}" height="2" fill="url(#${id}-top)" opacity=".9"/>
<path d="M21 11V21H11" fill="none" stroke="#4C93FF" stroke-width="1.5" stroke-linecap="round" opacity=".6"/>
<path d="M${w - 21} ${h - 11}V${h - 21}H${w - 11}" fill="none" stroke="#38BDF8" stroke-width="1.5" stroke-linecap="round" opacity=".5"/>
</g>
<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="${radius - 0.75}" fill="none" stroke="url(#${id}-edge)" stroke-width="1.5"/>`;
}

function hairline(x1, x2, y, color = '#1B2C4B') {
  return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1"/>`;
}

function subPanel(x, y, w, h, { rx = 16, fill = '#0B172C', stroke = '#213A61' } = {}) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"/>
<rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="${rx - 0.5}" fill="none" stroke="${stroke}" stroke-width="1.2"/>`;
}

function sectionHead({ x = 28, right = 852, kicker, title, meta, meta2 = null, ruleY = 92, titleSize = 27 }) {
  return `<text x="${x}" y="38" class="m" font-size="13.5" font-weight="700" letter-spacing="1.8" fill="#5CC8FF">${esc(kicker)}</text>
<text x="${right}" y="38" class="m" font-size="12" letter-spacing="1" fill="#7089AD" text-anchor="end">${esc(meta)}</text>
${meta2 ? `<text x="${right}" y="60" class="m" font-size="11.5" letter-spacing="1" fill="#5E7699" text-anchor="end">${esc(meta2)}</text>` : ''}
<text x="${x}" y="76" class="s" font-size="${titleSize}" font-weight="700" fill="#F8FAFC">${esc(title)}</text>
${hairline(x, right, ruleY)}`;
}

function updatedLabel(iso) {
  return `ATUALIZADO EM ${longDate(iso).toUpperCase()}`;
}

/* ------------------------------------------------------------------ */
/* DASHBOARD — MÉTRICAS (desktop 880 × 448 / mobile 640 × 724)         */
/* ------------------------------------------------------------------ */

function tileSvg({ x, y, w, h, iconName, label, value, sub, accent = '#38BDF8', mobile = false }) {
  const valueFont = String(value).length > 4 ? 30 : 38;
  if (mobile) {
    return `<g>
${subPanel(x, y, w, h, { rx: 16, fill: '#0B172C', stroke: '#213A61' })}
<rect x="${x + 16}" y="${y + 14}" width="28" height="28" rx="9" fill="#0E2244" stroke="#2B4F86" stroke-width="1.1"/>
${lineIcon(iconName, x + 21, y + 19, 18, accent, 1.9)}
<text x="${x + 53}" y="${y + 33}" class="m" font-size="11.5" font-weight="700" letter-spacing="1" fill="#8FA6C4">${esc(label)}</text>
<text x="${x + 17}" y="${y + h - 40}" class="s" font-size="${valueFont}" font-weight="800" fill="#F8FAFC">${esc(value)}</text>
<text x="${x + 17}" y="${y + h - 16}" class="m" font-size="10.5" fill="#5E7699">${esc(sub)}</text>
<circle cx="${x + w - 18}" cy="${y + 20}" r="3" fill="${accent}" opacity=".7"/>
</g>`;
  }
  return `<g>
${subPanel(x, y, w, h, { rx: 16, fill: '#0B172C', stroke: '#213A61' })}
<rect x="${x + 16}" y="${y + 13}" width="28" height="28" rx="9" fill="#0E2244" stroke="#2B4F86" stroke-width="1.1"/>
${lineIcon(iconName, x + 21, y + 18, 18, accent, 1.9)}
<text x="${x + 16}" y="${y + 61}" class="m" font-size="11.5" font-weight="700" letter-spacing=".8" fill="#8FA6C4">${esc(label)}</text>
<text x="${x + 14}" y="${y + h - 38}" class="s" font-size="${valueFont}" font-weight="800" fill="#F8FAFC">${esc(value)}</text>
<text x="${x + 16}" y="${y + h - 15}" class="m" font-size="10.5" fill="#5E7699">${esc(sub)}</text>
</g>`;
}

function sparkBars({ x, baseY, w, h, months, peakKey }) {
  const max = Math.max(1, ...months.map((m) => m.total));
  const slot = w / months.length;
  const barW = Math.min(16, slot * 0.58);
  const bars = months.map((m, i) => {
    const bx = x + slot * i + (slot - barW) / 2;
    const bh = m.total > 0 ? Math.max(3, (m.total / max) * h) : 2;
    const peak = m.key === peakKey;
    return `<rect x="${bx.toFixed(1)}" y="${(baseY - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="${Math.min(3.5, barW / 2).toFixed(1)}" fill="${peak ? '#8FD0FF' : '#2F7DFF'}" opacity="${peak ? 1 : 0.72}"/>`;
  }).join('');
  return `<g>${bars}</g>`;
}

function metricsData(d) {
  const s = d.stats;
  return [
    { iconName: 'repo', label: 'REPOSITÓRIOS', value: nf.format(d.profile.public_repos), sub: 'públicos no GitHub', accent: '#7DD3FC' },
    { iconName: 'star', label: 'ESTRELAS', value: nf.format(d.totalStars), sub: 'recebidas no total', accent: '#8FD0FF' },
    { iconName: 'users', label: 'SEGUIDORES', value: nf.format(d.profile.followers), sub: 'no GitHub', accent: '#38BDF8' },
    (d.types && Number.isFinite(d.types.commits) ? { iconName: 'commit', label: 'COMMITS · 12M', value: nf.format(d.types.commits), sub: 'contribuições públicas', accent: '#4C93FF' } : { iconName: 'clock', label: 'NO GITHUB DESDE', value: String(new Date(d.profile.created_at).getUTCFullYear()), sub: 'conta pública', accent: '#4C93FF' }),
    { iconName: 'calendar', label: 'DIAS ATIVOS', value: nf.format(s.activeDays), sub: `de ${s.daysCount} dias`, accent: '#7DD3FC' },
    { iconName: 'bolt', label: 'MAIOR SEQUÊNCIA', value: nf.format(s.longest), sub: s.longest === 1 ? 'dia seguido' : 'dias seguidos', accent: '#8FD0FF' },
  ];
}

function buildMetricsDesktop(d) {
  const id = 'dm', W = 880, H = 448;
  const s = d.stats;
  const tiles = metricsData(d);
  const gridX = 356, gridY = 108, gap = 10;
  const tw3 = (852 - gridX - gap * 2) / 3;
  const tileH = 138;
  const tileSvgAll = tiles.map((t, i) => tileSvg({
    x: gridX + (i % 3) * (tw3 + gap), y: gridY + Math.floor(i / 3) * (tileH + gap), w: tw3, h: tileH, ...t,
  })).join('\n');

  const desc = `Dashboard do GitHub de ${USER}: ${nf.format(s.total)} contribuições nos últimos 12 meses, ${nf.format(s.activeDays)} dias ativos, maior sequência de ${nf.format(s.longest)} dias, ${nf.format(d.profile.public_repos)} repositórios públicos, ${nf.format(d.totalStars)} estrelas, ${nf.format(d.profile.followers)} seguidores${d.types && Number.isFinite(d.types.commits) ? `, ${nf.format(d.types.commits)} commits públicos` : ''}. Pico de ${nf.format(s.peak.count)} contribuições em ${shortDate(s.peak.date)}.`;

  return `${svgDoc({ w: W, h: H, title: 'Dashboard — métricas do perfil no GitHub', desc })}
${frameDefs(id, W, H)}
<defs>
<linearGradient id="dm-num" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#7CC4FF"/></linearGradient>
<linearGradient id="dm-div" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".5" stop-color="#3B82F6" stop-opacity=".7"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
</defs>
${frame(id, W, H)}
${sectionHead({ kicker: 'GITHUB // DASHBOARD', title: 'Métricas do perfil', meta: updatedLabel(d.today), meta2: '● DADOS REAIS · API + GRÁFICO PÚBLICOS' })}

${subPanel(28, 108, 316, 286, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="48" y="138" class="m" font-size="12.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">CONTRIBUIÇÕES · 12 MESES</text>
${lineIcon('chart', 306, 122, 18, '#4C93FF', 1.9)}
<text x="44" y="226" class="s" font-size="92" font-weight="800" letter-spacing="-2" fill="url(#dm-num)">${esc(nf.format(s.total))}</text>
<rect x="48" y="244" width="40" height="4" rx="2" fill="#38BDF8"/>
<text x="48" y="270" class="s" font-size="14.5" font-weight="500" fill="#7DD3FC">pico de ${esc(nf.format(s.peak.count))} em ${esc(shortDate(s.peak.date))}</text>
${sparkBars({ x: 48, baseY: 364, w: 276, h: 70, months: s.months, peakKey: s.peakMonth.key })}
<line x1="48" y1="366" x2="324" y2="366" stroke="#2B4A7C" stroke-width="1"/>
<text x="48" y="382" class="m" font-size="9.5" fill="#5E7699">${esc(s.months[0].label)}</text>
<text x="324" y="382" class="m" font-size="9.5" fill="#5E7699" text-anchor="end">${esc(s.months[s.months.length - 1].label)}</text>

${tileSvgAll}

${hairline(28, 852, 414)}
<text x="28" y="434" class="s" font-size="13.5" font-weight="500" fill="#8FA6C4">No GitHub desde ${esc(longMonthYear(d.profile.created_at.slice(0, 10)))}</text>
<text x="852" y="434" class="m" font-size="11" fill="#5E7699" text-anchor="end">fonte: API e gráfico públicos do GitHub</text>
</svg>`;
}

function buildMetricsMobile(d) {
  const id = 'dn', W = 640, H = 730;
  const s = d.stats;
  const tiles = metricsData(d);
  const gap = 10;
  const tw2 = (588 - gap) / 2, th = 112;
  const gridY = 306;
  const tilesSvg = tiles.map((t, i) => tileSvg({
    x: 26 + (i % 2) * (tw2 + gap), y: gridY + Math.floor(i / 2) * (th + gap), w: tw2, h: th, mobile: true, ...t,
  })).join('\n');
  const desc = `Dashboard do GitHub de ${USER} (mobile): ${nf.format(s.total)} contribuições nos últimos 12 meses, ${nf.format(s.activeDays)} dias ativos, maior sequência de ${nf.format(s.longest)} dias, ${nf.format(d.profile.public_repos)} repositórios públicos, ${nf.format(d.totalStars)} estrelas, ${nf.format(d.profile.followers)} seguidores. Pico de ${nf.format(s.peak.count)} em ${shortDate(s.peak.date)}.`;

  return `${svgDoc({ w: W, h: H, title: 'Dashboard — métricas do perfil no GitHub', desc })}
${frameDefs(id, W, H)}
<defs>
<linearGradient id="dn-num" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#7CC4FF"/></linearGradient>
</defs>
${frame(id, W, H)}
${sectionHead({ kicker: 'GITHUB // DASHBOARD', title: 'Métricas do perfil', meta: updatedLabel(d.today), ruleY: 90 })}

${subPanel(26, 104, 588, 190, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="46" y="134" class="m" font-size="12.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">CONTRIBUIÇÕES · 12 MESES</text>
<text x="42" y="226" class="s" font-size="94" font-weight="800" letter-spacing="-2" fill="url(#dn-num)">${esc(nf.format(s.total))}</text>
<rect x="46" y="244" width="38" height="4" rx="2" fill="#38BDF8"/>
<text x="46" y="270" class="s" font-size="14.5" font-weight="500" fill="#7DD3FC">pico de ${esc(nf.format(s.peak.count))} em ${esc(shortDate(s.peak.date))}</text>
${sparkBars({ x: 306, baseY: 246, w: 288, h: 84, months: s.months, peakKey: s.peakMonth.key })}
<line x1="306" y1="248" x2="594" y2="248" stroke="#2B4A7C" stroke-width="1"/>
<text x="306" y="264" class="m" font-size="9.5" fill="#5E7699">${esc(s.months[0].label)}</text>
<text x="594" y="264" class="m" font-size="9.5" fill="#5E7699" text-anchor="end">${esc(s.months[s.months.length - 1].label)}</text>

${tilesSvg}

${hairline(26, 614, 682)}
<text x="26" y="704" class="s" font-size="13.5" font-weight="500" fill="#8FA6C4">No GitHub desde ${esc(longMonthYear(d.profile.created_at.slice(0, 10)))}</text>
<text x="614" y="704" class="m" font-size="10.5" fill="#5E7699" text-anchor="end">fonte: API + gráfico públicos</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* DASHBOARD — INSIGHTS (desktop 880 × 444 / mobile 640 × 706)         */
/* ------------------------------------------------------------------ */

const LANG_COLORS = ['#7CC4FF', '#3B82F6', '#2563EB', '#60A5FA', '#1D4ED8'];
const OTHER_COLOR = '#3F4F6B';

function languageRows(all, totalBytes) {
  const top = all.slice(0, 5).map((l, i) => ({ ...l, color: LANG_COLORS[i] }));
  const rest = all.slice(5);
  const restBytes = rest.reduce((sum, l) => sum + l.bytes, 0);
  return { rows: restBytes > 0 ? [...top, { name: 'Outros', bytes: restBytes, color: OTHER_COLOR, other: true }] : top, rest };
}

function langBar({ x, y, w, h, rows, totalBytes }) {
  const gap = 2.5;
  let cursor = x;
  const segs = rows.map((row, i) => {
    const raw = (row.bytes / totalBytes) * w;
    const isLast = i === rows.length - 1;
    const width = isLast ? Math.max(4, x + w - cursor) : Math.max(7, raw - gap);
    const seg = `<rect x="${cursor.toFixed(2)}" y="${y}" width="${width.toFixed(2)}" height="${h}" fill="${row.color}"/>`;
    cursor += isLast ? width : Math.max(7, raw - gap) + gap;
    return seg;
  }).join('');
  return `<g clip-path="url(#langbar-${x})">${segs}<rect x="${x}" y="${y}" width="${w}" height="${Math.max(6, h * 0.4)}" fill="url(#langshine-${x})"/></g>
<clipPath id="langbar-${x}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}"/></clipPath>`;
}

function monthsBars({ x, baseY, w, h, months, peakKey, barW, valueSize = 12, labelSize = 11.5, labelY }) {
  const max = Math.max(1, ...months.map((m) => m.total));
  const slot = w / months.length;
  const grid = [0.25, 0.5, 0.75].map((f) => {
    const gy = baseY - f * h;
    return `<line x1="${x}" y1="${gy.toFixed(1)}" x2="${x + w}" y2="${gy.toFixed(1)}" stroke="#1E3357" stroke-width="1" stroke-dasharray="3 6"/>`;
  }).join('');
  const bars = months.map((m, i) => {
    const cx = x + slot * i + slot / 2;
    const bx = cx - barW / 2;
    const bh = m.total > 0 ? Math.max(5, (m.total / max) * h) : 2;
    const by = baseY - bh;
    const peak = m.key === peakKey;
    const r = Math.min(5, bh);
    const path = m.total > 0
      ? `M${bx.toFixed(1)} ${baseY} V${(by + r).toFixed(1)} Q${bx.toFixed(1)} ${by.toFixed(1)} ${(bx + r).toFixed(1)} ${by.toFixed(1)} H${(bx + barW - r).toFixed(1)} Q${(bx + barW).toFixed(1)} ${by.toFixed(1)} ${(bx + barW).toFixed(1)} ${(by + r).toFixed(1)} V${baseY} Z`
      : `M${bx.toFixed(1)} ${baseY} V${baseY - 2} H${(bx + barW).toFixed(1)} V${baseY} Z`;
    return `<g>
${peak ? `<rect x="${(bx - 3).toFixed(1)}" y="${(by - 3).toFixed(1)}" width="${barW + 6}" height="${(bh + 3).toFixed(1)}" rx="7" fill="#2F7DFF" opacity=".14"/>` : ''}
<path d="${path}" fill="${peak ? 'url(#ac-hot)' : 'url(#ac-bar)'}"/>
<text x="${cx.toFixed(1)}" y="${(by - 7).toFixed(1)}" class="m" font-size="${valueSize}" font-weight="${peak ? 700 : 500}" fill="${peak ? '#D6EEFF' : m.total === 0 ? '#4B6285' : '#B9CDE8'}" text-anchor="middle">${esc(nf.format(m.total))}</text>
<text x="${cx.toFixed(1)}" y="${labelY}" class="m" font-size="${labelSize}" font-weight="${peak ? 700 : 500}" fill="${peak ? '#7DD3FC' : '#8FA6C4'}" text-anchor="middle">${esc(m.label)}</text>
</g>`;
  }).join('');
  return { grid, bars };
}

function buildInsightsDesktop(d) {
  const id = 'di', W = 880, H = 452;
  const s = d.stats;
  const { all, totalBytes, repoCount } = d.languages;
  const { rows, rest } = languageRows(all, totalBytes);
  const barChart = monthsBars({ x: 458, baseY: 326, w: 376, h: 150, months: s.months, peakKey: s.peakMonth.key, barW: 19, valueSize: 11.5, labelSize: 11.5, labelY: 345 });
  const first = s.months[0], last = s.months[s.months.length - 1];
  const range = first.year === last.year ? `${first.label} – ${last.label} ${last.year}` : `${first.label}/${first.year} – ${last.label}/${last.year}`;
  const restNames = rest.map((l) => l.name).join(', ');
  const desc = `Insights do GitHub de ${USER}: linguagens por bytes de código nos ${repoCount} repositórios públicos — ${rows.map((r) => `${r.other ? 'Outros' : r.name} ${pct(r.bytes, totalBytes)}`).join(', ')}; total de ${formatBytes(totalBytes)}. Atividade mensal (${range}): ${s.months.map((m) => `${m.label} ${m.total}`).join(', ')}. Mês mais ativo: ${s.peakMonth.label} (${s.peakMonth.total}); pico diário de ${s.peak.count} em ${shortDate(s.peak.date)}.`;

  return `${svgDoc({ w: W, h: H, title: 'Dashboard — linguagens e atividade', desc })}
${frameDefs(id, W, H)}
<defs>
<linearGradient id="ac-bar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5FA8FF"/><stop offset="1" stop-color="#1D4ED8"/></linearGradient>
<linearGradient id="ac-hot" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#BAE6FD"/><stop offset=".45" stop-color="#38BDF8"/><stop offset="1" stop-color="#2563EB"/></linearGradient>
<linearGradient id="ac-base" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".5" stop-color="#4C93FF" stop-opacity=".8"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
<linearGradient id="langshine-46" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity=".28"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
</defs>
${frame(id, W, H)}
${sectionHead({ kicker: 'GITHUB // INSIGHTS', title: 'Linguagens & atividade', meta: `${repoCount} REPOS COM CÓDIGO`, meta2: 'LINGUAGENS POR BYTES · CONTRIBUIÇÕES POR MÊS' })}

${subPanel(28, 108, 396, 296, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="46" y="136" class="m" font-size="11.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">LINGUAGENS // VOLUME DE CÓDIGO</text>
${langBar({ x: 46, y: 150, w: 360, h: 20, rows, totalBytes })}
${rows.map((row, i) => {
  const y = 200 + i * 31;
  const name = row.other ? `Outros (${rest.length})` : row.name;
  const nx = 64;
  const nameW = name.length * 9.5 + 4;
  return `<g>
<rect x="46" y="${y - 10}" width="11" height="11" rx="3" fill="${row.color}"/>
<text x="${nx}" y="${y}" class="s" font-size="16.5" font-weight="600" fill="#F1F5F9">${esc(name)}</text>
<text x="${nx + nameW + 10}" y="${y - 1}" class="m" font-size="10.5" fill="#5E7699">${esc(formatBytes(row.bytes))}</text>
<text x="406" y="${y}" class="m" font-size="14.5" font-weight="700" fill="${row.color === OTHER_COLOR ? '#A9BDD9' : '#9BD8FF'}" text-anchor="end">${esc(pct(row.bytes, totalBytes))}</text>
</g>`;
}).join('')}
<text x="46" y="388" class="m" font-size="10" fill="#4F678A">Outros: ${esc(restNames || '—')} · total ${esc(formatBytes(totalBytes))}</text>

${subPanel(440, 108, 412, 296, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="458" y="136" class="m" font-size="11.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">ATIVIDADE // CONTRIBUIÇÕES POR MÊS</text>
<text x="834" y="136" class="m" font-size="10.5" fill="#5E7699" text-anchor="end">${esc(range)}</text>
${barChart.grid}
<line x1="458" y1="326" x2="834" y2="326" stroke="url(#ac-base)" stroke-width="1.4"/>
${barChart.bars}
${hairline(458, 834, 362, '#1B2E50')}
<text x="458" y="384" class="s" font-size="13.5" fill="#9FB3D1">Mês mais ativo: <tspan font-weight="700" fill="#E2ECFA">${esc(s.peakMonth.label)} (${esc(nf.format(s.peakMonth.total))})</tspan></text>
<text x="834" y="384" class="m" font-size="11.5" fill="#7DD3FC" text-anchor="end">pico: ${esc(nf.format(s.peak.count))} em ${esc(shortDate(s.peak.date))}</text>

${hairline(28, 852, 422)}
<text x="28" y="442" class="m" font-size="10.5" fill="#5E7699">Atividade medida pelo calendário público de contribuições · ${esc(nf.format(s.activeDays))} dias ativos</text>
<text x="852" y="442" class="m" font-size="10.5" fill="#5E7699" text-anchor="end">${esc(updatedLabel(d.today))}</text>
</svg>`;
}

function buildInsightsMobile(d) {
  const id = 'dj', W = 640, H = 728;
  const s = d.stats;
  const { all, totalBytes, repoCount } = d.languages;
  const { rows, rest } = languageRows(all, totalBytes);
  const barChart = monthsBars({ x: 44, baseY: 612, w: 552, h: 132, months: s.months, peakKey: s.peakMonth.key, barW: 28, valueSize: 12.5, labelSize: 13, labelY: 634 });
  const first = s.months[0], last = s.months[s.months.length - 1];
  const range = first.year === last.year ? `${first.label} – ${last.label} ${last.year}` : `${first.label}/${first.year} – ${last.label}/${last.year}`;
  const desc = `Insights do GitHub de ${USER} (mobile): linguagens por bytes de código nos ${repoCount} repositórios públicos — ${rows.map((r) => `${r.other ? 'Outros' : r.name} ${pct(r.bytes, totalBytes)}`).join(', ')}. Atividade mensal (${range}): ${s.months.map((m) => `${m.label} ${m.total}`).join(', ')}. Mês mais ativo: ${s.peakMonth.label}; pico diário de ${s.peak.count} em ${shortDate(s.peak.date)}.`;

  return `${svgDoc({ w: W, h: H, title: 'Dashboard — linguagens e atividade', desc })}
${frameDefs(id, W, H)}
<defs>
<linearGradient id="ac-bar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5FA8FF"/><stop offset="1" stop-color="#1D4ED8"/></linearGradient>
<linearGradient id="ac-hot" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#BAE6FD"/><stop offset=".45" stop-color="#38BDF8"/><stop offset="1" stop-color="#2563EB"/></linearGradient>
<linearGradient id="ac-base" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2F7DFF" stop-opacity="0"/><stop offset=".5" stop-color="#4C93FF" stop-opacity=".8"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></linearGradient>
<linearGradient id="langshine-44" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity=".28"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
</defs>
${frame(id, W, H)}
${sectionHead({ kicker: 'GITHUB // INSIGHTS', title: 'Linguagens & atividade', meta: `${repoCount} REPOS COM CÓDIGO`, ruleY: 90, titleSize: 26 })}

${subPanel(26, 104, 588, 286, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="44" y="132" class="m" font-size="11.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">LINGUAGENS // VOLUME DE CÓDIGO</text>
${langBar({ x: 44, y: 146, w: 552, h: 22, rows, totalBytes })}
${rows.map((row, i) => {
  const y = 192 + i * 30.5;
  const name = row.other ? `Outros (${rest.length})` : row.name;
  const nx = 62;
  const nameW = name.length * 10.3 + 4;
  return `<g>
<rect x="44" y="${y - 11}" width="11" height="11" rx="3" fill="${row.color}"/>
<text x="${nx}" y="${y}" class="s" font-size="17.5" font-weight="600" fill="#F1F5F9">${esc(name)}</text>
<text x="${nx + nameW + 10}" y="${y - 1}" class="m" font-size="11" fill="#5E7699">${esc(formatBytes(row.bytes))}</text>
<text x="596" y="${y}" class="m" font-size="15.5" font-weight="700" fill="${row.color === OTHER_COLOR ? '#A9BDD9' : '#9BD8FF'}" text-anchor="end">${esc(pct(row.bytes, totalBytes))}</text>
</g>`;
}).join('')}
<text x="44" y="373" class="m" font-size="10.5" fill="#4F678A">Outros: ${esc(rest.map((l) => l.name).join(', ') || '—')} · total ${esc(formatBytes(totalBytes))}</text>

${subPanel(26, 402, 588, 300, { rx: 18, fill: '#0A162B', stroke: '#233F6B' })}
<text x="44" y="430" class="m" font-size="11.5" font-weight="700" letter-spacing="1.3" fill="#5CC8FF">ATIVIDADE // CONTRIBUIÇÕES POR MÊS</text>
${barChart.grid}
<line x1="44" y1="612" x2="596" y2="612" stroke="url(#ac-base)" stroke-width="1.4"/>
${barChart.bars}
${hairline(44, 596, 652, '#1B2E50')}
<text x="44" y="672" class="s" font-size="13.5" fill="#9FB3D1">Mês mais ativo: <tspan font-weight="700" fill="#E2ECFA">${esc(s.peakMonth.label)} (${esc(nf.format(s.peakMonth.total))})</tspan></text>
<text x="596" y="672" class="m" font-size="11.5" fill="#7DD3FC" text-anchor="end">pico: ${esc(nf.format(s.peak.count))} em ${esc(shortDate(s.peak.date))}</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* PROJETOS — capas conceituais + dados reais                          */
/* ------------------------------------------------------------------ */

const PROJECTS = [
  {
    repo: 'cabra', index: '01', category: 'DESKTOP · IA · OPEN SOURCE', title: 'Cabra', tag: 'PROJETO EM DESTAQUE',
    desc: ['Centro de controle desktop para provedores,', 'modelos, cotas, agentes e mascotes de IA.'],
    tech: ['Electron', 'React', 'TypeScript', 'Vite', 'Tailwind CSS'], motif: 'cabra',
  },
  {
    repo: 'noticias-juridicas-feed', index: '02', category: 'DADOS PÚBLICOS · AUTOMAÇÃO', title: 'Notícias Jurídicas', tag: 'PROJETO',
    desc: ['Coleta automática e publicação em JSON das', 'notícias oficiais do TRF3, STJ e STF.'],
    tech: ['Node.js', 'TypeScript', 'Cheerio', 'GitHub Actions'], motif: 'noticias',
  },
  {
    repo: 'Feira-Etec', index: '03', category: 'WEB · EDUCAÇÃO · PHP', title: 'Feira ETEC 2024', tag: 'PROJETO',
    desc: ['Cadastro de visitantes da Feira de Ciências da', 'ETEC 2024, com triagem e aviso via WhatsApp.'],
    tech: ['PHP', 'MySQL', 'JavaScript', 'Bootstrap'], motif: 'feira',
  },
];

function pillRow(x, y, tech, { font = 12.5, h = 30, gap = 7, padX = 12 } = {}) {
  let cx = x;
  const out = [];
  for (const t of tech) {
    const w = Math.round(padX * 2 + t.length * font * 0.6);
    out.push(`<rect x="${cx}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="#0D1B32" stroke="#24426F" stroke-width="1.2"/>
<text x="${cx + padX}" y="${(y + h / 2 + font * 0.35).toFixed(1)}" class="m" font-size="${font}" fill="#C4D8F3">${esc(t)}</text>`);
    cx += w + gap;
  }
  return out.join('\n');
}

function projectIndicators(d, cfg) {
  const repo = d.projectRepos[cfg.repo];
  const items = [];
  if (repo) {
    if (repo.language) items.push(repo.language);
    if (repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION') items.push(repo.license.spdx_id);
    if (d.releases[cfg.repo]) items.push(d.releases[cfg.repo]);
    if (repo.stargazers_count > 0) items.push(`${nf.format(repo.stargazers_count)} stars`);
    if (repo.forks_count > 0) items.push(`${nf.format(repo.forks_count)} forks`);
    if (repo.pushed_at) items.push(`atualizado em ${monthYear(repo.pushed_at.slice(0, 10))}`);
  }
  return items;
}

function ctaButton(x, y, w = 206, h = 42) {
  return `<g>
<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="url(#pj-btn)" stroke="#9BD0FF" stroke-width="1.3"/>
<rect x="${x + 8}" y="${y + 1.5}" width="${w - 16}" height="1.8" rx=".9" fill="#FFFFFF" opacity=".35"/>
<text x="${x + 16}" y="${(y + 26.5).toFixed(1)}" class="m" font-size="12.5" font-weight="700" letter-spacing="1.1" fill="#FFFFFF">VER REPOSITÓRIO</text>
${lineIcon('arrowUR', x + w - 34, y + (h - 20) / 2, 20, '#FFFFFF', 2.1)}
</g>`;
}

function projectButtonDefs(id) {
  return `<defs>
<linearGradient id="pj-btn" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3D8EFF"/><stop offset="1" stop-color="#1A46B8"/></linearGradient>
<linearGradient id="pj-win" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#13294E"/><stop offset="1" stop-color="#081326"/></linearGradient>
<radialGradient id="pj-orb" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#EAF6FF"/><stop offset=".28" stop-color="#8CCBFF"/><stop offset=".55" stop-color="#2F7DFF"/><stop offset=".86" stop-color="#153A8A"/><stop offset="1" stop-color="#081A3F"/></radialGradient>
<radialGradient id="pj-glow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#2F7DFF" stop-opacity=".4"/><stop offset="1" stop-color="#2F7DFF" stop-opacity="0"/></radialGradient>
<radialGradient id="pj-glowr" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#FF3B5C" stop-opacity=".45"/><stop offset="1" stop-color="#FF3B5C" stop-opacity="0"/></radialGradient>
</defs>`;
}

/* ----- capas conceituais (recebem o centro/área e desenham) ----- */

function artCabra(cx, cy, scale = 1, ox = 0, oy = 0) {
  return `<g transform="translate(${cx + ox} ${cy + oy}) scale(${scale})">
<ellipse cx="0" cy="0" rx="176" ry="132" fill="url(#pj-glow)"/>
<ellipse cx="46" cy="-52" rx="70" ry="56" fill="url(#pj-glowr)" opacity=".6"/>
<g transform="rotate(6 22 18)">
<rect x="-126" y="-56" width="262" height="182" rx="22" fill="#0B1A33" stroke="#2A4A7E" stroke-width="1.5" opacity=".85"/>
</g>
<g transform="rotate(-4 -10 -8)">
<rect x="-150" y="-112" width="278" height="192" rx="20" fill="url(#pj-win)" stroke="#4C93FF" stroke-width="1.7"/>
<circle cx="-132" cy="-92" r="4" fill="#FF3B5C"/><circle cx="-119" cy="-92" r="4" fill="#38BDF8"/><circle cx="-106" cy="-92" r="4" fill="#2F7DFF"/>
<line x1="-150" y1="-78" x2="128" y2="-78" stroke="#24406E" stroke-width="1.2"/>
<rect x="-150" y="-78" width="66" height="158" fill="#081429" opacity=".8"/>
<line x1="-84" y1="-78" x2="-84" y2="80" stroke="#24406E" stroke-width="1.2"/>
<rect x="-137" y="-60" width="40" height="7" rx="3.5" fill="#2F7DFF"/>
<rect x="-137" y="-42" width="34" height="6" rx="3" fill="#1E3A6A"/>
<rect x="-137" y="-26" width="40" height="6" rx="3" fill="#1E3A6A"/>
<rect x="-137" y="-10" width="28" height="6" rx="3" fill="#1E3A6A"/>
<rect x="-137" y="6" width="36" height="6" rx="3" fill="#1E3A6A"/>
<rect x="-137" y="22" width="24" height="6" rx="3" fill="#1E3A6A"/>
<circle cx="-117" cy="64" r="8" fill="#FF3B5C"/><path d="M-121 64l3 3 5-6" fill="none" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
<text x="-70" y="-52" class="m" font-size="9.5" fill="#5E82B5">PROVEDORES // COTAS</text>
<rect x="-70" y="-42" width="182" height="6" rx="3" fill="#142C52"/><rect x="-70" y="-42" width="118" height="6" rx="3" fill="#38BDF8"/>
<circle cx="48" cy="-39" r="7.5" fill="#E0F2FF" stroke="#2F7DFF" stroke-width="2.2"/>
<rect x="-70" y="-22" width="182" height="6" rx="3" fill="#142C52"/><rect x="-70" y="-22" width="150" height="6" rx="3" fill="#2F7DFF"/>
<circle cx="80" cy="-19" r="7.5" fill="#E0F2FF" stroke="#2F7DFF" stroke-width="2.2"/>
<rect x="-70" y="-2" width="182" height="6" rx="3" fill="#142C52"/><rect x="-70" y="-2" width="84" height="6" rx="3" fill="#4C93FF"/>
<circle cx="14" cy="1" r="7.5" fill="#E0F2FF" stroke="#2F7DFF" stroke-width="2.2"/>
<rect x="-70" y="22" width="52" height="48" rx="9" fill="#0B1E3D" stroke="#2A4C82" stroke-width="1.2"/>
<rect x="-58" y="44" width="7" height="18" rx="2" fill="#2F7DFF"/><rect x="-46" y="36" width="7" height="26" rx="2" fill="#38BDF8"/><rect x="-34" y="30" width="7" height="32" rx="2" fill="#7CC4FF"/>
<rect x="-8" y="22" width="52" height="48" rx="9" fill="#0B1E3D" stroke="#2A4C82" stroke-width="1.2"/>
<circle cx="18" cy="46" r="14" fill="none" stroke="#223F6B" stroke-width="5"/>
<path d="M18 32a14 14 0 0 1 13 9" fill="none" stroke="#FF3B5C" stroke-width="5" stroke-linecap="round"/>
<text x="18" y="50" class="m" font-size="10" font-weight="700" fill="#EAF2FF" text-anchor="middle">75</text>
<rect x="52" y="22" width="60" height="48" rx="9" fill="#0B1E3D" stroke="#2A4C82" stroke-width="1.2"/>
<circle cx="82" cy="46" r="13" fill="url(#pj-orb)"/>
<circle cx="82" cy="46" r="18" fill="none" stroke="#38BDF8" stroke-opacity=".5" stroke-width="1" stroke-dasharray="2 4"/>
</g>
<rect x="78" y="-112" width="78" height="24" rx="12" fill="#0B1A33" stroke="#FF3B5C" stroke-width="1.2"/>
<circle cx="92" cy="-100" r="3.2" fill="#FF3B5C"/><text x="100" y="-96.5" class="m" font-size="8.5" font-weight="700" letter-spacing=".8" fill="#FFB3C0">OPEN SOURCE</text>
<circle cx="-160" cy="86" r="4.5" fill="#38BDF8"/><circle cx="150" cy="-100" r="3.2" fill="#7DD3FC"/><circle cx="158" cy="72" r="2.6" fill="#2F7DFF"/>
</g>`;
}

function artNoticias(cx, cy, scale = 1) {
  return `<g transform="translate(${cx} ${cy}) scale(${scale})">
<ellipse cx="0" cy="0" rx="150" ry="112" fill="url(#pj-glow)" opacity=".85"/>
<g transform="rotate(-14 -104 -14)">
<rect x="-132" y="-70" width="62" height="80" rx="10" fill="#0C1B34" stroke="#2E4E80" stroke-width="1.5"/>
<rect x="-120" y="-52" width="34" height="6" rx="3" fill="#38BDF8"/><rect x="-120" y="-38" width="40" height="4.5" rx="2.2" fill="#2F5B9E"/><rect x="-120" y="-27" width="30" height="4.5" rx="2.2" fill="#2F5B9E"/><rect x="-120" y="-16" width="36" height="4.5" rx="2.2" fill="#2F5B9E"/>
</g>
<g transform="rotate(14 108 -18)">
<rect x="78" y="-74" width="62" height="80" rx="10" fill="#0C1B34" stroke="#2E4E80" stroke-width="1.5"/>
<rect x="90" y="-56" width="34" height="6" rx="3" fill="#38BDF8"/><rect x="90" y="-42" width="40" height="4.5" rx="2.2" fill="#2F5B9E"/><rect x="90" y="-31" width="30" height="4.5" rx="2.2" fill="#2F5B9E"/><rect x="90" y="-20" width="36" height="4.5" rx="2.2" fill="#2F5B9E"/>
</g>
<g transform="rotate(-8 0 78)">
<rect x="-32" y="48" width="64" height="58" rx="10" fill="#0C1B34" stroke="#2E4E80" stroke-width="1.5"/>
<rect x="-20" y="62" width="34" height="6" rx="3" fill="#38BDF8"/><rect x="-20" y="74" width="40" height="4.5" rx="2.2" fill="#2F5B9E"/><rect x="-20" y="85" width="28" height="4.5" rx="2.2" fill="#2F5B9E"/>
</g>
<line x1="-70" y1="-8" x2="-56" y2="-2" stroke="#38BDF8" stroke-width="1.6" stroke-dasharray="3 4"/>
<line x1="78" y1="-16" x2="60" y2="-6" stroke="#38BDF8" stroke-width="1.6" stroke-dasharray="3 4"/>
<line x1="6" y1="48" x2="10" y2="34" stroke="#38BDF8" stroke-width="1.6" stroke-dasharray="3 4"/>
<path d="M0 -92 L80 -48 L80 44 L0 88 L-80 44 L-80 -48 Z" fill="#0B1A33" stroke="#4C93FF" stroke-width="1.9"/>
<path d="M0 -70 V28" stroke="#BAE6FD" stroke-width="3.2" stroke-linecap="round"/>
<path d="M-42 -42 H42" stroke="#BAE6FD" stroke-width="3.2" stroke-linecap="round"/>
<path d="M-42 -42 L-54 -8 H-30 Z" fill="none" stroke="#7DD3FC" stroke-width="2.2" stroke-linejoin="round"/>
<path d="M42 -42 L30 -8 H54 Z" fill="none" stroke="#7DD3FC" stroke-width="2.2" stroke-linejoin="round"/>
<path d="M-22 28 H22" stroke="#BAE6FD" stroke-width="3.2" stroke-linecap="round"/>
<circle cx="0" cy="-70" r="5" fill="#38BDF8"/>
<text x="92" y="92" class="m" font-size="26" font-weight="700" fill="#38BDF8">{ }</text>
<circle cx="-126" cy="72" r="4.5" fill="#38BDF8"/><circle cx="-112" cy="88" r="3" fill="#2F7DFF"/><circle cx="128" cy="58" r="3.2" fill="#7DD3FC"/>
</g>`;
}

function artFeira(cx, cy, scale = 1) {
  return `<g transform="translate(${cx} ${cy}) scale(${scale})">
<ellipse cx="0" cy="0" rx="146" ry="108" fill="url(#pj-glow)" opacity=".85"/>
<g transform="rotate(-9 -6 6)">
<rect x="-128" y="-72" width="232" height="138" rx="22" fill="url(#pj-win)" stroke="#4C93FF" stroke-width="1.9"/>
<circle cx="-128" cy="0" r="11" fill="#060A14" stroke="#4C93FF" stroke-width="1.8"/>
<circle cx="104" cy="0" r="11" fill="#060A14" stroke="#4C93FF" stroke-width="1.8"/>
<line x1="-74" y1="-72" x2="-74" y2="66" stroke="#2C4C80" stroke-width="1.6" stroke-dasharray="4 5"/>
<path d="M-52 -18 L-8 -38 L36 -18 L-8 2 Z" fill="#38BDF8" opacity=".92"/>
<path d="M-38 -10 V12 C-38 23 -25 29 -8 29 C9 29 22 23 22 12 V-10 L-8 4 Z" fill="#1D4ED8"/>
<line x1="-8" y1="2" x2="-8" y2="36" stroke="#BAE6FD" stroke-width="2.2"/>
<rect x="-38" y="44" width="60" height="8" rx="4" fill="#2F5B9E"/>
<circle cx="70" cy="-22" r="16" fill="none" stroke="#7DD3FC" stroke-width="2.4"/>
<path d="M61 -22l7 7 13 -15" fill="none" stroke="#7DD3FC" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="58" y="8" width="32" height="7" rx="3.5" fill="#2F5B9E"/>
<rect x="58" y="22" width="22" height="7" rx="3.5" fill="#2F5B9E"/>
</g>
<g>
<rect x="82" y="-104" width="16" height="16" rx="4" fill="#7DD3FC"/><rect x="104" y="-104" width="16" height="16" rx="4" fill="#2F7DFF"/><rect x="126" y="-104" width="10" height="16" rx="4" fill="#2F5B9E"/>
<rect x="82" y="-82" width="16" height="16" rx="4" fill="#2F5B9E"/><rect x="104" y="-82" width="16" height="16" rx="4" fill="#38BDF8"/><rect x="122" y="-80" width="14" height="12" rx="4" fill="#7DD3FC"/>
</g>
<circle cx="-128" cy="74" r="5" fill="#38BDF8"/><circle cx="-146" cy="52" r="3" fill="#2F7DFF"/><circle cx="-108" cy="90" r="2.6" fill="#7DD3FC"/>
</g>`;
}

function artMotif(cfg, cx, cy, scale) {
  if (cfg.motif === 'cabra') return artCabra(cx, cy, scale);
  if (cfg.motif === 'noticias') return artNoticias(cx, cy, scale);
  return artFeira(cx, cy, scale);
}

/* ----- cards desktop ----- */

function buildProjectDesktop(d, cfg) {
  const id = 'pj';
  const isFeature = cfg.motif === 'cabra';
  const W = 880;
  const H = isFeature ? 430 : cfg.motif === 'noticias' ? 330 : 316;
  const ind = projectIndicators(d, cfg);
  const repo = d.projectRepos[cfg.repo];
  const updated = repo?.pushed_at ? `atualizado em ${monthYear(repo.pushed_at.slice(0, 10))}` : '';
  const desc = `${cfg.title} (${USER}/${cfg.repo}) — ${cfg.tag.toLowerCase()}: ${cfg.desc.join(' ')} Tecnologias: ${cfg.tech.join(', ')}. ${ind.length ? `Indicadores reais: ${ind.join(', ')}.` : ''} Capa em arte conceitual vetorial; capturas reais ficam no repositório.`;

  const kicker = `${cfg.index} // ${cfg.tag}`;
  const heading = `${isFeature ? `<text x="30" y="118" class="s" font-size="64" font-weight="800" letter-spacing="-1.2" fill="url(#pj-title)">${esc(cfg.title)}</text>` : `<text x="30" y="110" class="s" font-size="42" font-weight="800" letter-spacing="-.8" fill="url(#pj-title)">${esc(cfg.title)}</text>`}`;

  if (isFeature) {
    return `${svgDoc({ w: W, h: H, title: `Projeto em destaque — ${cfg.title}`, desc })}
${frameDefs(id, W, H)}
<defs><linearGradient id="pj-title" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#8FCBFF"/></linearGradient></defs>
${projectButtonDefs(id)}
${frame(id, W, H)}
<text x="30" y="42" class="m" font-size="12.5" font-weight="700" letter-spacing="1.6" fill="#5CC8FF">${esc(kicker)}</text>
<text x="850" y="42" class="m" font-size="12" letter-spacing="1.1" fill="#7089AD" text-anchor="end">${esc(cfg.category)}</text>
${heading}
<text x="30" y="152" class="s" font-size="19.5" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[0])}</text>
<text x="30" y="179" class="s" font-size="19.5" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[1])}</text>
${pillRow(30, 200, cfg.tech)}
<text x="30" y="262" class="m" font-size="12" fill="#8FA6C4">${esc(ind.join(' · '))}</text>
${ctaButton(30, 284)}
<text x="30" y="352" class="m" font-size="10.5" fill="#5E7699">open source · licença MIT · capturas reais no repositório</text>

${artMotif(cfg, 686, 232, 1.02)}
<text x="850" y="408" class="m" font-size="9.5" letter-spacing="1.2" fill="#4F678A" text-anchor="end">ARTE CONCEITUAL</text>
</svg>`;
  }

  // cards menores: notícias (arte à esquerda) e feira (arte à direita)
  const artLeft = cfg.motif === 'noticias';
  const tx = artLeft ? 392 : 30;
  return `${svgDoc({ w: W, h: H, title: `Projeto — ${cfg.title}`, desc })}
${frameDefs(id, W, H)}
<defs><linearGradient id="pj-title" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#A9D6FF"/></linearGradient></defs>
${projectButtonDefs(id)}
${frame(id, W, H)}
<text x="${tx}" y="42" class="m" font-size="12.5" font-weight="700" letter-spacing="1.6" fill="#5CC8FF">${esc(kicker)}</text>
<text x="${tx}" y="70" class="m" font-size="11.5" letter-spacing="1.1" fill="#7089AD">${esc(cfg.category)}</text>
${artLeft
  ? `<text x="${tx}" y="118" class="s" font-size="42" font-weight="800" letter-spacing="-.8" fill="url(#pj-title)">${esc(cfg.title)}</text>`
  : `<text x="${tx}" y="118" class="s" font-size="42" font-weight="800" letter-spacing="-.8" fill="url(#pj-title)">${esc(cfg.title)}</text>`}
<text x="${tx}" y="${artLeft ? 152 : 152}" class="s" font-size="18" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[0])}</text>
<text x="${tx}" y="${artLeft ? 176 : 176}" class="s" font-size="18" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[1])}</text>
${pillRow(tx, artLeft ? 196 : 196, cfg.tech)}
<text x="${tx}" y="${artLeft ? 254 : 250}" class="m" font-size="12" fill="#8FA6C4">${esc(ind.join(' · '))}</text>
${ctaButton(tx, artLeft ? 270 : 262, 200, 40)}
${artMotif(cfg, artLeft ? 192 : 700, artLeft ? 196 : 176, 0.92)}
<text x="${artLeft ? 30 : 850}" y="${H - 16}" class="m" font-size="9.5" letter-spacing="1.2" fill="#4F678A" text-anchor="${artLeft ? 'start' : 'end'}">ARTE CONCEITUAL</text>
</svg>`;
}

/* ----- cards mobile (640) ----- */

function buildProjectMobile(d, cfg) {
  const id = 'pm';
  const W = 640;
  const isFeature = cfg.motif === 'cabra';
  const ind = projectIndicators(d, cfg);
  const desc = `${cfg.title} (${USER}/${cfg.repo}) — versão mobile do card: ${cfg.desc.join(' ')} Tecnologias: ${cfg.tech.join(', ')}. ${ind.length ? `Indicadores reais: ${ind.join(', ')}.` : ''} Capa em arte conceitual vetorial.`;

  const titleY = isFeature ? 106 : 98;
  const descY = isFeature ? 138 : 130;
  const pillsY = isFeature ? 180 : 172;
  const divY = isFeature ? 224 : 216;
  const artTop = divY + 10;
  const artH = isFeature ? 256 : 220;
  const artBottom = artTop + artH;
  const indY = artBottom + 27;
  const btnY = artBottom + 42;
  const H = btnY + 44 + 18;

  return `${svgDoc({ w: W, h: H, title: `Projeto — ${cfg.title}`, desc })}
${frameDefs(id, W, H)}
<defs><linearGradient id="pj-title" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#8FCBFF"/></linearGradient></defs>
${projectButtonDefs(id)}
${frame(id, W, H)}
<text x="26" y="40" class="m" font-size="12.5" font-weight="700" letter-spacing="1.6" fill="#5CC8FF">${esc(cfg.index)} // ${esc(cfg.tag)}</text>
<text x="614" y="40" class="m" font-size="10.5" letter-spacing="1" fill="#7089AD" text-anchor="end">${esc(cfg.category)}</text>
<text x="24" y="${titleY}" class="s" font-size="${isFeature ? 54 : 38}" font-weight="800" letter-spacing="-1" fill="url(#pj-title)">${esc(cfg.title)}</text>
<text x="26" y="${descY}" class="s" font-size="17.5" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[0])}</text>
<text x="26" y="${descY + 24}" class="s" font-size="17.5" font-weight="500" fill="#B9C8E0">${esc(cfg.desc[1])}</text>
${pillRow(26, pillsY, cfg.tech)}
${hairline(26, 614, divY, '#1B2E50')}
<rect x="26" y="${artTop}" width="588" height="${artH}" rx="18" fill="#081326" stroke="#1E3558" stroke-width="1.1"/>
${artMotif(cfg, 320, artTop + artH / 2 - 2, isFeature ? 0.9 : 0.86)}
<text x="602" y="${artBottom - 16}" class="m" font-size="9.5" letter-spacing="1.2" fill="#4F678A" text-anchor="end">ARTE CONCEITUAL</text>
<text x="26" y="${indY}" class="m" font-size="12.5" fill="#8FA6C4">${esc(ind.join(' · '))}</text>
${ctaButton(26, btnY, 218, 44)}
<text x="614" y="${btnY + 28}" class="m" font-size="10.5" fill="#5E7699" text-anchor="end">${isFeature ? 'captura real abaixo ↓' : 'capturas no repositório'}</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Validação e escrita atômica                                         */
/* ------------------------------------------------------------------ */

function validateSvg(name, svg) {
  if (typeof svg !== 'string') throw new Error(`${name}: SVG vazio`);
  if (!svg.startsWith('<svg ') || !svg.trimEnd().endsWith('</svg>')) throw new Error(`${name}: estrutura SVG inválida`);
  if (/(undefined|NaN|\[object Object\])/.test(svg)) throw new Error(`${name}: contém valor inválido (undefined/NaN)`);
  if (Buffer.byteLength(svg, 'utf8') > 120000) throw new Error(`${name}: SVG muito grande`);
}

async function writeAllAtomically(files) {
  await mkdir(OUT_DIR, { recursive: true });
  const entries = Object.entries(files);
  const temps = [];

  for (const [name, svg] of entries) {
    validateSvg(name, svg);
    const tmp = path.join(OUT_DIR, `.${name}.tmp`);
    await writeFile(tmp, svg, 'utf8');
    temps.push([tmp, path.join(OUT_DIR, name)]);
  }

  for (const [tmp, dest] of temps) {
    try {
      await rename(tmp, dest);
    } catch {
      await unlink(dest).catch(() => {});
      await rename(tmp, dest);
    }
  }

  for (const f of await readdir(OUT_DIR)) {
    if (/^\.(dashboard|project)-.*\.svg\.tmp$/.test(f)) await unlink(path.join(OUT_DIR, f)).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  console.log(`Coletando dados públicos de ${USER}${TOKEN ? '' : ' (sem token: limite de API reduzido)'}...`);

  const [profile, allRepos, contributions, types] = await Promise.all([
    getProfile(),
    getRepos(),
    getContributions(),
    getContributionTypes(),
  ]);

  const repos = allRepos.filter((r) => r.name !== USER);
  if (!repos.length) throw new Error('Nenhum repositório público com código encontrado.');
  const totalStars = allRepos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);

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
    totalStars,
    languages,
    stats,
    types,
    projectRepos,
    releases,
    contributionsSource: contributions.source,
  };

  const files = {
    'dashboard-metrics.svg': buildMetricsDesktop(data),
    'dashboard-metrics-mobile.svg': buildMetricsMobile(data),
    'dashboard-insights.svg': buildInsightsDesktop(data),
    'dashboard-insights-mobile.svg': buildInsightsMobile(data),
    ...Object.fromEntries(PROJECTS.flatMap((cfg) => {
      const slug = cfg.repo.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return [
        [`project-${slug}.svg`, buildProjectDesktop(data, cfg)],
        [`project-${slug}-mobile.svg`, buildProjectMobile(data, cfg)],
      ];
    })),
  };

  await writeAllAtomically(files);

  console.log(`Fonte do calendário: ${contributions.source}`);
  console.log(`Contribuições (12m): ${stats.total} | dias ativos: ${stats.activeDays} | maior sequência: ${stats.longest} | pico: ${stats.peak.count} em ${stats.peak.date}`);
  console.log(`Repos públicos: ${profile.public_repos} | estrelas: ${totalStars} | seguidores: ${profile.followers}`);
  if (types) console.log(`Commits públicos: ${types.commits} | PRs: ${types.pullRequests} | Issues: ${types.issues} | Reviews: ${types.reviews}`);
  console.log(`Linguagens: ${languages.all.slice(0, 5).map((l) => `${l.name} ${pct(l.bytes, languages.totalBytes)}`).join(', ')}`);
  console.log(`Arquivos atualizados: ${Object.keys(files).join(', ')}`);
}

main().catch((error) => {
  console.error(`Falha ao gerar os cards (os arquivos anteriores foram preservados): ${error.message}`);
  process.exitCode = 1;
});