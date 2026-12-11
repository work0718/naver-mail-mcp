import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oauthProvider } from '../src/auth';
import { CLIENT_REGISTRATION_TTL, REFRESH_TOKEN_TTL } from '../src/config';
import type { Env, Props } from '../src/types';

/**
 * 로그인 유지 기간 증명 (0.1.5).
 * 실제 OAuth 라이브러리 코드로 등록 → 로그인 → 토큰 교환 → 갱신을 돌린다. 바꾼 것은 두 가지뿐:
 * - 시계: Date만 가짜로 돌린다 (vi.setSystemTime)
 * - KV: 메모리 대역. Cloudflare KV처럼 expiration/expirationTtl이 지나면 읽을 때 없는 것으로 친다
 * 네이버 로그인 확인(IMAP)은 통과하는 가짜로 바꾼다.
 */

const DAY = 86_400;
const YEAR = 365 * DAY;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

/** 만료를 흉내 내는 KV 대역 */
function memoryKv() {
  const store = new Map<string, { value: string; expiration?: number; metadata?: unknown }>();
  const nowSec = () => Math.floor(Date.now() / 1000);
  const alive = (key: string) => {
    const e = store.get(key);
    if (!e) return undefined;
    if (e.expiration !== undefined && e.expiration <= nowSec()) {
      store.delete(key);
      return undefined;
    }
    return e;
  };
  const kv = {
    store,
    async get(key: string, opts?: 'json' | 'text' | { type?: string }) {
      const e = alive(key);
      if (!e) return null;
      const type = typeof opts === 'string' ? opts : opts?.type;
      return type === 'json' ? JSON.parse(e.value) : e.value;
    },
    async put(key: string, value: string, opts?: { expiration?: number; expirationTtl?: number; metadata?: unknown }) {
      const expiration = opts?.expiration ?? (opts?.expirationTtl !== undefined ? nowSec() + opts.expirationTtl : undefined);
      store.set(key, { value, expiration, metadata: opts?.metadata });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const keys = [...store.keys()]
        .filter((k) => alive(k) && k.startsWith(opts?.prefix ?? ''))
        .map((name) => ({ name, expiration: store.get(name)!.expiration, metadata: store.get(name)!.metadata }));
      return { keys, list_complete: true, cursor: '' };
    },
  };
  return kv;
}

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const b64url = (b: Buffer) => b.toString('base64url');

let seq = 0;
/** 테스트마다 다른 주소: oauthProvider가 주소별로 설정을 기억하기 때문 */
function setup() {
  const origin = `https://lifetime-${++seq}.workers.dev`;
  const kv = memoryKv();
  const env = { OAUTH_KV: kv } as unknown as Env;
  const verify = vi.fn(async (_e: Env, _p: Props) => undefined);
  const provider = oauthProvider(env, { fetch: async () => new Response('api') }, verify, origin);
  const call = (path: string, init?: RequestInit) => provider.fetch(new Request(origin + path, init), env, ctx);

  const tokenRequest = async (params: Record<string, string>) => {
    const res = await call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };

  /** 동적 등록(/oauth/register)으로 클라이언트를 만든다. 90일 기본 수명이 걸리는 방식 */
  async function register() {
    const res = await call('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Lifetime Test', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { client_id: string }).client_id;
  }

  /** 로그인 화면 → 승인 → 코드 교환까지. 첫 갱신 토큰을 돌려준다 */
  async function login(clientId: string) {
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mail offline_access', state: 's1' });
    const page = await call(`/authorize?${q}`);
    expect(page.status).toBe(200);
    const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const form = new URLSearchParams({ handle, decision: 'approve', user: 'tester', password: 'app-pass' });
    const approved = await call(`/authorize?${q}`, { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: origin } });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get('Location')!).searchParams.get('code')!;
    expect(code).toBeTruthy();
    const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    expect(t.status).toBe(200);
    expect(t.body.refresh_token).toBeTruthy();
    return t.body.refresh_token!;
  }

  const refresh = (clientId: string, refreshToken: string) => tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });

  /** 저장된 권한(grant) 하나의 만료 시각: 기록 안의 값과 KV 만료 값 */
  const grant = () => {
    const entries = [...kv.store.entries()].filter(([k]) => k.startsWith('grant:'));
    expect(entries.length).toBe(1);
    const [, e] = entries[0]!;
    return { expiresAt: (JSON.parse(e.value) as { expiresAt?: number }).expiresAt, kvExpiration: e.expiration };
  };

  return { register, login, refresh, grant };
}

