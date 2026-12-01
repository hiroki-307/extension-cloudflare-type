import type { Env, JobRecord, LikeJobBody, TokenRecord } from './types';
import { handleQueue } from './consumer';
import {
  getJob,
  getLatestToken,
  normalizePostedCookies,
  noteCookieName,
  parseNoteUrl,
  putJob,
  saveLatestToken,
  tokenIsExpired,
} from './note';

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-api-key, x-extension-secret',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && (pathname === '/' || pathname === '/like')) {
      return handleLike(request, env);
    }
    if (request.method === 'POST' && pathname === '/token') {
      return handleToken(request, env);
    }
    if (request.method === 'GET' && pathname.startsWith('/status/')) {
      return handleStatus(pathname, env);
    }
    if (request.method === 'GET' && pathname === '/health') {
      return handleHealth(env);
    }
    return json({ error: 'not found' }, 404);
  },

  // Cloudflare Queues の consumer (max_concurrency=1)
  queue: handleQueue,
};

// ---------------------------------------------------------------------------
// POST / (または /like)  { url: string } → キューに積む
// ---------------------------------------------------------------------------

async function handleLike(request: Request, env: Env): Promise<Response> {
  // LIKE_API_KEY を設定している場合のみAPIキーを必須にする
  if (env.LIKE_API_KEY) {
    const provided =
      request.headers.get('x-api-key') ??
      (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (provided !== env.LIKE_API_KEY) return json({ error: 'invalid api key' }, 401);
  }

  const body = (await request.json().catch(() => null)) as { url?: unknown } | null;
  const raw = typeof body?.url === 'string' ? body.url : '';
  const parsed = parseNoteUrl(raw);
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  const now = Date.now();
  const jobId = crypto.randomUUID();
  const job: JobRecord = {
    id: jobId,
    url: parsed.url,
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    attempts: 0,
  };
  await putJob(env, job);

  // {url:string} を受け取ったらジョブとして queue に積む
  const messageBody: LikeJobBody = { jobId, url: parsed.url, enqueuedAt: now };
  await env.LIKE_QUEUE.send(messageBody);

  return json({ jobId, status: 'queued', statusUrl: `/status/${jobId}` }, 202);
}

// ---------------------------------------------------------------------------
// POST /token  拡張機能が15分ごとに note クッキーをPOSTする宛先
// ---------------------------------------------------------------------------

async function handleToken(request: Request, env: Env): Promise<Response> {
  if (!env.EXTENSION_SECRET) {
    return json(
      { error: 'EXTENSION_SECRET が未設定です。`wrangler secret put EXTENSION_SECRET` で設定してください' },
      503,
    );
  }
  if (request.headers.get('x-extension-secret') !== env.EXTENSION_SECRET) {
    return json({ error: 'unauthorized' }, 401);
  }

  const body = (await request.json().catch(() => null)) as { cookies?: unknown } | null;
  const cookies = normalizePostedCookies(body?.cookies);
  const name = noteCookieName(env);
  const tokenCookie = cookies.find((c) => c.name === name);
  if (!cookies.length || !tokenCookie) {
    return json(
      { error: `${name} クッキーが含まれていません (note.com にログインしていますか?)` },
      400,
    );
  }

  const record: TokenRecord = {
    cookieName: name,
    value: tokenCookie.value,
    expiresAt: tokenCookie.expires != null ? tokenCookie.expires * 1000 : null,
    updatedAt: Date.now(),
    cookies,
  };
  await saveLatestToken(env, record);

  return json({
    ok: true,
    cookieName: name,
    expiresAt: record.expiresAt,
    expired: tokenIsExpired(record),
    cookieCount: cookies.length,
  });
}

// ---------------------------------------------------------------------------
// GET /status/:jobId  ジョブ状況
// ---------------------------------------------------------------------------

async function handleStatus(pathname: string, env: Env): Promise<Response> {
  const id = pathname.slice('/status/'.length);
  const job = await getJob(env, id);
  if (!job) return json({ error: 'job not found' }, 404);
  return json(job);
}

// ---------------------------------------------------------------------------
// GET /health  トークンの有無・期限の確認
// ---------------------------------------------------------------------------

async function handleHealth(env: Env): Promise<Response> {
  const token = await getLatestToken(env);
  return json({
    ok: true,
    token: token
      ? {
          present: true,
          cookieName: token.cookieName,
          expiresAt: token.expiresAt,
          expired: tokenIsExpired(token),
          updatedAt: token.updatedAt,
        }
      : { present: false },
  });
}
