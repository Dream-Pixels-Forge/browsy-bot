// Request interception — block or mock network requests over CDP.
//
// Two mechanisms:
//   1. Blocking: Network.setBlockedURLs — simple URL-pattern matching
//   2. Mocking: Fetch domain — intercept Fetch.requestPaused events and
//      fulfill them with canned responses via Fetch.fulfillRequest
//
// Rules:
//   { urlPattern: string, action: 'block' | 'mock',
//     response?: { status?: number; body?: string; headers?: Record<string,string> } }
//
// All matching is prefix/substring on the URL pattern (supports * wildcards
// by treating them as substring match for simplicity).

import { CDPConnection } from './connection.js';
import type { Session } from './session.js';

type Conn = CDPConnection;

interface InterceptResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

export interface InterceptRule {
  urlPattern: string;
  action: 'block' | 'mock';
  response?: InterceptResponse;
}

interface PausedRequest {
  requestId: string;
  url: string;
  method: string;
}

/** Paused requests waiting to be fulfilled (mock mode). */
const pausedByConn = new WeakMap<Conn, PausedRequest[]>();

function pausedOf(conn: Conn): PausedRequest[] {
  let list = pausedByConn.get(conn);
  if (!list) {
    list = [];
    pausedByConn.set(conn, list);
  }
  return list;
}

function patternMatches(url: string, pattern: string): boolean {
  // Simple glob support: '*' matches anything, otherwise substring match.
  const regex = new RegExp(
    '^' + pattern.split('*').map(s => escapeRegExp(s)).join('.*') + '$'
  );
  return regex.test(url);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface InterceptorState {
  conn: Conn;
  handler: (msg: any) => void;
  paused: PausedRequest[];
}

/** Sessions with an active interceptor, so get/clear don't need to re-resolve the page. */
const activeBySession = new WeakMap<Session, Conn>();

/** Active interceptors per connection — one per conn; re-configuring replaces it. */
const interceptors = new WeakMap<Conn, InterceptorState>();

/**
 * Configure request interception rules on the session.
 *
 * Calling this again on the same session replaces the previous rules and
 * removes the old `Fetch.requestPaused` listener, so listeners never stack
 * up across repeated calls. Pass an empty array to disable interception.
 */
export async function setRequestInterception(
  session: Session,
  rules: InterceptRule[]
): Promise<void> {
  const conn = await session.page();

  // Replace any previously registered interceptor for this connection.
  const prev = interceptors.get(conn);
  if (prev) {
    if (typeof (conn as any).off === 'function') {
      (conn as any).off('Fetch.requestPaused', prev.handler);
    }
    interceptors.delete(conn);
  }

  await conn.send('Network.enable');

  const blockPatterns = rules.filter((r) => r.action === 'block').map((r) => r.urlPattern);
  if (blockPatterns.length > 0) {
    await conn.send('Network.setBlockedURLs', { urls: blockPatterns });
  }

  if (rules.length === 0) {
    await conn.send('Network.setBlockedURLs', { urls: [] });
    await conn.send('Fetch.disable');
    return;
  }

  await conn.send('Fetch.enable');

  const paused: PausedRequest[] = [];
  pausedByConn.set(conn, paused);

  const handler = (msg: any) => {
    const p = msg.params ?? {};
    const requestId = String(p.requestId ?? '');
    const url = String(p.url ?? '');
    const method = String(p.method ?? '');
    paused.push({ requestId, url, method });

    // Try to match a mock rule
    const rule = rules.find((r) => r.action === 'mock' && patternMatches(url, r.urlPattern));
    if (rule) {
      const body = rule.response?.body ?? '';
      const status = rule.response?.status ?? 200;
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...rule.response?.headers,
      };
      const bodyBase64 = Buffer.from(body ?? '').toString('base64');
      void conn.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: status,
        responsePhrase: 'OK',
        body: bodyBase64,
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      });
    } else {
      // Fetch.enable pauses *every* request; anything we don't mock must be
      // continued or the page would hang forever.
      void conn.send('Fetch.continueRequest', { requestId }).catch(() => {});
    }
  };

  conn.on('Fetch.requestPaused', handler);
  interceptors.set(conn, { conn, handler, paused });
  activeBySession.set(session, conn);
}

/** Resolve the connection with an active interceptor for this session. */
function interceptorConn(session: Session): Conn | undefined {
  return activeBySession.get(session);
}

/**
 * Returns the requests paused by the active interceptor on this session
 * (best-effort): empty until `setRequestInterception` has been called and at
 * least one request has been intercepted; reset whenever rules are
 * reconfigured.
 */
export function getPausedRequests(session: Session): PausedRequest[] {
  const conn = interceptorConn(session);
  if (!conn) return [];
  return [...pausedOf(conn)];
}

/**
 * Clear the paused-request log for the session's active interceptor.
 * Returns the number of entries cleared. No-op (0) when interception has
 * never been configured on this session.
 */
export function clearPausedRequests(session: Session): number {
  const conn = interceptorConn(session);
  if (!conn) return 0;
  const list = pausedByConn.get(conn);
  if (!list) return 0;
  const n = list.length;
  list.length = 0;
  return n;
}
