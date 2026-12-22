// Import of offline agent reads of product terms (TPR S1, W3c).
// Why it exists: the reply files of two reader agents must reach the store only through the shipped checks. Each reply is mapped to the exact
// prompt it answers, validated like gateway output, anchored by checkRow, agreed by agree and written with one recordReads call per document.
// Nothing here calls a provider or reads a household table; its only table is product_term_reads, through ProductTermRepository.
// FOR LEGAL REVIEW (Decision W3c-D-public).
//
// Usage:
//   node scripts/ops/product-terms-agent-import.mjs --dir <export out dir>                  # dry run (default): no database, nothing stored
//   DATABASE_URL=postgres://... node scripts/ops/product-terms-agent-import.mjs --dir <export out dir> --write
// Prints one JSON line: per document the outcome (would_store, stored, repeated, quarantined, failed), row and agreement counts and drop reasons.
// It never prints page text, quotes, reply bodies or the UIN. Rollback of a stored batch: ProductTermRepository.retireBatch('<batch>').
// A stop of either reader (missing or invalid reply) fails the whole document and stores nothing for it. A replay of the same files is a no-op.
// Exit 0 = every document would_store, stored, repeated or quarantined; 1 = at least one failed; 2 = the run could not start.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHUNK_ID, MODEL_READERS, SHA256, importDocument, loadReplies, validVersionId } from './product-terms-agent-read.mjs';

function parseArgs(argv) {
  const out = { write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--write') out.write = true;
    else if (flag === '--dir') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.startsWith('--')) return null;
      out.dir = value;
      index += 1;
    } else return null;
  }
  return typeof out.dir === 'string' ? out : null;
}

const readOrNull = async path => { try { return await readFile(path, 'utf8'); } catch { return null; } };
const sortedNames = async directory => (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();

// Reads the input and reply file of every chunk the export listed, each from its own reader's directory only (reader independence).
async function loadDocumentReplies(root, document) {
  const files = [];
  for (const chunk of Array.isArray(document?.chunks) ? document.chunks : []) {
    if (!MODEL_READERS.includes(chunk?.reader) || typeof chunk.chunk_id !== 'string' || !CHUNK_ID.test(chunk.chunk_id)) continue;
    // WHY: the path is rebuilt from the closed reader and chunk id shapes, never taken from the file field.
    const inputText = await readOrNull(join(root, chunk.reader, `${chunk.chunk_id}.input.json`));
    let input = null;
    try { input = inputText === null ? null : JSON.parse(inputText); } catch { input = null; }
    files.push({ reader: chunk.reader, input, reply: await readOrNull(join(root, chunk.reader, `${chunk.chunk_id}.reply.json`)) });
  }
  return loadReplies(files);
}

/** Runs the import. `database` is injectable for tests; with --write and none given it is built from DATABASE_URL. Returns the exit code. */
export async function main({ argv, env = process.env, database = null, stdout = line => process.stdout.write(`${line}\n`), stderr = line => process.stderr.write(`${line}\n`) } = {}) {
  const args = parseArgs(argv ?? []);
  if (!args) { stderr('import_failed reason=usage'); return 2; }
  let versionDirs;
  try { versionDirs = await sortedNames(args.dir); } catch { stderr('import_failed reason=dir_unreadable'); return 2; }

  let repository = null;
  let closePool = null;
  if (args.write) {
    // WHY dynamic: a dry run must never load the database layer; only --write needs it.
    const { ProductTermRepository } = await import('../../src/backend/repositories/product-term-repository.js');
    let handle = database;
    if (handle === null) {
      if (!env.DATABASE_URL) { stderr('import_failed reason=database_not_configured'); return 2; }
      try {
        const { createPostgresPool, postgresPoolOptionsFromEnv } = await import('../../src/backend/database/postgres/index.js');
        const { createDatabase } = await import('../../src/backend/database/postgres/db.js');
        const pool = createPostgresPool(postgresPoolOptionsFromEnv(env));
        closePool = () => pool.end();
        handle = createDatabase(pool);
      } catch { stderr('import_failed reason=database_unavailable'); return 2; }
    }
    repository = new ProductTermRepository(handle);
  }

  const summary = { mode: args.write ? 'write' : 'dry_run', documents: [], failed: [] };
  let exitCode = 0;
  try {
    for (const versionDir of versionDirs) {
      let shaDirs = [];
      try { shaDirs = await sortedNames(join(args.dir, versionDir)); } catch { shaDirs = []; }
      for (const shaDir of shaDirs) {
        const root = join(args.dir, versionDir, shaDir);
        const idsOk = validVersionId(versionDir) && SHA256.test(shaDir);
        const ids = { fss_version_id: idsOk ? versionDir : null, document_sha256: idsOk ? shaDir : null };
        const text = idsOk ? await readOrNull(join(root, 'document.json')) : null;
        let document = null;
        try { document = text === null ? null : JSON.parse(text); } catch { document = null; }
        // The folder names and the header must agree, so a copied or edited folder cannot store rows under another id.
        const consistent = document !== null && document.fss_version_id === versionDir && document.document_sha256 === shaDir;
        let entry;
        if (!consistent) entry = { ...ids, outcome: 'failed', reason: 'export_invalid' };
        else entry = await importDocument({ document, replies: await loadDocumentReplies(root, document), repository });
        summary.documents.push(entry);
        if (entry.outcome === 'failed') {
          summary.failed.push({ fss_version_id: entry.fss_version_id, document_sha256: entry.document_sha256, reason: entry.reason });
          exitCode = 1;
        }
      }
    }
  } catch {
    // Any unexpected error (for example a database fault) is a run that could not finish: no detail is printed, since it may hold row values.
    stderr('import_failed reason=unexpected_error');
    return 2;
  } finally {
    if (closePool) await closePool();
  }
  stdout(JSON.stringify(summary));
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main({ argv: process.argv.slice(2) });
}
