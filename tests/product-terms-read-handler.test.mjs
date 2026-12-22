import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductTermsReadHandler } from '../src/backend/jobs/product-terms-read-handler.js';
import { PRODUCT_TERMS_READ_JOB_KIND } from '../src/backend/services/product-terms-read-service.js';

// product_terms_read handler: the payload is exactly three identifiers; anything else is a permanent failure and never reaches the service. No database.

const SHA = 'a'.repeat(64);
const goodJob = (over = {}) => ({ id: 'job-1', kind: PRODUCT_TERMS_READ_JOB_KIND, householdId: 'household-a', payload: { holdingId: 'holding-1', versionId: 'ver_1', documentSha: SHA }, ...over });
const recorder = () => {
  const runs = [];
  return { runs, service: { run: async args => { runs.push(args); return { outcome: 'stored' }; } } };
};
const refused = async (job, label) => {
  const { runs, service } = recorder();
  await assert.rejects(createProductTermsReadHandler({ service })({ job }), error => {
    assert.equal(error.code, 'JOB_PAYLOAD_INVALID', label);
    assert.equal(error.retryable, false, label);
    return true;
  }, label);
  assert.equal(runs.length, 0, `${label}: the service was never called`);
};

test('a wrong kind is a permanent JOB_PAYLOAD_INVALID', async () => {
  await refused(goodJob({ kind: 'holding.policy_digest' }), 'wrong kind');
  await refused(undefined, 'no job');
});

test('a missing, extra or renamed payload key is a permanent JOB_PAYLOAD_INVALID', async () => {
  await refused(goodJob({ payload: { holdingId: 'holding-1', versionId: 'ver_1' } }), 'missing documentSha');
  await refused(goodJob({ payload: { holdingId: 'holding-1', versionId: 'ver_1', documentSha: SHA, extra: 'x' } }), 'extra key');
  await refused(goodJob({ payload: { holdingId: 'holding-1', versionId: 'ver_1', documentSha256: SHA } }), 'renamed key');
  await refused(goodJob({ payload: null }), 'null payload');
  await refused(goodJob({ payload: [SHA] }), 'array payload');
});

test('a non-string householdId or payload value is a permanent JOB_PAYLOAD_INVALID', async () => {
  await refused(goodJob({ householdId: 42 }), 'numeric householdId');
  await refused(goodJob({ householdId: undefined }), 'missing householdId');
  await refused(goodJob({ payload: { holdingId: 7, versionId: 'ver_1', documentSha: SHA } }), 'numeric holdingId');
});

test('a good job calls service.run once with the job and the signal', async () => {
  const { runs, service } = recorder();
  const signal = new AbortController().signal;
  const job = goodJob();
  await createProductTermsReadHandler({ service })({ job, signal });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].job, job);
  assert.equal(runs[0].signal, signal);
});

test('an aborted signal returns without running the service', async () => {
  const { runs, service } = recorder();
  const controller = new AbortController();
  controller.abort();
  await createProductTermsReadHandler({ service })({ job: goodJob(), signal: controller.signal });
  assert.equal(runs.length, 0);
});

test('a service without run is refused at construction', () => {
  assert.throws(() => createProductTermsReadHandler({ service: {} }), TypeError);
});
