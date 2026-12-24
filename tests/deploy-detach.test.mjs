// Proves with real systemd that a deploy or rollback keeps running when its ssh client goes away (detach_self in
// ops/aws/deploy-lib.sh). The stubbed rows in ops-aws-fast-deploy.test.mjs cannot show that. It starts transient units
// as root, so it is opt-in: run on a disposable Linux host with passwordless sudo,
//   SYSTEMD_TESTS=1 node --test tests/deploy-detach.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';

const LIBRARY = path.resolve(import.meta.dirname, '..', 'ops', 'aws', 'deploy-lib.sh');
const enabled = process.env.SYSTEMD_TESTS === '1' && spawnSync('bash', ['-c', 'command -v systemd-run']).status === 0;
const skip = enabled ? false : false; // TEMPORARY: one CI run against real systemd; reverted before merge

// APP_DIR is set inside the script because the unit does not inherit the caller's environment.
function makeScript(body) {
  const app = mkdtempSync(path.join(tmpdir(), 'deploy-detach-'));
  const script = path.join(app, 'slow.sh');
  writeFileSync(script, `#!/bin/bash\nset -euo pipefail\nAPP_DIR='${app}'\n. '${LIBRARY}'\ndetach_self "$APP_DIR/slow.sh"\n${body}\n`);
  return { app, script };
}

const asRoot = (...args) => spawnSync('sudo', ['-n', ...args], { encoding: 'utf8' });

test('the unit finishes and logs everything after its client is killed', { skip, timeout: 60000 }, async () => {
  const { app, script } = makeScript('for n in 1 2 3 4 5; do echo "line $n"; sleep 1; done\ntouch "$APP_DIR/finished"');
  try {
    // Its own process group, so the whole client side can be killed at once.
    const client = spawn('sudo', ['-n', '/bin/bash', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let seen = '';
    while (!seen.includes('line 1')) seen += (await once(client.stdout, 'data'))[0];
    asRoot('kill', '-KILL', '--', `-${client.pid}`);
    client.stdout.destroy();
    client.stderr.destroy();
    for (let waited = 0; waited < 200 && !existsSync(path.join(app, 'finished')); waited += 1) await pause(100);
    assert.ok(existsSync(path.join(app, 'finished')));
    const log = asRoot('sh', '-c', 'cat "$1"/deploy-logs/*.log', '_', app).stdout;
    assert.equal(log, 'line 1\nline 2\nline 3\nline 4\nline 5\n');
  } finally {
    asRoot('rm', '-rf', app);
  }
});

test('the exit status of the unit comes back to the caller', { skip, timeout: 60000 }, () => {
  const { app, script } = makeScript('exit 7');
  try {
    assert.equal(asRoot('/bin/bash', script).status, 7);
  } finally {
    asRoot('rm', '-rf', app);
  }
});
