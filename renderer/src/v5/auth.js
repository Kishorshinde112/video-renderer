// Server-side authentication, HMAC approvals, delivery tokens, callback auth, and rate limiting.
import crypto from 'node:crypto';
import { V5Error } from './errors.js';

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function hmacB64(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

function signPayload(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = hmacB64(secret, encoded);
  return `${encoded}.${sig}`;
}

function verifySignedPayload(secret, token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = hmacB64(secret, encoded);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createAuthService(options = {}) {
  const defaultApiKey = options.apiKey ?? process.env.STUDIO_API_KEY ?? '';
  const signingSecret =
    options.signingSecret ??
    process.env.STUDIO_SIGNING_SECRET ??
    crypto.createHash('sha256').update(`v5-sign:${defaultApiKey}`).digest('hex');
  const approvalIssuerKey = options.approvalIssuerKey ?? process.env.STUDIO_APPROVAL_ISSUER_KEY ?? null;
  const callbackSecret =
    options.callbackSecret ??
    process.env.STUDIO_CALLBACK_SECRET ??
    crypto.createHash('sha256').update(`v5-cb:${defaultApiKey}`).digest('hex');

  // Server-side key registry: [{ key, owner_id, scopes }]
  let principals = [];
  if (Array.isArray(options.principals) && options.principals.length) {
    principals = options.principals.map((p) => ({
      key: String(p.key || ''),
      owner_id: String(p.owner_id),
      label: p.label ? String(p.label) : null,
      scopes: (Array.isArray(p.scopes) ? p.scopes : ['studio:read', 'studio:write', 'studio:preview']).filter((sc) => sc !== 'studio:approval_issue'),
    }));
  } else if (process.env.STUDIO_AUTH_KEYS_JSON) {
    const parsed = JSON.parse(process.env.STUDIO_AUTH_KEYS_JSON);
    if (Array.isArray(parsed)) principals = parsed.map((p) => ({
      ...p,
      label: p.label ? String(p.label) : null,
      scopes: (Array.isArray(p.scopes) ? p.scopes : []).filter((sc) => sc !== 'studio:approval_issue'),
    }));
  }
  if (!principals.length && defaultApiKey) {
    principals = [
      {
        key: defaultApiKey,
        owner_id: options.defaultOwnerId || 'owner_primary',
        scopes: ['studio:read', 'studio:write', 'studio:preview', 'studio:apply', 'studio:full_preview'],
      },
    ];
  }

  // Sliding-window per-owner rate limiter
  const rateLimitMax = Number(options.rateLimitMax ?? process.env.STUDIO_RATE_LIMIT_MAX ?? 240);
  const rateLimitWindowMs = Number(options.rateLimitWindowMs ?? 60_000);
  const buckets = new Map();

  function checkRateLimit(ownerId) {
    const now = Date.now();
    const cutoff = now - rateLimitWindowMs;
    const arr = (buckets.get(ownerId) || []).filter((ts) => ts > cutoff);
    if (arr.length >= rateLimitMax) {
      const retryAfter = Math.max(1, Math.ceil((arr[0] + rateLimitWindowMs - now) / 1000));
      throw new V5Error('RATE_LIMITED', `Rate limit exceeded (${rateLimitMax} req/${rateLimitWindowMs / 1000}s)`, {
        retryAfter,
      });
    }
    arr.push(now);
    buckets.set(ownerId, arr);
  }

  function extractKey(req) {
    const xKey = req.headers['x-api-key'];
    if (xKey) return String(xKey).trim();
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    return m ? m[1].trim() : '';
  }

  function authenticateRequest(req, { skipRateLimit = false } = {}) {
    const got = extractKey(req);
    if (!got) throw new V5Error('UNAUTHENTICATED', 'Missing authentication credential');
    if (approvalIssuerKey && timingSafeEqualStr(got, approvalIssuerKey)) {
      if (!skipRateLimit) checkRateLimit('approval_authority');
      return { owner_id: 'approval_authority', scopes: ['studio:approval_issue'], is_approval_issuer: true };
    }
    for (const p of principals) {
      if (timingSafeEqualStr(got, p.key)) {
        if (!skipRateLimit) checkRateLimit(p.owner_id);
        return { owner_id: p.owner_id, label: p.label || null, scopes: [...p.scopes], is_approval_issuer: false };
      }
    }
    throw new V5Error('UNAUTHENTICATED', 'Invalid authentication credential');
  }

  function hasScope(principal, scope) {
    return Array.isArray(principal?.scopes) && principal.scopes.includes(scope);
  }

  function isInspectOnly(principal) {
    if (!principal || !Array.isArray(principal.scopes)) return false;
    const sc = principal.scopes;
    const canRead = sc.includes('studio:inspect') || sc.includes('studio:read');
    const canMutateOrRun =
      sc.includes('studio:write') ||
      sc.includes('studio:preview') ||
      sc.includes('studio:apply') ||
      sc.includes('studio:full_preview') ||
      sc.includes('studio:approval_issue');
    return canRead && !canMutateOrRun;
  }

  function requireScope(principal, scope, message) {
    if (scope === 'studio:read') {
      if (hasScope(principal, 'studio:read') || hasScope(principal, 'studio:inspect')) return true;
    } else if (hasScope(principal, scope)) {
      return true;
    }
    throw new V5Error('FORBIDDEN', message || `Credential lacks required scope: ${scope}`);
  }

  function requireApprovalIssuer(req) {
    const principal = authenticateRequest(req);
    if (!principal.scopes.includes('studio:approval_issue')) {
      throw new V5Error('APPROVAL_REQUIRED', 'Dedicated approval authority credential (studio:approval_issue) is required; ordinary MCP credentials cannot mint approvals');
    }
    return principal;
  }

  function mintApprovalToken({ owner_id, project_id, base_revision, proposal_fingerprint, action = 'apply', target_revision = null, ttl_seconds = 900 }) {
    const exp = Math.floor(Date.now() / 1000) + ttl_seconds;
    return signPayload(signingSecret, {
      kind: 'approval',
      owner_id,
      project_id,
      base_revision,
      proposal_fingerprint,
      action,
      ...(target_revision ? { target_revision } : {}),
      exp,
      jti: crypto.randomUUID(),
    });
  }

  function verifyApprovalToken(token, { owner_id, project_id, base_revision, proposal_fingerprint }) {
    const claims = verifySignedPayload(signingSecret, token);
    if (!claims || claims.kind !== 'approval') {
      throw new V5Error('APPROVAL_REQUIRED', 'Valid server-signed approval token required');
    }
    const now = Math.floor(Date.now() / 1000);
    if (!claims.exp || claims.exp < now) {
      throw new V5Error('APPROVAL_REQUIRED', 'Approval token has expired');
    }
    if (
      claims.owner_id !== owner_id ||
      claims.project_id !== project_id ||
      claims.base_revision !== base_revision ||
      claims.proposal_fingerprint !== proposal_fingerprint
    ) {
      throw new V5Error('APPROVAL_REQUIRED', 'Approval token binding mismatch (owner/project/revision/fingerprint)');
    }
    return claims;
  }

  function mintFullPreviewToken({ owner_id, project_id, proposal_fingerprint, ttl_seconds = 900 }) {
    const exp = Math.floor(Date.now() / 1000) + ttl_seconds;
    return signPayload(signingSecret, {
      kind: 'full_preview',
      owner_id,
      project_id,
      proposal_fingerprint,
      exp,
      jti: crypto.randomUUID(),
    });
  }

  function hasFullPreviewAuth(principal, token, { owner_id, project_id, proposal_fingerprint }) {
    if (principal?.scopes?.includes('studio:full_preview')) return true;
    if (!token) return false;
    const claims = verifySignedPayload(signingSecret, token);
    if (!claims || claims.kind !== 'full_preview') return false;
    const now = Math.floor(Date.now() / 1000);
    return (
      claims.exp >= now &&
      claims.owner_id === owner_id &&
      claims.project_id === project_id &&
      claims.proposal_fingerprint === proposal_fingerprint
    );
  }

  function mintDeliveryToken({ owner_id, job_id, artifact_id, ttl_seconds = 3600 }) {
    const exp = Math.floor(Date.now() / 1000) + ttl_seconds;
    const token = signPayload(signingSecret, {
      kind: 'delivery',
      owner_id,
      job_id,
      artifact_id,
      exp,
      jti: crypto.randomUUID(),
    });
    return { token, expires_at: new Date(exp * 1000).toISOString() };
  }

  function verifyDeliveryToken(token) {
    const claims = verifySignedPayload(signingSecret, token);
    if (!claims || claims.kind !== 'delivery') {
      throw new V5Error('UNAUTHENTICATED', 'Invalid delivery token');
    }
    const now = Math.floor(Date.now() / 1000);
    if (!claims.exp || claims.exp < now) {
      throw new V5Error('UNAUTHENTICATED', 'Delivery link expired');
    }
    return claims;
  }

  function signCallback(rawBody, timestampSec = Math.floor(Date.now() / 1000)) {
    const ts = String(timestampSec);
    const sig = hmacB64(callbackSecret, `${ts}.${rawBody}`);
    return { timestamp: ts, signature: `v1=${sig}` };
  }

  function verifyCallbackSignature(rawBody, timestampHeader, sigHeader, maxSkewSec = 300) {
    if (!timestampHeader || !sigHeader) {
      throw new V5Error('UNAUTHENTICATED', 'Missing callback authentication headers');
    }
    const tsNum = Number(timestampHeader);
    if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > maxSkewSec) {
      throw new V5Error('UNAUTHENTICATED', 'Callback timestamp outside allowed window');
    }
    const expected = `v1=${hmacB64(callbackSecret, `${timestampHeader}.${rawBody}`)}`;
    if (!timingSafeEqualStr(String(sigHeader), expected)) {
      throw new V5Error('UNAUTHENTICATED', 'Invalid callback signature');
    }
    return true;
  }

  function mintClickApprovalToken({ request_id, owner_id, action, csrf_nonce = null, ttl_seconds = 900 }) {
    const exp = Math.floor(Date.now() / 1000) + Math.min(3600, Math.max(60, Number(ttl_seconds) || 900));
    const csrf = csrf_nonce || crypto.randomBytes(16).toString('hex');
    const token = signPayload(signingSecret, {
      kind: 'click_approval',
      request_id,
      owner_id,
      action,
      csrf,
      exp,
    });
    return { token, csrf, expires_at: new Date(exp * 1000).toISOString() };
  }

  function verifyClickApprovalToken(token) {
    const claims = verifySignedPayload(signingSecret, token);
    if (!claims || claims.kind !== 'click_approval') {
      throw new V5Error('APPROVAL_REQUIRED', 'Invalid approval link token');
    }
    const now = Math.floor(Date.now() / 1000);
    if (!claims.exp || claims.exp < now) {
      throw new V5Error('APPROVAL_REQUIRED', 'Approval link has expired');
    }
    return claims;
  }

  return {
    authenticateRequest,
    hasScope,
    isInspectOnly,
    requireScope,
    requireApprovalIssuer,
    hasApprovalIssuer: () => Boolean(approvalIssuerKey),
    mintApprovalToken,
    verifyApprovalToken,
    mintFullPreviewToken,
    hasFullPreviewAuth,
    mintDeliveryToken,
    verifyDeliveryToken,
    mintClickApprovalToken,
    verifyClickApprovalToken,
    signCallback,
    verifyCallbackSignature,
    checkRateLimit,
    principals,
  };
}
