// Keeps docs/privacy/processor-register.md in step with src/integrations: a new integration directory
// fails this test until its processor row is written, so the register cannot silently go stale again (audit B19).
// No database needed.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';

const REGISTER_PATH = new URL('../docs/privacy/processor-register.md', import.meta.url);
const INTEGRATIONS_DIR = new URL('../src/integrations/', import.meta.url);
// Shared helpers and the routing table call no outside party of their own; the providers they route to have rows.
const EXEMPT = ['shared', 'model-routing'];
const REQUIRED_PARTIES = ['Cloudflare', 'Vercel', 'Vercel Blob', 'Gnani', 'Google browser speech', 'PostHog', 'Sarvam', 'AWS', 'Google sign-in', 'Sentry', 'GitHub'];

function readRegisterRows() {
  const lines = readFileSync(REGISTER_PATH, 'utf8').split('\n');
  const headerIndex = lines.findIndex(line => /^\|\s*Party\s*\|\s*Integration dir\s*\|/.test(line));
  assert.ok(headerIndex >= 0, 'register table header with Party and Integration dir columns not found');
  const rows = [];
  for (const line of lines.slice(headerIndex + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    rows.push({ party: cells[0], integrationDir: cells[1] });
  }
  return rows;
}

const listedIntegrationNames = rows => rows.flatMap(row => [...row.integrationDir.matchAll(/`src\/integrations\/([a-z0-9-]+)`/g)].map(match => match[1]));

test('every src/integrations directory has a register row unless exempt', () => {
  const listed = new Set(listedIntegrationNames(readRegisterRows()));
  const directories = readdirSync(INTEGRATIONS_DIR).filter(name => statSync(new URL(`${name}/`, INTEGRATIONS_DIR), { throwIfNoEntry: false })?.isDirectory());
  const missing = directories.filter(name => !EXEMPT.includes(name) && !listed.has(name));
  assert.deepEqual(missing, [], `add a processor-register row for: ${missing.join(', ')}`);
});

test('every integration named in the register exists as a directory', () => {
  const directories = new Set(readdirSync(INTEGRATIONS_DIR));
  const unknown = listedIntegrationNames(readRegisterRows()).filter(name => !directories.has(name));
  assert.deepEqual(unknown, [], `register names integrations that do not exist: ${unknown.join(', ')}`);
});

test('the register has a row for each required party', () => {
  const parties = readRegisterRows().map(row => row.party);
  for (const required of REQUIRED_PARTIES) {
    assert.ok(parties.some(party => party === required || party.startsWith(`${required} (`)), `register row missing for ${required}`);
  }
});
