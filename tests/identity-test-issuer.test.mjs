import test from 'node:test';
import assert from 'node:assert/strict';
import { readIdentityConfig, TEST_ISSUER_PREFIX } from '../src/server/config.js';

// The journey harness signs in through the reserved issuer urn:knowvia:e2e:*. Startup must refuse that issuer
// anywhere but an explicitly flagged local or staging deploy (NODE_ENV cannot gate: the Dockerfile sets production everywhere).
const testIssuer = `${TEST_ISSUER_PREFIX}v1`;
const refusal = /test issuer outside a local or staging deploy/;
const withIssuer = extra => ({ IDENTITY_ISSUERS: testIssuer, ...extra });

test('the reserved test issuer prefix is exact', () => {
  assert.equal(TEST_ISSUER_PREFIX, 'urn:knowvia:e2e:');
});

test('a test issuer is refused unless the flag is exactly "true" and the deploy env is exactly local or staging', () => {
  const refused = [
    {},
    { KNOWVIA_DEPLOY_ENV: 'staging' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'TRUE', KNOWVIA_DEPLOY_ENV: 'staging' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: '1', KNOWVIA_DEPLOY_ENV: 'staging' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: 'production' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: 'prod' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: 'Local' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: 'staging-x' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true ', KNOWVIA_DEPLOY_ENV: 'staging' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: 'staging\n' },
    { IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: ' staging' },
  ];
  for (const env of refused) assert.throws(() => readIdentityConfig(withIssuer(env)), refusal, JSON.stringify(env));
});

test('a test issuer is accepted on a flagged local or staging deploy', () => {
  for (const deployEnv of ['local', 'staging']) {
    const config = readIdentityConfig(withIssuer({ IDENTITY_TEST_ISSUERS_ALLOWED: 'true', KNOWVIA_DEPLOY_ENV: deployEnv }));
    assert.deepEqual([...config.issuers], [testIssuer]);
  }
});

test('a test issuer mixed into a real list is still refused in production', () => {
  assert.throws(() => readIdentityConfig({ IDENTITY_ISSUERS: `https://accounts.google.com,${testIssuer}`, KNOWVIA_DEPLOY_ENV: 'production' }), refusal);
});

test('near-miss spellings of the reserved prefix are refused too; unrelated issuers are not', () => {
  for (const issuer of ['URN:KNOWVIA:E2E:v1', 'urn:knowvia:e2e', 'Urn:Knowvia:E2e-v1']) {
    assert.throws(() => readIdentityConfig({ IDENTITY_ISSUERS: issuer, KNOWVIA_DEPLOY_ENV: 'production' }), refusal, issuer);
  }
  assert.doesNotThrow(() => readIdentityConfig({ IDENTITY_ISSUERS: 'https://accounts.google.com', KNOWVIA_DEPLOY_ENV: 'production' }));
});
