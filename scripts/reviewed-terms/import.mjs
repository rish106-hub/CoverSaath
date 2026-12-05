// Owner-run importer for reviewed product terms (ADR 0048, T3). Why it exists: insurer terms the owner reviewed offline may enter the global
// reviewed_product_terms table only after the hash, the owner review and the quote on the cached insurer page all re-verify here, on the API host.
//
// Usage (DATABASE_URL names the database; runtime dependencies only, so it runs as plain node in the API image):
//   node scripts/reviewed-terms/import.mjs <approved file|dir>                 dry run (default): checks everything, writes nothing
//   node scripts/reviewed-terms/import.mjs --apply <approved file|dir>         checks everything first, then writes one batch per file
//   node scripts/reviewed-terms/import.mjs --retire <batch>                    stamps superseded_at on the current rows of one batch
//   node scripts/reviewed-terms/import.mjs --preflight <hash file|dir>         read-only: per version, page hashes against the cached pack
//   node scripts/reviewed-terms/import.mjs --count <approved dir|file>         read-only: current and served rows per file (post-import smoke)
// Exit code 1 on any refusal, 0 otherwise. Output is counts and fact keys only: never a quote, a value or a UIN. Any failed check writes nothing.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ReferenceCacheRepository } from '../../src/backend/repositories/reference-cache-repository.js';
import { ReviewedTermsRepository } from '../../src/backend/repositories/reviewed-terms-repository.js';
import { readInsurerPack } from '../../src/backend/services/policy-evidence-service.js';
import { createDatabase } from '../../src/backend/database/postgres/db.js';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../../src/backend/database/postgres/pool.js';
import { batchName, checkFact, headerError, preflightPage, rowOf } from './lib.mjs';

const MODES = ['--apply', '--retire', '--preflight', '--count'];

function parseArguments(argv) {
  const modes = argv.filter(argument => MODES.includes(argument));
  const rest = argv.filter(argument => !MODES.includes(argument));
  if (modes.length > 1 || rest.length !== 1) return null;
  return { mode: modes[0] ?? '--dry-run', target: rest[0] };
}

function jsonFiles(target) {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target).filter(name => name.endsWith('.json')).sort().map(name => join(target, name));
}

