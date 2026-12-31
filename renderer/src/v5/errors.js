// Structured V5 error contract and secret/path sanitization.

export const ERROR_STATUS = {
  INVALID_INPUT: 400,
  UNAUTHENTICATED: 401,
  APPROVAL_REQUIRED: 403,
  FORBIDDEN: 403,
  PROJECT_NOT_FOUND: 404,
  JOB_NOT_FOUND: 404,
  STALE_REVISION: 409,
  PROJECT_BUSY: 409,
  REQUEST_CONFLICT: 409,
  PROPOSAL_EXPIRED: 410,
  INVALID_SPEC: 422,
  CONTEXT_REQUIRED: 422,
  CONTEXT_UNSUPPORTED: 422,
  FULL_PREVIEW_REQUIRED: 422,
  BUDGET_EXCEEDED: 422,
  ASSET_NOT_FOUND: 422,
  RATE_LIMITED: 429,
  RENDER_FAILED: 500,
  TIMED_OUT: 504,
  OUTPUT_QC_FAILED: 422,
  RENDERER_UNAVAILABLE: 503,
};

const REDACT_RULES = [
  [/(\bBearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1<REDACTED>'],
  [/\bya29\.[A-Za-z0-9._\-]+/g, '<REDACTED>'],
  [/\b1\/\/[A-Za-z0-9._\-]+/g, '<REDACTED>'],
  [/\b(?:sk|pk|ibk|ibssh)_[A-Za-z0-9._\-]+/gi, '<REDACTED>'],
  [/(colab-runtime-proxy-token=|access_token=|token=)[^&\s"']+/gi, '$1<REDACTED>'],
  [/https?:\/\/[^\s"'<>]+/gi, '<URL_REDACTED>'],
  [/\/(?:data|etc|home|root|var|tmp|proc|usr)\/[^\s"':,)]*/g, '<PATH_REDACTED>'],
];

export function sanitizeMessage(input) {
  let out = String(input ?? 'Unexpected error');
  for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep);
  return out.split('\n')[0].slice(0, 2000);
}

export function sanitizeMultiline(input, maxChars = 8000) {
  let out = String(input ?? '');
  for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep);
  return out.length > maxChars ? out.slice(-maxChars) : out;
}

export class V5Error extends Error {
  constructor(code, message, { status, field = null, details = {}, retryAfter = null } = {}) {
    super(sanitizeMessage(message));
    this.name = 'V5Error';
    this.code = ERROR_STATUS[code] ? code : 'INVALID_INPUT';
    this.status = status || ERROR_STATUS[this.code] || 500;
    this.field = field;
    this.details = details && typeof details === 'object' ? details : {};
    this.retryAfter = retryAfter;
  }
}

export function toErrorPayload(err, requestId = null) {
  const ve = err instanceof V5Error
    ? err
    : new V5Error('INVALID_INPUT', sanitizeMessage(err?.message || 'Internal error'), { status: 500 });
  return {
    status: ve.status,
    retryAfter: ve.retryAfter,
    body: {
      error: {
        code: ve.code,
        message: ve.message,
        field: ve.field,
        details: ve.details,
        request_id: requestId || null,
      },
    },
  };
}

export function sendV5Error(res, err, requestId = null) {
  const { status, retryAfter, body } = toErrorPayload(err, requestId);
  const headers = { 'content-type': 'application/json' };
  if (retryAfter != null) headers['retry-after'] = String(retryAfter);
  if (!res.headersSent) {
    res.writeHead(status, headers);
    res.end(JSON.stringify(body, null, 2));
  }
}
