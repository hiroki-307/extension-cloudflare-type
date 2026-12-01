/**
 * note の非公開(内部)REST API を直接呼ぶいいね戦略。
 *
 * 調査結果 (docs/note-api-research.md) に基づく実装:
 * - いいね:        POST https://note.com/api/v3/notes/{key}/likes  → 201 (DELETE で解除)
 * - 必須ヘッダー:  X-Requested-With: XMLHttpRequest (無いとWAFが422)
 * - 認証:          Cookie: _note_session_v5=<value> (ログインセッションクッキー1つで足りる)
 * - ログイン判定:  GET /api/v2/current_user (未ログインは 401)
 * - いいね済み判定: GET /api/v3/notes/{key} の is_liked (ログインクッキー必須)
 *
 * LIKE_METHOD=api を設定した場合のみ使用される。失敗時はブラウザ方式へフォールバックする。
 */
import type { Env, TokenRecord } from './types';
import { noteCookieName, NOTE_ORIGIN, noteKeyFromUrl } from './note';
import { LoginError } from './browser';

export interface ApiLikeResult {
  outcome: 'liked' | 'already-liked';
  detail: string;
}

/** 匿名スキ扱いを避けるため、 ブラウザ相当のUAを名乗る */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

interface NoteDetail {
  data?: { is_liked?: boolean; like_count?: number };
}

async function apiGetJson(url: string, cookie: string): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, { headers: { 'user-agent': USER_AGENT, cookie } });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** 非公開APIでいいねを実行する。セッション無効時は LoginError を投げる。 */
export async function likeViaApi(env: Env, noteUrl: string, token: TokenRecord): Promise<ApiLikeResult> {
  const key = noteKeyFromUrl(noteUrl);
  if (!key) throw new Error(`記事キーを抽出できません: ${noteUrl}`);

  const sessionCookie = token.cookies.find((c) => c.name === noteCookieName(env));
  if (!sessionCookie) {
    throw new LoginError(`POSTされたクッキーに ${noteCookieName(env)} が含まれていません`);
  }
  const cookie = `${sessionCookie.name}=${sessionCookie.value}`;

  // XSRF-TOKEN が投稿されていればヘッダーで送り返す (WAF/CSRF対策の保険)
  const xsrf = token.cookies.find((c) => c.name === 'XSRF-TOKEN' && c.value);
  const xsrfHeader: Record<string, string> = xsrf ? { 'x-xsrf-token': xsrf.value } : {};

  // 1) ログインセッションの有効性を確認 (未ログインは 401)
  const me = await apiGetJson(`${NOTE_ORIGIN}/api/v2/current_user`, cookie);
  if (me.status !== 200) {
    throw new LoginError(`ログインセッションが無効です (current_user: ${me.status})`);
  }

  // 2) すでにいいね済みなら何もしない (POST/DELETEのトグル誤発動を防ぐ)
  const before = await apiGetJson(`${NOTE_ORIGIN}/api/v3/notes/${key}`, cookie);
  if (before.status !== 200) throw new Error(`記事の取得に失敗しました (${before.status})`);
  const beforeData = before.json as NoteDetail | null;
  if (beforeData?.data?.is_liked === true) {
    return { outcome: 'already-liked', detail: 'API: is_liked=true' };
  }

  // 3) いいね実行 (X-Requested-With が無いと422になるため必須)
  const res = await fetch(`${NOTE_ORIGIN}/api/v3/notes/${key}/likes`, {
    method: 'POST',
    headers: {
      'user-agent': USER_AGENT,
      cookie,
      'content-type': 'application/json',
      'x-requested-with': 'XMLHttpRequest',
      origin: NOTE_ORIGIN,
      referer: noteUrl,
      ...xsrfHeader,
    },
    body: '{}',
  });
  if (res.status !== 201) {
    const body = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`いいねAPIが失敗しました (status=${res.status} body=${body})`);
  }

  // 4) is_liked で成否を検証
  const after = await apiGetJson(`${NOTE_ORIGIN}/api/v3/notes/${key}`, cookie);
  const afterData = after.json as NoteDetail | null;
  if (afterData?.data?.is_liked === true) {
    return { outcome: 'liked', detail: 'API: POST 201 + is_liked=true を確認' };
  }
  return { outcome: 'liked', detail: 'API: POST 201 (is_likedの再確認はできませんでした)' };
}