export async function runImporter({ argv, database, now = new Date(), out = line => process.stdout.write(`${line}\n`) }) {
  const parsed = parseArguments(argv);
  if (!parsed) {
    out('usage refused: one mode (--apply, --retire, --preflight, --count or none) and one path');
    return 1;
  }
  const terms = new ReviewedTermsRepository(database, { clock: () => now });
  const referenceCache = new ReferenceCacheRepository(database);
  const { mode, target } = parsed;

  if (mode === '--retire') {
    const retired = await terms.retireBatch(target);
    out(`retire rows=${retired}`);
    return 0;
  }

  let files;
  try {
    files = jsonFiles(target).map(file => JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    out('refused input=unreadable');
    return 1;
  }
  if (files.length === 0) {
    out('refused input=empty');
    return 1;
  }
  const packs = new Map();
  const packOf = async versionId => {
    if (!packs.has(versionId)) packs.set(versionId, await readInsurerPack({ referenceCache, versionId }));
    return packs.get(versionId);
  };

  if (mode === '--preflight') {
    let refused = 0;
    const rows = files.flat();
    const versions = [...new Set(rows.map(row => row?.versionId))];
    for (const [index, versionId] of versions.entries()) {
      const body = typeof versionId === 'string' ? await packOf(versionId) : null;
      const pages = rows.filter(row => row?.versionId === versionId);
      const tally = { pages: pages.length, shaMatch: 0, textMatch: 0, noChunks: 0 };
      for (const row of pages) {
        const result = body ? preflightPage(row, body) : { shaMatch: false, textMatch: false, noChunks: false };
        tally.shaMatch += result.shaMatch ? 1 : 0;
        tally.textMatch += result.textMatch ? 1 : 0;
        tally.noChunks += result.noChunks ? 1 : 0;
      }
      const ok = body && tally.shaMatch === tally.pages && tally.textMatch === tally.pages && tally.noChunks === 0;
      if (!ok) refused += 1;
      out(`preflight version=${index + 1} pack=${body ? 'found' : 'missing'} pages=${tally.pages} sha_match=${tally.shaMatch} text_match=${tally.textMatch} no_chunks=${tally.noChunks} ${ok ? 'ok' : 'refused'}`);
    }
    return refused === 0 ? 0 : 1;
  }

  if (mode === '--count') {
    for (const [index, header] of files.entries()) {
      if (typeof header?.fss_version_id !== 'string') {
        out(`count file=${index + 1} refused=header`);
        return 1;
      }
      const current = await terms.listCurrent({ versionId: header.fss_version_id });
      out(`count file=${index + 1} current=${current.length} served=${current.filter(row => row.headline).length}`);
    }
    return 0;
  }

  // Dry run and apply: check every fact of every file first. One failed check anywhere means nothing is written.
  let refusals = 0;
  const plans = [];
  const seen = new Set();
  for (const [index, header] of files.entries()) {
    const label = `file=${index + 1}`;
    const problem = headerError(header);
    // WHY: an approved file with no facts has nothing to write and nothing to verify, so it is skipped; every other header problem still refuses the run.
    if (problem === 'facts' && Array.isArray(header.facts) && header.facts.length === 0) {
      out(`skipped ${label} facts=0`);
      continue;
    }
    if (problem) {
      out(`refused ${label} check=${problem}`);
      refusals += 1;
      continue;
    }
    const body = await packOf(header.fss_version_id);
    const rows = [];
    let unchanged = 0;
    let superseded = 0;
    const current = new Map((await terms.listCurrent({ versionId: header.fss_version_id })).map(row => [row.fact_key, row]));
    for (const fact of header.facts) {
      const failed = checkFact(header, fact, body);
      const duplicate = !failed && seen.has(`${header.fss_version_id}|${fact.key}`);
      if (failed || duplicate) {
        out(`refused ${label} key=${typeof fact?.key === 'string' ? fact.key.slice(0, 64) : 'unknown'} check=${failed ?? 'duplicate_key'}`);
        refusals += 1;
        continue;
      }
      seen.add(`${header.fss_version_id}|${fact.key}`);
      const existing = current.get(fact.key);
      if (existing?.review_hash === fact.review_hash) {
        unchanged += 1;
        continue;
      }
      // WHY: the row id is derived from the review hash, and a retired row keeps its id forever (append-only), so the same review cannot be
      // imported again after its batch was retired. The owner re-reviews (new hash) instead of the importer reusing an id.
      const retiredTwin = await database.one('SELECT id FROM reviewed_product_terms WHERE review_hash = ? AND superseded_at IS NOT NULL', [fact.review_hash]);
      if (retiredTwin) {
        out(`refused ${label} key=${fact.key} check=already_retired`);
        refusals += 1;
        continue;
      }
      if (existing) superseded += 1;
      rows.push(rowOf(header, fact));
    }
    plans.push({ header, rows, unchanged, superseded });
  }
  if (refusals > 0) {
    out(`refused total=${refusals} written=0`);
    return 1;
  }
  let inserted = 0;
  let superseded = 0;
  let unchanged = 0;
  for (const plan of plans) {
    unchanged += plan.unchanged;
    if (mode === '--apply' && plan.rows.length > 0) {
      const result = await terms.importBatch({ rows: plan.rows, batch: batchName(plan.header.uin, now) });
      inserted += result.inserted;
      superseded += result.superseded;
    } else {
      inserted += plan.rows.length;
      superseded += plan.superseded;
    }
  }
  out(`${mode === '--apply' ? 'applied' : 'dry-run'} files=${plans.length} ${mode === '--apply' ? 'inserted' : 'would_insert'}=${inserted} ${mode === '--apply' ? 'superseded' : 'would_supersede'}=${superseded} unchanged=${unchanged}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let database;
  try {
    database = createDatabase(createPostgresPool(postgresPoolOptionsFromEnv(process.env)));
  } catch {
    process.stderr.write('DATABASE_URL is required and must be a postgres:// URL.\n');
    process.exit(1);
  }
  try {
    process.exitCode = await runImporter({ argv: process.argv.slice(2), database });
  } catch (error) {
    process.stderr.write(`Importer failed (${typeof error?.code === 'string' ? error.code : 'UNKNOWN'}).\n`);
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}
