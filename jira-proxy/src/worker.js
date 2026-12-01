/**
 * Minimal CORS forwarder for the TestPulse app's JIRA integration.
 *
 * The app (Settings → JIRA Integration → Proxy URL) calls this worker with the
 * ORIGINAL JIRA path appended, e.g.
 *
 *   https://jira-proxy.<account>.workers.dev/rest/api/2/search
 *       -> https://jira.rakuten-it.com/jira/rest/api/2/search
 *
 * The caller's Authorization header (the JIRA PAT for Data Center) is relayed
 * as-is; nothing is stored here. Every response carries the CORS headers JIRA
 * itself never sends.
 *
 * Hardening:
 *   - Only /rest/* paths are forwarded (the JIRA REST API the app uses);
 *     anything else is a 404.
 *   - CORS is granted to APP_ORIGIN only, so other websites cannot relay
 *     through a visitor's browser.
 */
const DEFAULT_APP_ORIGIN = 'https://ganttchart.damithfdo.workers.dev';

/**
 * Simple per-isolate rate limit: at most RATE_LIMIT_MAX requests per client IP
 * per RATE_LIMIT_WINDOW ms. Best-effort (resets when the isolate recycles) —
 * enough to blunt abuse on a free-plan relay, not a hard guarantee.
 */
const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 60_000;
const hits = new Map();

/**
 * A path that tries to leave the allowed API: encoded dots or slashes, backslashes, control characters or a NUL. The URL parser already
 * folds literal ../ segments; the encoded forms must not reach the upstream, where a server may decode them differently.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point: they must never reach the upstream
const SUSPICIOUS_PATH = /%2e|%2f|%5c|%00|\\|[\u0000-\u001f\u007f]/i;

/** Read-only relay: GET/HEAD, plus POST only for the JQL search the app uses. Nothing is ever written to JIRA through this worker. */
function methodAllowed(method, pathname) {
  if (method === 'GET' || method === 'HEAD') return true;
  return method === 'POST' && /^\/rest\/api\/(2|3)\/search(\/jql)?$/.test(pathname);
}

function rateLimited(ip) {
  const now = Date.now();
  const entry = hits.get(ip);
  if (entry === undefined || now - entry.start >= RATE_LIMIT_WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

export default {
  async fetch(request, env) {
    const APP_ORIGIN = String(env.APP_ORIGIN ?? DEFAULT_APP_ORIGIN);
    const CORS = {
      'Access-Control-Allow-Origin': APP_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
      // The app reads Retry-After to back off correctly on upstream 429s:
      // without an explicit exposure the browser hides the header cross-origin
      // and every rate limit collapses into a 1-second retry loop.
      'Access-Control-Expose-Headers': 'Retry-After',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') {
      // Preflight is only answered for the app's origin.
      if (request.headers.get('Origin') !== APP_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: CORS });
    }

    if (rateLimited(request.headers.get('CF-Connecting-IP') ?? 'unknown')) {
      return new Response('Too many requests', { status: 429, headers: CORS });
    }

    const url = new URL(request.url);
    if (!url.pathname.startsWith('/rest/') || SUSPICIOUS_PATH.test(url.pathname)) return new Response('Not found', { status: 404 });
    if (!methodAllowed(request.method, url.pathname)) return new Response('Method not allowed', { status: 405, headers: { ...CORS, Allow: 'GET, HEAD' } });

    const origin = String(env.JIRA_ORIGIN ?? '').replace(/\/+$/, '');
    if (origin === '') return new Response('JIRA_ORIGIN not configured', { status: 500, headers: CORS });

    const upstream = origin + url.pathname + url.search;

    // Only the headers JIRA needs; browser cookies and friends are not relayed.
    const headers = { Accept: 'application/json' };
    const auth = request.headers.get('Authorization');
    if (auth !== null) headers.Authorization = auth;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      headers['Content-Type'] = request.headers.get('Content-Type') ?? 'application/json';
    }

    const res = await fetch(upstream, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      // Never follow an upstream redirect: the allowlisted origin must be the
      // one actually contacted, and a hanging upstream must not hold the relay
      // (the timeout aborts the whole request).
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    }).catch(() => new Response('Upstream request failed', { status: 502 }));

    const out = new Response(res.body, res);
    // CORS headers only for the app's origin; a bare curl sees the plain response.
    if (request.headers.get('Origin') === APP_ORIGIN) {
      for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    }
    return out;
  },
};
