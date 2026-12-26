#!/usr/bin/env node
/**
 * Syncs MODELS in benchmarks/aa-accuracy-vs-hallucination/index.html with live
 * Artificial Analysis Omniscience and AA-Briefcase public JSON APIs.
 *
 * Usage:
 *   node scripts/sync-aa.mjs                    Refresh existing models in place
 *   node scripts/sync-aa.mjs --dry-run          Preview changes without writing
 *   node scripts/sync-aa.mjs --check            Exit 1 if any model has drifted
 *   node scripts/sync-aa.mjs --list [query]     List AA models with full metrics
 *   node scripts/sync-aa.mjs --add slug1,slug2  Add new AA model slugs
 *   node scripts/sync-aa.mjs --input file.json  Use a saved AA JSON snapshot
 *   node scripts/sync-aa.mjs --save-json file.json  Save fetched AA JSON snapshot
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(REPO_ROOT, 'benchmarks', 'aa-accuracy-vs-hallucination', 'index.html');

const AA_ORIGIN = 'https://artificialanalysis.ai';
const AA_OMNI_API = `${AA_ORIGIN}/api/evaluations/omniscience/models`;
const AA_BRIEFCASE_API = `${AA_ORIGIN}/api/evaluations/aa-briefcase/models`;
const FETCH_HEADERS = {
  'user-agent': 'Mozilla/5.0 (compatible; aa-benchmark-sync/1.0)',
  accept: 'application/json'
};
const SUPPORTED_CREATORS = ['openai', 'google', 'anthropic'];
const BRIEFCASE_TASK_COUNT = 91;

function printHelp() {
  console.log([
    'Usage: node scripts/sync-aa.mjs [options]',
    '',
    'Options:',
    '  --dry-run             Show planned changes without modifying index.html',
    '  --check               Like --dry-run, exits with code 1 if drift is found',
    '  --list [query]        List live AA models with Omniscience and Briefcase data',
    '  --add slug1,slug2     Add new model slugs (comma-separated) to index.html',
    '  --input <path>        Read saved AA JSON snapshot from disk instead of fetching live',
    '  --save-json <path>    Write fetched live AA JSON snapshot to disk',
    '  -h, --help            Show this help message',
    '',
    'Note: If a local proxy blocks outbound fetch, clear HTTP_PROXY and HTTPS_PROXY first.'
  ].join('\n'));
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    check: false,
    list: false,
    listQuery: '',
    addSlugs: [],
    inputPath: null,
    saveJsonPath: null,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--check') {
      opts.dryRun = true;
      opts.check = true;
    } else if (arg === '--list') {
      opts.list = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.listQuery = next;
        i++;
      }
    } else if (arg === '--add') {
      const next = argv[++i];
      if (!next) throw new Error('--add requires a comma-separated list of AA model slugs.');
      for (const s of next.split(',').map(x => x.trim()).filter(Boolean)) {
        opts.addSlugs.push(s);
      }
    } else if (arg === '--input') {
      opts.inputPath = argv[++i];
      if (!opts.inputPath) throw new Error('--input requires a file path.');
    } else if (arg === '--save-json') {
      opts.saveJsonPath = argv[++i];
      if (!opts.saveJsonPath) throw new Error('--save-json requires a file path.');
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url, { headers: FETCH_HEADERS });
  } catch (err) {
    const proxySet = Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy);
    const hint = proxySet
      ? ' Proxy env vars (HTTP_PROXY/HTTPS_PROXY) are set; try clearing them before running.'
      : '';
    throw new Error(`Network fetch failed for ${url}: ${err.message}.${hint}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.json();
}

async function fetchLiveAAData() {
  const [omniscience, briefcase] = await Promise.all([
    fetchJson(AA_OMNI_API),
    fetchJson(AA_BRIEFCASE_API)
  ]);
  if (!Array.isArray(omniscience) || !omniscience.length) {
    throw new Error(`Unexpected response from ${AA_OMNI_API}: expected non-empty array.`);
  }
  if (!Array.isArray(briefcase) || !briefcase.length) {
    throw new Error(`Unexpected response from ${AA_BRIEFCASE_API}: expected non-empty array.`);
  }
  return { omniscience, briefcase };
}

function extractMetrics(omniModel, briefModel) {
  if (!omniModel || !briefModel) return null;
  const omniCost = omniModel.evalCost?.total;
  const briefCost = briefModel.evalCost?.total;
  const briefTimeSec = briefModel.evalTimePerTask;
  if (
    typeof omniModel.accuracy !== 'number' ||
    typeof omniModel.hallucinationRate !== 'number' ||
    typeof omniModel.score !== 'number' ||
    typeof omniCost !== 'number' ||
    typeof briefModel.score !== 'number' ||
    typeof briefCost !== 'number' ||
    typeof briefTimeSec !== 'number'
  ) {
    return null;
  }
  return {
    accuracy: omniModel.accuracy,
    hallucinationRate: omniModel.hallucinationRate,
    netScore: omniModel.score,
    totalCost: Number(omniCost.toFixed(4)),
    briefcaseElo: briefModel.score,
    briefcaseTotalCost: Number(briefCost.toFixed(4)),
    briefcaseCostPerTask: Number((briefCost / BRIEFCASE_TASK_COUNT).toFixed(4)),
    briefcaseTimePerTaskMin: Number((briefTimeSec / 60).toFixed(2))
  };
}

function deriveFamily(shortName) {
  return shortName.replace(/\s*\([^)]*\)\s*$/, '').trim() || shortName;
}

function jsString(str) {
  return "'" + String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
}

function formatModelsBlock(models, eol) {
  const lines = ['  const MODELS = ['];
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    if (i > 0 && models[i - 1].family !== m.family) {
      lines.push('');
    }
    const comma = i < models.length - 1 ? ',' : '';
    lines.push(
      `    { slug: ${jsString(m.slug)}, family: ${jsString(m.family)}, shortName: ${jsString(m.shortName)}, ` +
      `creatorSlug: ${jsString(m.creatorSlug)}, creatorName: ${jsString(m.creatorName)}, ` +
      `accuracy: ${m.accuracy}, hallucinationRate: ${m.hallucinationRate}, netScore: ${m.netScore}, ` +
      `totalCost: ${m.totalCost}, briefcaseElo: ${m.briefcaseElo}, briefcaseTotalCost: ${m.briefcaseTotalCost}, ` +
      `briefcaseCostPerTask: ${m.briefcaseCostPerTask}, briefcaseTimePerTaskMin: ${m.briefcaseTimePerTaskMin} }${comma}`
    );
  }
  lines.push('  ];');
  return lines.join(eol);
}

function readCurrentModels(html) {
  const match = html.match(/  const MODELS = \[[\s\S]*?\r?\n  \];/);
  if (!match) throw new Error('Could not locate const MODELS = [...] block in index.html');
  const arrLiteral = match[0].replace(/^  const MODELS = /, '').replace(/;$/, '');
  const models = new Function(`return (${arrLiteral});`)();
  if (!Array.isArray(models)) throw new Error('Parsed MODELS is not an array');
  return { models, matchText: match[0] };
}

function checkBounds(html, models) {
  const warnings = [];
  const metricsBlockMatch = html.match(/  const METRICS = \{[\s\S]*?\r?\n  \};/);
  if (!metricsBlockMatch) return warnings;
  const metricsBlock = metricsBlockMatch[0];

  const maxTotalCost = Math.max(...models.map(m => m.totalCost));
  const minTotalCost = Math.min(...models.map(m => m.totalCost));
  const maxBriefElo = Math.max(...models.map(m => m.briefcaseElo));
  const minBriefElo = Math.min(...models.map(m => m.briefcaseElo));
  const maxBriefCost = Math.max(...models.map(m => m.briefcaseTotalCost));
  const minBriefCost = Math.min(...models.map(m => m.briefcaseTotalCost));

  const tcMatch = metricsBlock.match(/\btotalCost:\s*\{[\s\S]*?baseBounds:\s*\(\)\s*=>\s*\(state\.costScale === 'log' \? \[([^,]+),\s*([^\]]+)\] : \[([^,]+),\s*([^\]]+)\]\)/);
  if (tcMatch) {
    const [, logMin, logMax, linMin, linMax] = tcMatch.map(Number);
    if (minTotalCost < logMin || maxTotalCost > logMax) {
      warnings.push(`totalCost [${minTotalCost}, ${maxTotalCost}] exceeds log baseBounds [${logMin}, ${logMax}]`);
    }
    if (minTotalCost < linMin || maxTotalCost > linMax) {
      warnings.push(`totalCost [${minTotalCost}, ${maxTotalCost}] exceeds linear baseBounds [${linMin}, ${linMax}]`);
    }
  }

  const eloMatch = metricsBlock.match(/\bbriefcaseElo:\s*\{[\s\S]*?baseBounds:\s*\(\)\s*=>\s*\[([^,]+),\s*([^\]]+)\]/);
  if (eloMatch) {
    const [, eloMin, eloMax] = eloMatch.map(Number);
    if (minBriefElo < eloMin || maxBriefElo > eloMax) {
      warnings.push(`briefcaseElo [${minBriefElo}, ${maxBriefElo}] exceeds baseBounds [${eloMin}, ${eloMax}]`);
    }
  }

  const bcMatch = metricsBlock.match(/\bbriefcaseTotalCost:\s*\{[\s\S]*?baseBounds:\s*\(\)\s*=>\s*\(state\.costScale === 'log' \? \[([^,]+),\s*([^\]]+)\] : \[([^,]+),\s*([^\]]+)\]\)/);
  if (bcMatch) {
    const [, logMin, logMax, linMin, linMax] = bcMatch.map(Number);
    if (minBriefCost < logMin || maxBriefCost > logMax) {
      warnings.push(`briefcaseTotalCost [${minBriefCost}, ${maxBriefCost}] exceeds log baseBounds [${logMin}, ${logMax}]`);
    }
    if (minBriefCost < linMin || maxBriefCost > linMax) {
      warnings.push(`briefcaseTotalCost [${minBriefCost}, ${maxBriefCost}] exceeds linear baseBounds [${linMin}, ${linMax}]`);
    }
  }

  const maxCpt = Math.max(...models.map(m => m.briefcaseCostPerTask));
  const minCpt = Math.min(...models.map(m => m.briefcaseCostPerTask));
  const cptMatch = metricsBlock.match(/\bbriefcaseCostPerTask:\s*\{[\s\S]*?baseBounds:\s*\(\)\s*=>\s*\(state\.costScale === 'log' \? \[([^,]+),\s*([^\]]+)\] : \[([^,]+),\s*([^\]]+)\]\)/);
  if (cptMatch) {
    const [, logMin, logMax, linMin, linMax] = cptMatch.map(Number);
    if (minCpt < logMin || maxCpt > logMax) {
      warnings.push(`briefcaseCostPerTask [${minCpt}, ${maxCpt}] exceeds log baseBounds [${logMin}, ${logMax}]`);
    }
    if (minCpt < linMin || maxCpt > linMax) {
      warnings.push(`briefcaseCostPerTask [${minCpt}, ${maxCpt}] exceeds linear baseBounds [${linMin}, ${linMax}]`);
    }
  }

  const maxTpt = Math.max(...models.map(m => m.briefcaseTimePerTaskMin));
  const minTpt = Math.min(...models.map(m => m.briefcaseTimePerTaskMin));
  const tptMatch = metricsBlock.match(/\bbriefcaseTimePerTaskMin:\s*\{[\s\S]*?baseBounds:\s*\(\)\s*=>\s*\(state\.costScale === 'log' \? \[([^,]+),\s*([^\]]+)\] : \[([^,]+),\s*([^\]]+)\]\)/);
  if (tptMatch) {
    const [, logMin, logMax, linMin, linMax] = tptMatch.map(Number);
    if (minTpt < logMin || maxTpt > logMax) {
      warnings.push(`briefcaseTimePerTaskMin [${minTpt}, ${maxTpt}] exceeds log baseBounds [${logMin}, ${logMax}]`);
    }
    if (minTpt < linMin || maxTpt > linMax) {
      warnings.push(`briefcaseTimePerTaskMin [${minTpt}, ${maxTpt}] exceeds linear baseBounds [${linMin}, ${linMax}]`);
    }
  }

  return warnings;
}

function updateHtmlCounts(html, models) {
  const total = models.length;
  const counts = {
    openai: models.filter(m => m.creatorSlug === 'openai').length,
    google: models.filter(m => m.creatorSlug === 'google').length,
    anthropic: models.filter(m => m.creatorSlug === 'anthropic').length
  };

  let out = html;
  out = out.replace(
    /(<meta name="description" content="AA-Omniscience and AA-Briefcase benchmarks across )\d+( OpenAI, Google, and Anthropic model variants)/,
    `$1${total}$2`
  );
  out = out.replace(
    /(<span id="model-trigger-label">Models \()\d+\/\d+(\)<\/span>)/,
    `$1${total}/${total}$2`
  );
  out = out.replace(/(<span class="legend-count" id="count-openai">\()\d+(\)<\/span>)/, `$1${counts.openai}$2`);
  out = out.replace(/(<span class="legend-count" id="count-google">\()\d+(\)<\/span>)/, `$1${counts.google}$2`);
  out = out.replace(/(<span class="legend-count" id="count-anthropic">\()\d+(\)<\/span>)/, `$1${counts.anthropic}$2`);
  out = out.replace(
    /(<svg class="plot" id="plot" role="img" aria-label="Scatter plot comparing AA-Omniscience and AA-Briefcase metrics across )\d+( OpenAI, Google, and Anthropic models\."><\/svg>)/,
    `$1${total}$2`
  );
  return out;
}

function validateHtmlScript(html) {
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!scriptMatch) throw new Error('Could not find <script> block in index.html');
  new Function(scriptMatch[1]);
}

function insertModel(models, newEntry) {
  const sameFamilyIdx = models.map(m => m.family).lastIndexOf(newEntry.family);
  if (sameFamilyIdx >= 0) {
    models.splice(sameFamilyIdx + 1, 0, newEntry);
    return;
  }
  const sameCreatorIdx = models.map(m => m.creatorSlug).lastIndexOf(newEntry.creatorSlug);
  if (sameCreatorIdx >= 0) {
    models.splice(sameCreatorIdx + 1, 0, newEntry);
    return;
  }
  models.push(newEntry);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  let data;
  let sourceLabel;
  if (opts.inputPath) {
    const resolved = path.resolve(opts.inputPath);
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!Array.isArray(parsed?.omniscience) || !Array.isArray(parsed?.briefcase)) {
      throw new Error(`Invalid snapshot format in ${resolved}: expected { omniscience: [], briefcase: [] }.`);
    }
    data = parsed;
    sourceLabel = resolved;
  } else {
    data = await fetchLiveAAData();
    sourceLabel = `${AA_OMNI_API} + ${AA_BRIEFCASE_API}`;
    if (opts.saveJsonPath) {
      const outPath = path.resolve(opts.saveJsonPath);
      fs.writeFileSync(outPath, JSON.stringify(data));
      console.log(`Saved AA JSON snapshot to ${outPath}`);
    }
  }

  const omniBySlug = new Map(data.omniscience.map(m => [m.slug, m]));
  const briefBySlug = new Map(data.briefcase.map(m => [m.slug, m]));
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  const { models, matchText } = readCurrentModels(html);
  const existingSlugs = new Set(models.map(m => m.slug));

  console.log(`Source: ${sourceLabel} (${omniBySlug.size} Omniscience, ${briefBySlug.size} Briefcase models)`);

  if (opts.list) {
    const re = opts.listQuery ? new RegExp(opts.listQuery, 'i') : null;
    const rows = [];
    for (const briefModel of data.briefcase) {
      const omniModel = omniBySlug.get(briefModel.slug);
      const metrics = extractMetrics(omniModel, briefModel);
      if (!metrics) continue;
      const label = `${briefModel.slug} ${briefModel.shortName || briefModel.name || ''} ${briefModel.creator?.name || ''}`;
      if (re && !re.test(label)) continue;
      rows.push({
        slug: briefModel.slug,
        shortName: briefModel.shortName || briefModel.name,
        creator: briefModel.creator?.slug || 'unknown',
        inChart: existingSlugs.has(briefModel.slug),
        ...metrics
      });
    }
    rows.sort((a, b) => b.briefcaseElo - a.briefcaseElo);
    console.log(`Models with complete Omniscience + Briefcase metrics: ${rows.length}`);
    for (const r of rows) {
      const tag = r.inChart ? '[in chart]' : '          ';
      console.log(
        `${tag} ${r.slug.padEnd(34)} | ${(r.shortName || '').padEnd(32)} | ` +
        `acc ${(r.accuracy * 100).toFixed(1)}% | hal ${(r.hallucinationRate * 100).toFixed(1)}% | ` +
        `cost $${r.totalCost.toFixed(2).padStart(7)} | elo ${r.briefcaseElo.toFixed(1).padStart(6)} | ` +
        `bCost/t $${r.briefcaseCostPerTask.toFixed(2).padStart(5)} | bTime ${r.briefcaseTimePerTaskMin.toFixed(1).padStart(4)}m`
      );
    }
    return;
  }

  const updatedModels = models.map(m => ({ ...m }));
  const metricKeys = [
    'accuracy',
    'hallucinationRate',
    'netScore',
    'totalCost',
    'briefcaseElo',
    'briefcaseTotalCost',
    'briefcaseCostPerTask',
    'briefcaseTimePerTaskMin'
  ];
  const changes = [];
  const missing = [];

  for (const entry of updatedModels) {
    const omniModel = omniBySlug.get(entry.slug);
    const briefModel = briefBySlug.get(entry.slug);
    if (!omniModel || !briefModel) {
      missing.push(entry.slug);
      continue;
    }
    const live = extractMetrics(omniModel, briefModel);
    if (!live) {
      missing.push(`${entry.slug} (incomplete metrics on AA)`);
      continue;
    }
    const fieldDiffs = [];
    for (const key of metricKeys) {
      const prev = entry[key];
      if (typeof prev !== 'number' || Math.abs(live[key] - prev) > 1e-12) {
        fieldDiffs.push(`${key}: ${prev} -> ${live[key]}`);
        entry[key] = live[key];
      }
    }
    if (fieldDiffs.length) {
      changes.push({ type: 'update', slug: entry.slug, details: fieldDiffs.join(', ') });
    }
  }

  const unsupportedCreators = new Set();
  const pendingAdds = [];
  for (const slug of opts.addSlugs) {
    if (existingSlugs.has(slug)) {
      console.log(`Skipping already-present slug: ${slug}`);
      continue;
    }
    const omniModel = omniBySlug.get(slug);
    const briefModel = briefBySlug.get(slug);
    if (!omniModel || !briefModel) {
      throw new Error(`Requested --add slug not found in both AA APIs: ${slug}`);
    }
    const live = extractMetrics(omniModel, briefModel);
    if (!live) {
      throw new Error(`Requested --add slug is missing required Omniscience or Briefcase metrics on AA: ${slug}`);
    }
    const shortName = briefModel.shortName || omniModel.shortName || briefModel.name || slug;
    const creatorSlug = briefModel.creator?.slug || omniModel.creator?.slug || 'unknown';
    const creatorName = briefModel.creator?.name || omniModel.creator?.name || creatorSlug;
    if (!SUPPORTED_CREATORS.includes(creatorSlug)) {
      unsupportedCreators.add(`${creatorName} (${creatorSlug})`);
    }
    pendingAdds.push({
      effortLevel: typeof briefModel.effort?.level === 'number' ? briefModel.effort.level : -1,
      entry: {
        slug,
        family: deriveFamily(shortName),
        shortName,
        creatorSlug,
        creatorName,
        ...live
      }
    });
    existingSlugs.add(slug);
  }

  pendingAdds.sort((a, b) => {
    if (a.entry.family !== b.entry.family) return a.entry.family.localeCompare(b.entry.family);
    return b.effortLevel - a.effortLevel;
  });

  for (const { entry } of pendingAdds) {
    insertModel(updatedModels, entry);
    changes.push({
      type: 'add',
      slug: entry.slug,
      details: `${entry.shortName} | acc ${(entry.accuracy * 100).toFixed(1)}%, hal ${(entry.hallucinationRate * 100).toFixed(1)}%, cost $${entry.totalCost}, elo ${entry.briefcaseElo}, bCost $${entry.briefcaseTotalCost}, bCost/t $${entry.briefcaseCostPerTask}, bTime ${entry.briefcaseTimePerTaskMin}m`
    });
  }

  if (missing.length) {
    console.warn(`Warning: ${missing.length} existing model(s) missing or incomplete on AA: ${missing.join(', ')}`);
  }
  if (unsupportedCreators.size) {
    console.warn(
      `Warning: Added model(s) use creator(s) not wired into the chart legend/colors yet: ${[...unsupportedCreators].join(', ')}. ` +
      'Update ALL_CREATORS, legend buttons, and creatorColor() in index.html.'
    );
  }

  if (!changes.length) {
    console.log(`All ${updatedModels.length} models in index.html already match AA data (0 changes).`);
    return;
  }

  console.log(`Planned changes (${changes.length}):`);
  for (const c of changes) {
    console.log(`  [${c.type.toUpperCase()}] ${c.slug}: ${c.details}`);
  }

  const boundWarnings = checkBounds(html, updatedModels);
  for (const w of boundWarnings) {
    console.warn(`Warning: ${w}. Expand METRICS baseBounds() in index.html if needed.`);
  }

  if (opts.dryRun) {
    console.log('Dry run complete; index.html was not modified.');
    if (opts.check) process.exitCode = 1;
    return;
  }

  const nextBlock = formatModelsBlock(updatedModels, eol);
  let nextHtml = html.replace(matchText, nextBlock);
  nextHtml = updateHtmlCounts(nextHtml, updatedModels);
  validateHtmlScript(nextHtml);

  fs.writeFileSync(HTML_PATH, nextHtml, 'utf8');
  console.log(`Updated ${HTML_PATH} (${updatedModels.length} models).`);
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
