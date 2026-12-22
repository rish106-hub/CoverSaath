// Export of public insurer wording for the offline agent read of product terms (TPR S1, W3c).
// Why it exists: two offline reader agents replace the paid model readers, so each needs the exact gated chunks the provider would have received.
// This script fetches each fresh public pack by version id alone (no household, no handoff, no consent lookup) and writes public-only files.
// It opens no database and imports no repository. Decision W3c-D-public (owner, 2026-12-22): insurer wording is a public reference document.
// FOR LEGAL REVIEW.
//
// Usage:
//   REFERENCE_DATA_ENABLED=true REFERENCE_DATA_BASE_URL=... REFERENCE_DATA_API_KEY=... \
//     node scripts/ops/product-terms-agent-export.mjs --versions <file> --out <empty dir>
// <file> holds one fss_version_id per line (blank lines and # lines ignored, duplicates collapsed, at most 100). <out> must be absent or empty.
// Output tree: <out>/<versionId>/<documentSha>/document.json and <reader>/<chunk_id>.input.json for model_a and model_b. Hand agent A only the
// model_a directories and agent B only the model_b directories; each writes <chunk_id>.reply.json next to its input.
// Prints one JSON line of counts. It never prints page text, quotes or the UIN.
// Exit 0 = at least one version exported, 1 = nothing exported, 2 = the run could not start.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInsuranceDataClient } from '../../src/integrations/index.js';
import { MAX_VERSIONS, exportDocument, fetchPackByVersion, readVersionList } from './product-terms-agent-read.mjs';

const INPUT_FORMAT = 'w3c-input/v1';

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--versions' || flag === '--out') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value.startsWith('--')) return null;
      out[flag.slice(2)] = value;
      index += 1;
    } else return null;
  }
  return typeof out.versions === 'string' && typeof out.out === 'string' ? out : null;
}

// wx: an export never overwrites a file.
const writeNew = async (path, value) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
};

async function outputDirIsUsable(directory) {
  try { return (await readdir(directory)).length === 0; } catch (error) { return error?.code === 'ENOENT'; }
}

/** Runs the export. `client` is injectable for tests; otherwise it is built from `env`. Returns the exit code. */
export async function main({ argv, env = process.env, client = null, stdout = line => process.stdout.write(`${line}\n`), stderr = line => process.stderr.write(`${line}\n`) } = {}) {
  const args = parseArgs(argv ?? []);
  if (!args) { stderr('export_failed reason=usage'); return 2; }
  let listed;
  try { listed = readVersionList(await readFile(args.versions, 'utf8')); } catch { stderr('export_failed reason=versions_unreadable'); return 2; }
  if (listed.versions.length + listed.invalid > MAX_VERSIONS) { stderr('export_failed reason=too_many_versions'); return 2; }
  if (!(await outputDirIsUsable(args.out))) { stderr('export_failed reason=out_not_empty'); return 2; }
  let reader = client;
  if (reader === null) {
    try { reader = createInsuranceDataClient({ env }); } catch { stderr('export_failed reason=client_not_configured'); return 2; }
  }

  const summary = {
    versions: { listed: listed.versions.length + listed.invalid, exported: 0, no_uin: 0, version_mismatch: 0, version_invalid: listed.invalid, fetch_failed: {} },
    documents: [],
  };
  for (const versionId of listed.versions) {
    let fetched;
    try {
      fetched = await fetchPackByVersion({ client: reader, versionId });
    } catch {
      stderr(`export_failed event=fetch version=${versionId} reason=unexpected_error`);
      return 2;
    }
    if (fetched.skip === 'no_uin') { summary.versions.no_uin += 1; continue; }
    if (fetched.skip === 'version_mismatch') { summary.versions.version_mismatch += 1; continue; }
    if (fetched.skip) { summary.versions.fetch_failed[fetched.skip] = (summary.versions.fetch_failed[fetched.skip] ?? 0) + 1; continue; }
    const documents = fetched.pack.documents ?? [];
    if (documents.length === 0) continue;
    for (const source of documents) {
      const built = exportDocument({ pack: fetched.pack, versionId, documentSha: source.sha256 });
      const root = join(args.out, versionId, source.sha256);
      await writeNew(join(root, 'document.json'), built.document);
      for (const input of built.inputs) {
        await writeNew(join(root, input.reader, `${input.chunk_id}.input.json`), {
          format: INPUT_FORMAT, reader: input.reader, chunk_id: input.chunk_id, task: input.task, input_sha256: input.input_sha256, system: input.system, user: input.user,
        });
      }
      summary.documents.push({
        fss_version_id: versionId, document_sha256: source.sha256, quarantined: built.document.quarantined, chunks: built.counts.chunks,
        gate_refused: built.counts.gate_refused, chunk_refused: built.counts.chunk_refused, fragments_dropped: built.counts.fragments_dropped,
      });
    }
    summary.versions.exported += 1;
  }
  stdout(JSON.stringify(summary));
  return summary.versions.exported > 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main({ argv: process.argv.slice(2) });
}