let t0 = 0;
const at = (seconds: number) => vi.setSystemTime((t0 + seconds) * 1000);
const nowSec = () => Math.floor(Date.now() / 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  t0 = Math.floor(Date.UTC(2026, 11, 10) / 1000);
  at(0);
});
afterEach(() => vi.useRealTimers());

describe('로그인 유지: 쓰는 동안 계속, 마지막 사용 후 1년', () => {
  it('설정값: 갱신 토큰 1년, 클라이언트 등록은 그 두 배', () => {
    expect(REFRESH_TOKEN_TTL).toBe(31_536_000);
    expect(CLIENT_REGISTRATION_TTL).toBe(2 * REFRESH_TOKEN_TTL);
  });

  it('① 로그인 40일 뒤(예전 30일 한도 초과)에 갱신해도 성공하고, 만료가 "갱신 시점 + 1년"으로 밀린다', async () => {
    const s = setup();
    const clientId = await s.register();
    const rt = await s.login(clientId);
    expect(s.grant().expiresAt).toBe(nowSec() + YEAR);

    at(40 * DAY);
    const r = await s.refresh(clientId, rt);
    expect(r.status).toBe(200);
    expect(r.body.access_token).toBeTruthy();
    expect(Number(r.body.expires_in)).toBe(3600); // 접근 토큰 1시간은 그대로
    const g = s.grant();
    expect(g.expiresAt).toBe(t0 + 40 * DAY + YEAR);
    expect(g.kvExpiration).toBe(t0 + 40 * DAY + YEAR);

    // 계속 쓰면 계속 밀린다: 그 뒤 300일마다 갱신해 3년 넘게 유지
    let token = r.body.refresh_token!;
    for (let d = 340; d <= 1240; d += 300) {
      at(d * DAY);
      const again = await s.refresh(clientId, token);
      expect(again.status).toBe(200);
      expect(s.grant().expiresAt).toBe(t0 + d * DAY + YEAR);
      token = again.body.refresh_token!;
    }
  });

  it('② 마지막 갱신 뒤 1년이 넘게 지나면 갱신이 거부된다', async () => {
    const s = setup();
    const clientId = await s.register();
    const rt = await s.login(clientId);
    at(40 * DAY);
    const r = await s.refresh(clientId, rt);
    expect(r.status).toBe(200);

    at(40 * DAY + YEAR + DAY);
    const late = await s.refresh(clientId, r.body.refresh_token!);
    expect(late.status).toBe(400);
    expect(late.body.error).toBe('invalid_grant');
  });

  it('③ 로그인만 하고 한 번도 안 쓴 연결도 1년 안이면 유효하다 (동적 등록 클라이언트 90일 한도도 넘김)', async () => {
    const s = setup();
    const clientId = await s.register();
    const rt = await s.login(clientId);

    at(YEAR - 2 * DAY);
    const r = await s.refresh(clientId, rt);
    expect(r.status).toBe(200);
    expect(s.grant().expiresAt).toBe(t0 + YEAR - 2 * DAY + YEAR);
  });

  it('③-2 로그인만 하고 1년 넘게 안 쓰면 끊긴다', async () => {
    const s = setup();
    const clientId = await s.register();
    const rt = await s.login(clientId);
    at(YEAR + DAY);
    const r = await s.refresh(clientId, rt);
    expect(r.status).toBe(400);
  });

  it('최악의 경우: 등록 연장이 안 일어나는 마지막 시점에 쓰고 거의 1년 쉬어도 클라이언트가 먼저 사라지지 않는다', async () => {
    const s = setup();
    const clientId = await s.register();
    const rt = await s.login(clientId);
    // 라이브러리는 등록 수명이 절반 이하로 남았을 때만 연장한다. 그 직전에 마지막으로 쓰면 연장 없이 지나간다
    const last = CLIENT_REGISTRATION_TTL / 2 - 2 * DAY;
    at(last);
    const r = await s.refresh(clientId, rt);
    expect(r.status).toBe(200);
    // 그 뒤 1년이 되기 하루 전: 권한은 아직 유효하니 클라이언트도 살아 있어야 한다 (등록 수명이 1년이면 여기서 401)
    at(last + YEAR - DAY);
    const r2 = await s.refresh(clientId, r.body.refresh_token!);
    expect(r2.status).toBe(200);
  });
});
