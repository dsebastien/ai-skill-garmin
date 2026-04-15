#!/usr/bin/env bun
/**
 * garmin-connect — query Garmin Connect from the command line.
 *
 * Zero npm deps, single file. Requires Bun. Tracks the March 2026 mobile
 * JSON login flow (the old SSO widget endpoints return unusable tickets).
 *
 * Subcommands:
 *   login                            authenticate (phase 1 triggers MFA email,
 *                                    phase 2 with GARMIN_MFA=<code> completes)
 *   whoami                           print cached display name
 *   daily <date>                     daily totals (steps, calories, distance, floors, intensity)
 *   sleep <date>                     sleep data for the night ending on <date>
 *   hrv <date>                       HRV summary
 *   readiness <date>                 training readiness score
 *   training <date>                  training status (aggregated)
 *   activities --from <d> [--to <d>] activity list between dates (inclusive)
 *   summary <date>                   bundle of daily + sleep + hrv + readiness + training + activities
 *   weekly [<date>]                  7-day summary ending on <date> (default: today)
 *
 * All subcommands print JSON to stdout so the output can be piped, parsed, or
 * analyzed by an LLM. Use --pretty for human-readable output.
 *
 * Env:
 *   GARMIN_EMAIL       required
 *   GARMIN_PASSWORD    required
 *   GARMIN_MFA         required only for phase 2 of the MFA handshake
 *
 * Token cache: ~/.config/garmin-api/tokens.json (mode 0600). The OAuth1 token
 * lives ~1 year; the short-lived OAuth2 bearer is auto-refreshed from it.
 * MFA is re-prompted only when OAuth1 expires or the cache is wiped.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, chmod, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ═══════════════════════════════════════════════════════════════════════════
// Config
// ═══════════════════════════════════════════════════════════════════════════

const SSO_URL = 'https://sso.garmin.com';
const API_URL = 'https://connectapi.garmin.com';

// Public consumer credentials shared by the Garmin Connect mobile apps.
// These are NOT user secrets — every third-party Garmin client uses the same
// pair. Garmin rotates them occasionally; garth publishes the current pair at
// OAUTH_CONSUMER_URL. The skill fetches that URL lazily (24h cache) and only
// falls back to the embedded pair below when the fetch fails.
const OAUTH_CONSUMER_URL = 'https://thegarth.s3.amazonaws.com/oauth_consumer.json';
const OAUTH_CONSUMER_FALLBACK_KEY = 'fc3e99d2-118c-44b8-8ae3-03370dde24c0';
const OAUTH_CONSUMER_FALLBACK_SECRET = 'E08WAR897WEy2knn7aFBrvegVAf0AFdWBBF';
const OAUTH_CONSUMER_CACHE_TTL_SEC = 24 * 3600;

// The March 2026 login overhaul moved everything to the mobile SSO endpoints.
// Old /sso/signin (widget) tickets are no longer accepted by connectapi.
const SSO_CLIENT_ID = 'GCM_ANDROID_DARK';
const SSO_SERVICE_URL = 'https://mobile.integration.garmin.com/gcm/android';
const SSO_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const CONNECTAPI_UA = 'GCM-iOS-5.22.1.4';

const CONFIG_DIR = join(homedir(), '.config', 'garmin-api');
const TOKEN_PATH = join(CONFIG_DIR, 'tokens.json');
const MFA_STATE_PATH = join(CONFIG_DIR, 'mfa-state.json');
const CONSUMER_CACHE_PATH = join(CONFIG_DIR, 'consumer.json');

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

interface OAuth1Token {
  token: string;
  secret: string;
}

interface OAuth2Token {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  token_type: string;
  scope?: string;
  refresh_token_expires_at?: number;
}

interface CachedTokens {
  oauth1: OAuth1Token;
  oauth2: OAuth2Token;
  displayName?: string;
}

interface MfaState {
  cookies: Record<string, string>;
  loginParams: Record<string, string>;
  mfaMethod: string;
  createdAt: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Cookie jar (minimal Set-Cookie tracking, no domain/path scoping)
// ═══════════════════════════════════════════════════════════════════════════

class CookieJar {
  private jar = new Map<string, string>();

  absorb(res: Response): void {
    const raw = res.headers.get('set-cookie');
    if (!raw) return;
    const cookies = splitSetCookieHeader(raw);
    for (const c of cookies) {
      const [pair] = c.split(';');
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) this.jar.set(name, value);
    }
  }

  header(): string {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  toJSON(): Record<string, string> {
    return Object.fromEntries(this.jar);
  }

  static fromJSON(obj: Record<string, string>): CookieJar {
    const j = new CookieJar();
    for (const [k, v] of Object.entries(obj)) (j as any).jar.set(k, v);
    return j;
  }
}

function splitSetCookieHeader(header: string): string[] {
  const out: string[] = [];
  let buf = '';
  const parts = header.split(',');
  for (const part of parts) {
    if (buf && /^\s*\w+=/.test(part) && !/=$/.test(buf)) {
      out.push(buf);
      buf = part;
    } else {
      buf = buf ? buf + ',' + part : part;
    }
  }
  if (buf) out.push(buf);
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// Consumer credentials (auto-refresh from garth's S3 bucket, 24h cache)
// ═══════════════════════════════════════════════════════════════════════════

interface ConsumerCreds {
  consumer_key: string;
  consumer_secret: string;
  fetched_at: number;
  source: 'remote' | 'cache' | 'fallback';
}

let consumerCache: ConsumerCreds | null = null;

async function loadConsumerCreds(): Promise<ConsumerCreds> {
  if (consumerCache) return consumerCache;

  const now = Math.floor(Date.now() / 1000);

  // 1. Try disk cache (24h TTL).
  try {
    const raw = await readFile(CONSUMER_CACHE_PATH, 'utf-8');
    const cached = JSON.parse(raw) as ConsumerCreds;
    if (cached.consumer_key && cached.consumer_secret && now - cached.fetched_at < OAUTH_CONSUMER_CACHE_TTL_SEC) {
      consumerCache = { ...cached, source: 'cache' };
      return consumerCache;
    }
  } catch {}

  // 2. Fetch fresh from garth's S3.
  try {
    const r = await fetch(OAUTH_CONSUMER_URL, {
      headers: { 'User-Agent': CONNECTAPI_UA, Accept: 'application/json' },
    });
    if (r.ok) {
      const data = (await r.json()) as { consumer_key?: string; consumer_secret?: string };
      if (data.consumer_key && data.consumer_secret) {
        consumerCache = {
          consumer_key: data.consumer_key,
          consumer_secret: data.consumer_secret,
          fetched_at: now,
          source: 'remote',
        };
        try {
          await mkdir(CONFIG_DIR, { recursive: true });
          await writeFile(CONSUMER_CACHE_PATH, JSON.stringify(consumerCache, null, 2), 'utf-8');
          await chmod(CONSUMER_CACHE_PATH, 0o600);
        } catch {}
        return consumerCache;
      }
    }
  } catch (e) {
    console.warn('[auth] could not refresh consumer creds from', OAUTH_CONSUMER_URL, '—', (e as Error).message);
  }

  // 3. Embedded fallback.
  consumerCache = {
    consumer_key: OAUTH_CONSUMER_FALLBACK_KEY,
    consumer_secret: OAUTH_CONSUMER_FALLBACK_SECRET,
    fetched_at: now,
    source: 'fallback',
  };
  return consumerCache;
}

// ═══════════════════════════════════════════════════════════════════════════
// OAuth1 signing (RFC 5849, HMAC-SHA1)
// ═══════════════════════════════════════════════════════════════════════════

function percentEncode(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

async function oauth1Header(
  method: string,
  url: string,
  bodyParams: Record<string, string>,
  token?: OAuth1Token
): Promise<string> {
  const creds = await loadConsumerCreds();
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.consumer_key,
    oauth_nonce: randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_version: '1.0',
  };
  if (token) oauth.oauth_token = token.token;

  const u = new URL(url);
  const allParams: [string, string][] = [];
  for (const [k, v] of Object.entries(oauth)) allParams.push([k, v]);
  for (const [k, v] of u.searchParams) allParams.push([k, v]);
  for (const [k, v] of Object.entries(bodyParams)) allParams.push([k, v]);
  allParams.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1
  );
  const paramString = allParams
    .map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`)
    .join('&');

  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const baseString = `${method.toUpperCase()}&${percentEncode(baseUrl)}&${percentEncode(paramString)}`;
  const signingKey = `${percentEncode(creds.consumer_secret)}&${percentEncode(token?.secret ?? '')}`;

  const signature = createHmac('sha1', signingKey).update(baseString).digest('base64');
  oauth.oauth_signature = signature;

  return (
    'OAuth ' +
    Object.entries(oauth)
      .map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`)
      .join(', ')
  );
}

/**
 * Invalidate the cached consumer creds (disk + memory). Called on 401
 * "Invalid signature" responses to force a fresh fetch on retry.
 */
