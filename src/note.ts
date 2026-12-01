import type { CookieData, Env, JobRecord, SessionRecord, TokenRecord } from './types';

export const NOTE_ORIGIN = 'https://note.com';

/**
 * 自動いいねに使う note のログインセッションクッキー名。
 *
 * 注意: 当初要件にあった「note_glq_token」というクッキーは note.com に存在しない
 * (調査結果: docs/note-api-research.md)。ログインセッションの本体は `_note_session_v5`。
 * 拡張機能は note.com のクッキーをすべて送信するため、このクッキーも自動的に含まれる。
 */
export function noteCookieName(env: Env): string {
  return env.NOTE_COOKIE_NAME || '_note_session_v5';
}

/**
 * note 記事URLから記事キー (/n/ の直後のセグメント。n + 12桁hex) を抽出する。
 * いいねAPIは /api/v3/notes/{key}/likes の形式で使う。
 */
export function noteKeyFromUrl(url: string): string | null {
  const m = /\/n\/([0-9a-zA-Z_-]+)/.exec(url);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// クッキー正規化
// ---------------------------------------------------------------------------

function mapSameSite(v: unknown): CookieData['sameSite'] {
  switch (v) {
    case 'no_restriction':
    case 'None':
      return 'None';
    case 'lax':
    case 'Lax':
      return 'Lax';
    case 'strict':
    case 'Strict':
      return 'Strict';
    default:
      return undefined;
  }
}

/** 拡張機能 (chrome.cookies.getAll) からPOSTされたクッキー配列を正規化する */
export function normalizePostedCookies(raw: unknown): CookieData[] {
  if (!Array.isArray(raw)) return [];
  const out: CookieData[] = [];
  for (const c of raw as Array<Record<string, unknown>>) {
    if (!c || typeof c.name !== 'string' || !c.name || typeof c.value !== 'string') continue;
    // chrome の expirationDate は unix秒 (float)。なければセッションクッキー
    let expires: number | null = null;
    const ed = c.expirationDate;
    const ex = c.expires;
    if (typeof ed === 'number' && ed > 0) expires = Math.floor(ed);
    else if (typeof ex === 'number' && ex > 0) expires = Math.floor(ex);
    out.push({
      name: c.name,
      value: c.value,
      domain:
        typeof c.domain === 'string' && c.domain ? c.domain.replace(/^\./, '') : 'note.com',
      path: typeof c.path === 'string' && c.path ? c.path : '/',
      expires,
      secure: c.secure !== false,
      httpOnly: c.httpOnly === true,
      sameSite: mapSameSite(c.sameSite),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// note 記事URLの検証
// ---------------------------------------------------------------------------

export function parseNoteUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'URLとして解析できません' };
  }
  if (u.protocol !== 'https:') return { ok: false, error: 'https:// のURLを指定してください' };
  const host = u.hostname.toLowerCase();
  if (host !== 'note.com' && !host.endsWith('.note.com')) {
    return { ok: false, error: 'note.com のURLを指定してください' };
  }
  // 記事URLは https://note.com/<user>/n/<id>
  if (!/\/n\/[a-zA-Z0-9_-]+/.test(u.pathname)) {
    return { ok: false, error: 'note記事のURL (https://note.com/<user>/n/<id>) を指定してください' };
  }
  // クエリ・フラグメントを落として正規化
  return { ok: true, url: `https://${host}${u.pathname}` };
}

// ---------------------------------------------------------------------------
// KV: トークン (拡張機能が15分ごとにPOSTする最新値)
// ---------------------------------------------------------------------------

const TOKEN_KEY = 'note:token';
const SESSION_KEY = 'note:session';
const JOB_PREFIX = 'job:';
const JOB_TTL_SECONDS = 60 * 60 * 24 * 7; // ジョブ状況は7日保持

export async function getLatestToken(env: Env): Promise<TokenRecord | null> {
  const raw = await env.KV.get(TOKEN_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TokenRecord;
  } catch {
    return null;
  }
}

export async function saveLatestToken(env: Env, rec: TokenRecord): Promise<void> {
  await env.KV.put(TOKEN_KEY, JSON.stringify(rec));
}

/** 最新のセッショントークンの有効期限が切れているか */
export function tokenIsExpired(rec: TokenRecord, now = Date.now()): boolean {
  return rec.expiresAt != null && rec.expiresAt <= now;
}

// ---------------------------------------------------------------------------
// KV: ログイン済みブラウザセッションのクッキー (ログイン処理の最小化用)
// ---------------------------------------------------------------------------

export async function getSession(env: Env): Promise<SessionRecord | null> {
  const raw = await env.KV.get(SESSION_KEY);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw) as SessionRecord;
    return Array.isArray(rec.cookies) ? rec : null;
  } catch {
    return null;
  }
}

export async function saveSession(env: Env, rec: SessionRecord): Promise<void> {
  await env.KV.put(SESSION_KEY, JSON.stringify(rec));
}

export async function deleteSession(env: Env): Promise<void> {
  await env.KV.delete(SESSION_KEY);
}

// ---------------------------------------------------------------------------
// KV: ジョブ状況
// ---------------------------------------------------------------------------

export async function getJob(env: Env, id: string): Promise<JobRecord | null> {
  const raw = await env.KV.get(JOB_PREFIX + id);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as JobRecord;
  } catch {
    return null;
  }
}

export async function putJob(env: Env, job: JobRecord): Promise<void> {
  await env.KV.put(JOB_PREFIX + job.id, JSON.stringify(job), { expirationTtl: JOB_TTL_SECONDS });
}

export async function updateJob(
  env: Env,
  id: string,
  patch: Partial<Omit<JobRecord, 'id' | 'createdAt'>>,
): Promise<JobRecord | null> {
  const now = Date.now();
  const prev =
    (await getJob(env, id)) ??
    ({ id, url: '', status: 'queued', createdAt: now, updatedAt: now, attempts: 0 } as JobRecord);
  const next: JobRecord = { ...prev, ...patch, id, updatedAt: now };
  await putJob(env, next);
  return next;
}
