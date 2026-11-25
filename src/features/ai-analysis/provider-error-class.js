// B4/W8a: a provider failure reduced to a closed class. Built only from an integer status and allow-listed `code`/`name` values; the error message,
// the provider body and any other text are never read, so the result carries no PII. Stored as `provider_calls.status = provider_<class>`.
export const PROVIDER_ERROR_CLASSES = Object.freeze(['http_408', 'http_429', 'http_4xx', 'http_5xx', 'timeout', 'network', 'schema', 'aborted', 'unknown']);

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_SOCKET']);
const SCHEMA_CODES = new Set(['usage_unknown', 'invalid_schema', 'missing_citation', 'unsupported_claim', 'quote_not_found', 'field_not_requested']);
const SCHEMA_NAMES = new Set(['NoObjectGeneratedError', 'JSONParseError', 'TypeValidationError', 'InvalidResponseDataError', 'AI_NoObjectGeneratedError', 'AI_JSONParseError', 'AI_TypeValidationError', 'AI_InvalidResponseDataError']);
const TIMEOUT_NAMES = new Set(['TimeoutError']);
const ABORT_NAMES = new Set(['AbortError']);

export function providerErrorClass(error) {
  const status = [error?.statusCode, error?.status, error?.lastError?.statusCode, error?.cause?.statusCode].map(Number).find(Number.isInteger);
  if (status !== undefined) {
    if (status === 408) return 'http_408';
    if (status === 429) return 'http_429';
    if (status >= 500) return 'http_5xx';
    if (status >= 400) return 'http_4xx';
  }
  const codes = [error?.code, error?.cause?.code].filter(code => typeof code === 'string');
  const names = [error?.name, error?.cause?.name].filter(name => typeof name === 'string');
  if (codes.includes('aborted') || names.some(n => ABORT_NAMES.has(n))) return 'aborted';
  if (names.some(n => TIMEOUT_NAMES.has(n)) || codes.some(c => TIMEOUT_CODES.has(c))) return 'timeout';
  if (codes.some(c => NETWORK_CODES.has(c))) return 'network';
  if (codes.some(c => SCHEMA_CODES.has(c)) || names.some(n => SCHEMA_NAMES.has(n))) return 'schema';
  return 'unknown';
}