async function invalidateConsumerCache(): Promise<void> {
  consumerCache = null;
  try { await writeFile(CONSUMER_CACHE_PATH, '', 'utf-8'); } catch {}
}

// ═══════════════════════════════════════════════════════════════════════════
// Authentication
// ═══════════════════════════════════════════════════════════════════════════

const SSO_HEADERS_BASE = {
  'User-Agent': SSO_MOBILE_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
} as const;

function buildLoginParams(): Record<string, string> {
  return {
    clientId: SSO_CLIENT_ID,
    locale: 'en-US',
    service: SSO_SERVICE_URL,
  };
}

/**
 * Phase 1 — POST credentials to /sso/mobile/api/login. If MFA is required,
 * persist state and return null. Otherwise, complete login.
 */
async function loginInit(email: string, password: string): Promise<CachedTokens | null> {
  const jar = new CookieJar();
  const loginParams = buildLoginParams();
  const qs = new URLSearchParams(loginParams).toString();

  // Warm up session cookies.
  const r1 = await fetch(
    `${SSO_URL}/mobile/sso/en/sign-in?clientId=${SSO_CLIENT_ID}`,
    { headers: SSO_HEADERS_BASE, redirect: 'manual' }
  );
  jar.absorb(r1);

  // POST credentials as JSON.
  const r2 = await fetch(`${SSO_URL}/mobile/api/login?${qs}`, {
    method: 'POST',
    headers: {
      ...SSO_HEADERS_BASE,
      'Content-Type': 'application/json',
      Cookie: jar.header(),
      Referer: `${SSO_URL}/mobile/sso/en/sign-in?clientId=${SSO_CLIENT_ID}`,
      Origin: 'https://sso.garmin.com',
    },
    body: JSON.stringify({
      username: email,
      password,
      rememberMe: false,
      captchaToken: '',
    }),
  });
  jar.absorb(r2);

  if (r2.status === 429 || r2.status === 403) {
    throw new Error(
      `Garmin blocked login (HTTP ${r2.status}). Rate limit or UA fingerprint — wait a few minutes and retry.`
    );
  }
  if (!r2.ok) {
    throw new Error(`Login POST failed: ${r2.status} ${await r2.text().catch(() => '')}`);
  }

  const resp = (await r2.json()) as any;
  const respType = resp?.responseStatus?.type;

  if (respType === 'SUCCESSFUL') {
    const ticket = resp.serviceTicketId as string;
    if (!ticket) throw new Error('Login succeeded but no serviceTicketId returned');
    return await finishOAuth(ticket, jar);
  }

  if (respType === 'MFA_REQUIRED') {
    const mfaMethod = resp?.customerMfaInfo?.mfaLastMethodUsed ?? 'email';
    const state: MfaState = {
      cookies: jar.toJSON(),
      loginParams,
      mfaMethod,
      createdAt: Date.now(),
    };
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(MFA_STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
    await chmod(MFA_STATE_PATH, 0o600);
    console.error(`[auth] MFA required (${mfaMethod}) — code sent. State cached.`);
    return null;
  }

  throw new Error(
    `Unexpected login responseStatus: ${respType}. Full: ${JSON.stringify(resp).slice(0, 300)}`
  );
}

async function loginComplete(mfaCode: string): Promise<CachedTokens> {
  const raw = await readFile(MFA_STATE_PATH, 'utf-8').catch(() => null);
  if (!raw) throw new Error('No MFA state cached. Run `login` without GARMIN_MFA first to initiate.');
  const state = JSON.parse(raw) as MfaState;
  const ageMin = (Date.now() - state.createdAt) / 60000;
  if (ageMin > 10) {
    throw new Error(`MFA state is ${ageMin.toFixed(1)}min old — code likely expired. Re-init login.`);
  }

  const jar = CookieJar.fromJSON(state.cookies);
  const qs = new URLSearchParams(state.loginParams).toString();

  const rMfa = await fetch(`${SSO_URL}/mobile/api/mfa/verifyCode?${qs}`, {
    method: 'POST',
    headers: {
      ...SSO_HEADERS_BASE,
      'Content-Type': 'application/json',
      Cookie: jar.header(),
      Referer: `${SSO_URL}/mobile/sso/en/sign-in?clientId=${SSO_CLIENT_ID}`,
      Origin: 'https://sso.garmin.com',
    },
    body: JSON.stringify({
      mfaMethod: state.mfaMethod,
      mfaVerificationCode: mfaCode,
      rememberMyBrowser: false,
      reconsentList: [],
      mfaSetup: false,
    }),
  });
  jar.absorb(rMfa);
  if (!rMfa.ok) {
    throw new Error(`MFA verify failed: ${rMfa.status} ${await rMfa.text().catch(() => '')}`);
  }
  const resp = (await rMfa.json()) as any;
  if (resp?.responseStatus?.type !== 'SUCCESSFUL') {
    throw new Error(
      `MFA response not SUCCESSFUL: ${JSON.stringify(resp).slice(0, 300)}`
    );
  }
  const ticket = resp.serviceTicketId as string;
  if (!ticket) throw new Error('MFA succeeded but no serviceTicketId returned');

  try { await writeFile(MFA_STATE_PATH, '', 'utf-8'); } catch {}

  return await finishOAuth(ticket, jar);
}

async function finishOAuth(ticket: string, jar?: CookieJar): Promise<CachedTokens> {
  // Best-effort: fetch /sso/portal/sso/embed to pin the Cloudflare LB cookie.
  if (jar) {
    try {
      const rEmbed = await fetch(`${SSO_URL}/portal/sso/embed`, {
        headers: { ...SSO_HEADERS_BASE, Cookie: jar.header() },
        redirect: 'manual',
      });
      jar.absorb(rEmbed);
    } catch {}
  }

  const oauth1Url = `${API_URL}/oauth-service/oauth/preauthorized?ticket=${encodeURIComponent(ticket)}&login-url=${encodeURIComponent(SSO_SERVICE_URL)}&accepts-mfa-tokens=true`;
  let r3 = await fetch(oauth1Url, {
    headers: {
      'User-Agent': CONNECTAPI_UA,
      Authorization: await oauth1Header('GET', oauth1Url, {}),
    },
  });
  // If signature was rejected, consumer creds may have rotated — retry once
  // with a fresh fetch from the upstream source.
  if (r3.status === 401) {
    const creds = await loadConsumerCreds();
    if (creds.source !== 'remote') {
      console.warn('[auth] 401 on preauthorized — refreshing consumer creds and retrying');
      await invalidateConsumerCache();
      r3 = await fetch(oauth1Url, {
        headers: {
          'User-Agent': CONNECTAPI_UA,
          Authorization: await oauth1Header('GET', oauth1Url, {}),
        },
      });
    }
  }
  if (!r3.ok) throw new Error(`OAuth1 exchange failed: ${r3.status} ${(await r3.text().catch(() => '')).slice(0, 300)}`);
  const oauth1Body = await r3.text();
  const oauth1Params = new URLSearchParams(oauth1Body);
  const oauth1: OAuth1Token = {
    token: oauth1Params.get('oauth_token') ?? '',
    secret: oauth1Params.get('oauth_token_secret') ?? '',
  };
  if (!oauth1.token || !oauth1.secret) {
    throw new Error('OAuth1 token exchange returned empty token');
  }

  const oauth2 = await exchangeForOAuth2(oauth1, true);

  let displayName: string | undefined;
  try {
    const profile = await apiGet<any>('/userprofile-service/socialProfile', oauth2);
    displayName = profile?.displayName;
  } catch (e) {
    console.warn('[auth] could not fetch displayName:', (e as Error).message);
  }

  return { oauth1, oauth2, displayName };
}

async function exchangeForOAuth2(oauth1: OAuth1Token, login = true): Promise<OAuth2Token> {
  const url = `${API_URL}/oauth-service/oauth/exchange/user/2.0`;
  const body: Record<string, string> = {};
  if (login) body.audience = 'GARMIN_CONNECT_MOBILE_ANDROID_DI';
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': CONNECTAPI_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: await oauth1Header('POST', url, body, oauth1),
    },
    body: new URLSearchParams(body),
  });
  if (!r.ok) throw new Error(`OAuth2 exchange failed: ${r.status} ${await r.text()}`);
  const data = (await r.json()) as any;
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    token_type: data.token_type ?? 'Bearer',
    scope: data.scope,
    expires_at: now + (data.expires_in ?? 3600) - 60,
    refresh_token_expires_at: data.refresh_token_expires_in
      ? now + data.refresh_token_expires_in
      : undefined,
  };
}

