import crypto from 'crypto';

/**
 * TopScholar launch-token handshake.
 *
 * The host app (the client's student portal) opens the chatbot with a signed
 * token that seals the student's identity and curriculum scope so none of it can
 * be tampered with in the browser. Two shapes are supported:
 *   1. Scope token (preferred — "Option B"): carries board / medium / grade /
 *      subject + studentId + name. The server resolves the scope to cp_id(s),
 *      so the client never has to handle internal content IDs.
 *   2. Legacy cp_id token: carries cp_id + studentId + name directly.
 *
 * Token format (compact, dependency-free HMAC):
 *   base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload, secret))
 */

export interface LaunchTokenPayload {
  cpId?: string | null;
  board?: string | null;
  medium?: string | null;
  grade?: string | null;
  subject?: string | null;
  chapter?: string | null;
  studentId?: string | null;
  name?: string | null;
  iat?: number; // issued-at (seconds)
  exp?: number; // optional expiry (seconds)
}

export interface DerivedHandoff {
  cpId: string | null;
  board: string | null;
  medium: string | null;
  grade: string | null;
  subject: string | null;
  chapter: string | null;
  studentId: string | null;
  studentName: string | null;
  source: 'signed' | 'uat_plain';
}

function b64urlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Buffer {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signLaunchToken(secret: string, payload: LaunchTokenPayload): string {
  const body = { iat: Math.floor(Date.now() / 1000), ...payload };
  const json = Buffer.from(JSON.stringify(body), 'utf8');
  const encoded = b64urlEncode(json);
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest();
  return `${encoded}.${b64urlEncode(sig)}`;
}

export function verifyLaunchToken(secret: string, token: string): LaunchTokenPayload | null {
  try {
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;

    const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
    const got = b64urlDecode(sig);
    if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) {
      return null;
    }

    const payload = JSON.parse(b64urlDecode(encoded).toString('utf8')) as LaunchTokenPayload;
    if (!payload || typeof payload !== 'object') return null;
    if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
    // Accept either a legacy cp_id token OR a scope token (board+medium+grade+
    // subject). The caller enforces which fields are mandatory for its mode.
    const hasCpId = typeof payload.cpId === 'string' && !!payload.cpId;
    const hasScope = !!(payload.board && payload.medium && payload.grade && payload.subject);
    if (!hasCpId && !hasScope) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Derive the curriculum handoff (cp_id + student identity) from request inputs.
 * Prefers a signed token; falls back to a plain cp_id param ONLY when the account
 * has UAT plain-cp_id mode enabled (used until the client's signing backend is ready).
 */
export function deriveHandoff(
  cfg: { tokenSecret: string | null; uatPlainCpId: boolean },
  input: { token?: string | null; cpId?: string | null },
): DerivedHandoff | null {
  if (input.token && cfg.tokenSecret) {
    const payload = verifyLaunchToken(cfg.tokenSecret, input.token);
    if (payload) {
      return {
        cpId: payload.cpId ?? null,
        board: payload.board ?? null,
        medium: payload.medium ?? null,
        grade: payload.grade ?? null,
        subject: payload.subject ?? null,
        chapter: payload.chapter ?? null,
        studentId: payload.studentId ?? null,
        studentName: payload.name ?? null,
        source: 'signed',
      };
    }
    // Invalid signature => do not silently fall back to plain cp_id.
    return null;
  }

  if (cfg.uatPlainCpId && input.cpId) {
    return {
      cpId: input.cpId,
      board: null,
      medium: null,
      grade: null,
      subject: null,
      chapter: null,
      studentId: null,
      studentName: null,
      source: 'uat_plain',
    };
  }

  return null;
}
