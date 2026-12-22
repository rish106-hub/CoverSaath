import { PRODUCT_TERMS_READ_JOB_KIND } from '../services/product-terms-read-service.js';

// product_terms_read: identifiers only (household, holding id, FSS version id, document sha). It exists so the worker never hands a malformed job to the
// service: a job that does not carry exactly these three payload keys is a bug in the enqueuer, and retrying it cannot fix it.
const PAYLOAD_KEYS = Object.freeze(['documentSha', 'holdingId', 'versionId']);
const malformed = () => Object.assign(new Error('The job is not a valid product terms read job.'), { code: 'JOB_PAYLOAD_INVALID', retryable: false });

export function createProductTermsReadHandler({ service }) {
  if (!service || typeof service.run !== 'function') throw new TypeError('A product terms read service is required.');
  return async function handleProductTermsRead({ job, signal } = {}) {
    const payload = job?.payload;
    const keys = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? Object.keys(payload).sort() : null;
    if (job?.kind !== PRODUCT_TERMS_READ_JOB_KIND || typeof job.householdId !== 'string' || keys === null
      || keys.length !== PAYLOAD_KEYS.length || keys.some((key, index) => key !== PAYLOAD_KEYS[index]) || keys.some(key => typeof payload[key] !== 'string')) throw malformed();
    if (signal?.aborted) return;
    await service.run({ job, signal });
  };
}