async function refreshOAuth2(oauth1: OAuth1Token): Promise<OAuth2Token> {
  // login=false on refresh — the audience claim is only for initial login.
  return exchangeForOAuth2(oauth1, false);
}

async function loadCachedTokens(): Promise<CachedTokens | null> {
  try {
    await access(TOKEN_PATH, fsConstants.R_OK);
    return JSON.parse(await readFile(TOKEN_PATH, 'utf-8')) as CachedTokens;
  } catch {
    return null;
  }
}

async function saveTokens(t: CachedTokens): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(TOKEN_PATH, JSON.stringify(t, null, 2), 'utf-8');
  await chmod(TOKEN_PATH, 0o600);
}

/**
 * Get a valid session, reusing cached tokens where possible.
 *
 * 1. OAuth2 still valid → return as-is (no network call)
 * 2. OAuth2 expired but OAuth1 cached → silently refresh OAuth2 (no MFA)
 * 3. No valid tokens → full login (MFA prompt if enabled)
 */
async function getSession(): Promise<CachedTokens> {
  const cached = await loadCachedTokens();
  if (cached?.oauth2 && cached.oauth2.expires_at > Math.floor(Date.now() / 1000)) {
    return cached;
  }
  if (cached?.oauth1) {
    try {
      const oauth2 = await refreshOAuth2(cached.oauth1);
      const next = { ...cached, oauth2 };
      await saveTokens(next);
      return next;
    } catch (e) {
      console.warn('[auth] refresh failed, falling back to full login:', (e as Error).message);
    }
  }
  const email = process.env.GARMIN_EMAIL;
  const password = process.env.GARMIN_PASSWORD;
  if (!email || !password) {
    throw new Error(
      'No valid cached tokens. Set GARMIN_EMAIL and GARMIN_PASSWORD to log in.'
    );
  }
  const mfaCode = process.env.GARMIN_MFA;
  if (mfaCode) {
    const next = await loginComplete(mfaCode);
    await saveTokens(next);
    return next;
  }
  const next = await loginInit(email, password);
  if (!next) {
    const err = new Error(
      'MFA_REQUIRED: Garmin sent a verification code. Re-run with GARMIN_MFA=<code> set.'
    );
    (err as any).mfaRequired = true;
    throw err;
  }
  await saveTokens(next);
  return next;
}

// ═══════════════════════════════════════════════════════════════════════════
// API calls
// ═══════════════════════════════════════════════════════════════════════════

async function apiGet<T>(path: string, oauth2: OAuth2Token): Promise<T> {
  const url = path.startsWith('http') ? path : API_URL + path;
  const r = await fetch(url, {
    headers: {
      'User-Agent': CONNECTAPI_UA,
      Authorization: `Bearer ${oauth2.access_token}`,
      Accept: 'application/json',
    },
  });
  if (!r.ok) throw new Error(`${r.status} ${url}: ${await r.text().catch(() => '')}`);
  const text = await r.text();
  if (!text) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

interface Api {
  displayName: string;
  daily: (date: string) => Promise<any>;
  sleep: (date: string) => Promise<any>;
  hrv: (date: string) => Promise<any>;
  readiness: (date: string) => Promise<any>;
  training: (date: string) => Promise<any>;
  activities: (fromDate: string, toDate: string, limit?: number) => Promise<any[]>;
}

async function makeApi(session: CachedTokens): Promise<Api> {
  const name = session.displayName ?? '';
  if (!name) throw new Error('Session has no displayName — re-authenticate.');
  return {
    displayName: name,
    daily: (d) => apiGet(`/usersummary-service/usersummary/daily/${name}?calendarDate=${d}`, session.oauth2),
    sleep: (d) => apiGet(`/wellness-service/wellness/dailySleepData/${name}?date=${d}&nonSleepBufferMinutes=60`, session.oauth2),
    hrv: (d) => apiGet(`/hrv-service/hrv/${d}`, session.oauth2),
    readiness: async (d) => {
      const r = await apiGet<any>(`/metrics-service/metrics/trainingreadiness/${d}`, session.oauth2);
      return Array.isArray(r) ? r[0] : r;
    },
    training: (d) => apiGet(`/metrics-service/metrics/trainingstatus/aggregated/${d}`, session.oauth2),
    activities: async (fromDate, toDate, limit = 50) => {
      const r = await apiGet<any[]>(
        `/activitylist-service/activities/search/activities?startDate=${fromDate}&endDate=${toDate}&limit=${limit}`,
        session.oauth2
      );
      return r ?? [];
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════════════

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function output(v: any, pretty: boolean) {
  const json = pretty ? JSON.stringify(v, null, 2) : JSON.stringify(v);
  console.log(json);
}

function parseFlag(argv: string[], name: string): string | null {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return null;
  return argv[i + 1] ?? null;
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

async function cmdLogin() {
  const email = process.env.GARMIN_EMAIL;
  const password = process.env.GARMIN_PASSWORD;
  if (!email || !password) {
    throw new Error('GARMIN_EMAIL and GARMIN_PASSWORD must be set.');
  }
  const mfa = process.env.GARMIN_MFA;
  if (mfa) {
    console.error('[auth] completing MFA login');
    const tokens = await loginComplete(mfa);
    await saveTokens(tokens);
    console.error(`[auth] authenticated as ${tokens.displayName ?? '(unknown)'} — tokens cached.`);
    return;
  }
  console.error(`[auth] initiating login for ${email}`);
  const tokens = await loginInit(email, password);
  if (!tokens) {
    console.error('[auth] Re-run with GARMIN_MFA=<code> set.');
    process.exit(2);
  }
  await saveTokens(tokens);
  console.error(`[auth] authenticated as ${tokens.displayName ?? '(unknown)'} — tokens cached.`);
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  const pretty = hasFlag(argv, 'pretty');

  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    process.exit(sub ? 0 : 1);
  }

  if (sub === 'login') {
    await cmdLogin();
    return;
  }

  const session = await getSession();
  const api = await makeApi(session);

  if (sub === 'whoami') {
    output({ displayName: api.displayName }, pretty);
    return;
  }

  const date = argv[1] && !argv[1].startsWith('--') ? argv[1] : today();

  switch (sub) {
    case 'daily':
      output(await api.daily(date), pretty);
      return;
    case 'sleep':
      output(await api.sleep(date), pretty);
      return;
    case 'hrv':
      output(await api.hrv(date), pretty);
      return;
    case 'readiness':
      output(await api.readiness(date), pretty);
      return;
    case 'training':
      output(await api.training(date), pretty);
      return;
    case 'activities': {
      const from = parseFlag(argv, 'from');
      const to = parseFlag(argv, 'to') ?? from ?? today();
      if (!from) throw new Error('activities requires --from <YYYY-MM-DD> (optionally --to <YYYY-MM-DD>)');
      const limit = parseInt(parseFlag(argv, 'limit') ?? '50', 10);
      output(await api.activities(from, to, limit), pretty);
      return;
    }
    case 'summary': {
      const [daily, sleep, hrv, readiness, training, activities] = await Promise.all([
        api.daily(date).catch(() => null),
        api.sleep(date).catch(() => null),
        api.hrv(date).catch(() => null),
        api.readiness(date).catch(() => null),
        api.training(date).catch(() => null),
        api.activities(date, date).catch(() => []),
      ]);
      output({ date, daily, sleep, hrv, readiness, training, activities }, pretty);
      return;
    }
    case 'weekly': {
      const end = date;
      const start = addDays(end, -6);
      const days: any[] = [];
      for (let i = 0; i < 7; i++) {
        const d = addDays(start, i);
        const [daily, sleep] = await Promise.all([
          api.daily(d).catch(() => null),
          api.sleep(d).catch(() => null),
        ]);
        days.push({ date: d, daily, sleep });
      }
      const activities = await api.activities(start, end, 100).catch(() => []);
      output({ from: start, to: end, days, activities }, pretty);
      return;
    }
    default:
      console.error(`Unknown subcommand: ${sub}\n`);
      printHelp();
      process.exit(1);
  }
}

function printHelp() {
  console.error(`Usage: bun run garmin.ts <command> [args] [--pretty]

Auth:
  login                                 authenticate (phase 1 or 2 via GARMIN_MFA)
  whoami                                print cached display name

Single-date queries (default: today):
  daily <date>                          steps, calories, distance, floors, intensity
  sleep <date>                          sleep stages, score, duration
  hrv <date>                            HRV summary
  readiness <date>                      training readiness score
  training <date>                       training status (aggregated)
  summary <date>                        all of the above + activities for that day

Range queries:
  activities --from <d> [--to <d>] [--limit N]
  weekly [<date>]                       7-day window ending on <date> (default today)

Env:
  GARMIN_EMAIL, GARMIN_PASSWORD         required
  GARMIN_MFA                            phase 2 of MFA only

Flags:
  --pretty                              format JSON with indentation

Tokens cached at ~/.config/garmin-api/tokens.json`);
}

main().catch((e) => {
  if ((e as any)?.mfaRequired) {
    console.error('\n[garmin] MFA required. Check your email for the code,');
    console.error('         then re-run with: GARMIN_MFA=<code> bun run garmin.ts login');
    process.exit(2);
  }
  console.error('[garmin] FAILED:', (e as Error).message ?? e);
  process.exit(1);
});
