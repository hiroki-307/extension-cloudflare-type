import type { Browser, ElementHandle, Page } from '@cloudflare/puppeteer';
import type { CookieData, Env, TokenRecord } from './types';
import { noteCookieName, noteKeyFromUrl } from './note';

/** note へのログインが確保できなかったことを表すエラー */
export class LoginError extends Error {}

export interface LikeOutcome {
  outcome: 'liked' | 'already-liked' | 'clicked-unverified';
  detail?: string;
}

// ---------------------------------------------------------------------------
// クッキー操作
// 現行の @cloudflare/puppeteer (v2系) では Browser.setCookie / BrowserContext.setCookie
// が正式API (内部は CDP Storage.setCookies)。読み出しは BrowserContext.cookies()。
// ただし evaluate がプリミティブしか返せないランタイム制約に備え、
// オブジェクトは一度 JSON 文字列にして受け渡す。
// ---------------------------------------------------------------------------

interface RawCookie {
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
}

type CookieWriter = {
  setCookie?: (...cookies: unknown[]) => Promise<void>;
  defaultBrowserContext?: () => { setCookie?: (...cookies: unknown[]) => Promise<void> } | undefined;
};

type CookieReader = {
  cookies?: () => Promise<RawCookie[]>;
  defaultBrowserContext?: () => { cookies?: () => Promise<RawCookie[]> } | undefined;
};

function toRawCookie(c: CookieData): Record<string, unknown> {
  // CookieData は name / value / domain が必須
  const out: Record<string, unknown> = {
    name: c.name,
    value: c.value,
    domain: c.domain.startsWith('.') ? c.domain : `.${c.domain}`,
    path: c.path,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
  };
  if (c.sameSite) out.sameSite = c.sameSite;
  if (c.expires != null) out.expires = c.expires;
  return out;
}

function sameSiteLabel(v: unknown): CookieData['sameSite'] {
  if (v === 'Strict' || v === 'strict') return 'Strict';
  if (v === 'None' || v === 'no_restriction') return 'None';
  if (v === 'Lax' || v === 'lax') return 'Lax';
  return undefined;
}

function fromRawCookie(c: RawCookie): CookieData {
  return {
    name: c.name ?? '',
    value: c.value ?? '',
    domain: (c.domain ?? 'note.com').replace(/^\./, ''),
    path: c.path ?? '/',
    // 読み出し側の Cookie は expires: -1 がセッションクッキーを意味する
    expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : null,
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
    sameSite: sameSiteLabel(c.sameSite),
  };
}

/** ブラウザにクッキーを設定する (Browser.setCookie → BrowserContext.setCookie の順でフォールバック) */
export async function setCookies(browser: Browser, cookies: CookieData[]): Promise<void> {
  const prepared = cookies.filter((c) => c.name && c.value).map(toRawCookie);
  if (!prepared.length) return;
  const b = browser as unknown as CookieWriter;

  if (typeof b.setCookie === 'function') {
    await b.setCookie(...prepared);
    return;
  }
  const ctx = b.defaultBrowserContext?.();
  if (ctx && typeof ctx.setCookie === 'function') {
    await ctx.setCookie(...prepared);
    return;
  }
  throw new Error('クッキー設定APIが見つかりません (@cloudflare/puppeteer のバージョンを確認してください)');
}

/** ブラウザから note.com のクッキーを読み出す */
export async function getCookies(browser: Browser): Promise<CookieData[]> {
  const b = browser as unknown as CookieReader;
  let raw: RawCookie[] = [];
  if (typeof b.cookies === 'function') {
    raw = await b.cookies();
  } else {
    const ctx = b.defaultBrowserContext?.();
    if (ctx && typeof ctx.cookies === 'function') raw = await ctx.cookies();
  }
  return raw
    .filter((c) => c.name && c.value && (c.domain ?? '').includes('note.com'))
    .map(fromRawCookie);
}

// ---------------------------------------------------------------------------
// ログイン
// ---------------------------------------------------------------------------

/** 拡張機能からPOSTされたセッショントークン (_note_session_v5) をクッキーとして注入する */
export async function injectTokenCookie(browser: Browser, env: Env, token: TokenRecord): Promise<void> {
  const name = noteCookieName(env);
  const posted = token.cookies.find((c) => c.name === name);
  const cookie: CookieData =
    posted ?? {
      name,
      value: token.value,
      domain: 'note.com',
      path: '/',
      expires: token.expiresAt != null ? Math.floor(token.expiresAt / 1000) : null,
      secure: true,
      httpOnly: true,
    };
  await setCookies(browser, [cookie]);
}

/**
 * 開いている note ページでログイン済みかを判定する。
 * note の内部API GET /api/v2/current_user を同一オリジンで呼び、
 * 200=ログイン済み / 401=未ログイン で判定する (調査結果: docs/note-api-research.md)。
 */
export async function detectLogin(page: Page): Promise<boolean> {
  const status = await page.evaluate((): Promise<number> =>
    fetch('/api/v2/current_user', { credentials: 'include' })
      .then((r) => r.status)
      .catch(() => 0),
  );
  return status === 200;
}

// ---------------------------------------------------------------------------
// いいね
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ページ内でいいね(スキ)ボタンを探す。
 * note の記事ページは Next.js (RSC) で、スキUIはハートSVGを円形ボタンで囲んだもので、
 * aria-label や border-text-like クラスで特定する (テキストは hydration 後に変わる可能性
 * があるため複数戦略を併用)。
 * 注意: この関数は page.evaluateHandle に直接渡されるため、モジュールスコープを参照しないこと。
 */
function findLikeButtonDom(): Element | null {
  const norm = (s: string | null): string => (s ?? '').trim().replace(/\s+/g, ' ');
  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const clickable = (el: Element | null): Element | null => {
    if (!el) return null;
    // React のハンドラが親の button 等に付いている場合に備えて祖先へ辿る
    return el.closest('button, a, [role="button"]') ?? el;
  };

  const cands: Array<{ el: Element; score: number }> = [];

  // 1) aria-label で特定 (「スキ」「いいね」)
  for (const el of Array.from(document.querySelectorAll('[aria-label]'))) {
    const label = norm(el.getAttribute('aria-label'));
    if (!/^(スキ|いいね)/.test(label)) continue;
    const target = clickable(el);
    if (target && visible(target)) cands.push({ el: target, score: 10 });
  }
  // 2) ハートSVGの aria-label から特定
  for (const el of Array.from(document.querySelectorAll('svg[aria-label]'))) {
    const label = norm(el.getAttribute('aria-label'));
    if (!/^(スキ|いいね)/.test(label)) continue;
    const target = clickable(el.parentElement) ?? clickable(el.closest('footer'));
    if (target && visible(target)) cands.push({ el: target, score: 8 });
  }
  // 3) note のスキ円ボタン (border-text-like クラスを持つ装飾span)
  for (const el of Array.from(document.querySelectorAll('[class*="border-text-like"]'))) {
    const target = clickable(el);
    if (target && visible(target)) cands.push({ el: target, score: 6 });
  }
  // 4) テキストベース (「いいね」「スキ」で始まるテキストのボタン)
  for (const el of Array.from(document.querySelectorAll('button, a, [role="button"]'))) {
    const text = norm(el.textContent);
    if (!/^(いいね|スキ)/.test(text)) continue;
    if (!visible(el)) continue;
    const cls = typeof el.className === 'string' ? el.className : '';
    let score = 2;
    if (/like/i.test(cls)) score += 2;
    if (el.closest('footer')) score += 1;
    cands.push({ el, score });
  }

  if (!cands.length) return null;
  // 安定ソートなので同点ならDOM順 = 記事本体がコメント欄より前
  cands.sort((a, b) => b.score - a.score);
  return cands[0].el;
}

async function findLikeButton(page: Page, timeoutMs: number): Promise<ElementHandle<Element> | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // ページ内関数は直接渡す (モジュールスコープを参照するクロージャは直列化できない)
    const handle = await page.evaluateHandle(findLikeButtonDom);
    const el = handle.asElement();
    if (el) return el as ElementHandle<Element>;
    await handle.dispose();
    if (Date.now() >= deadline) return null;
    await sleep(500);
  }
}

interface NoteApiInfo {
  ok: boolean;
  isLiked: boolean | null;
  likeCount: number | null;
}

/** 同一オリジンで note API を呼び、現在の is_liked / like_count を取得する */
async function fetchNoteInfo(page: Page, key: string): Promise<NoteApiInfo> {
  const raw = await page.evaluate((k: string): Promise<string> => {
    // ヘッダーは最小限に保つ (調査: Accept等の付与で接続を切られる報告あり)
    return fetch('/api/v3/notes/' + k, { credentials: 'include' })
      .then((r) =>
        r
          .text()
          .then((t) => JSON.stringify({ ok: r.ok, status: r.status, body: t }))
          .catch(() => JSON.stringify({ ok: false, status: r.status, body: '' })),
      )
      .catch(() => JSON.stringify({ ok: false, status: 0, body: '' }));
  }, key);
  const parsed = JSON.parse(raw) as { ok: boolean; status: number; body: string };
  if (!parsed.ok || !parsed.body) return { ok: false, isLiked: null, likeCount: null };
  try {
    const obj = JSON.parse(parsed.body) as {
      data?: { is_liked?: boolean; like_count?: number };
      is_liked?: boolean;
      like_count?: number;
    };
    return {
      ok: true,
      isLiked: obj.data?.is_liked ?? obj.is_liked ?? null,
      likeCount: obj.data?.like_count ?? obj.like_count ?? null,
    };
  } catch {
    return { ok: false, isLiked: null, likeCount: null };
  }
}

interface LikeState {
  liked: boolean | null;
  source: string;
  count: number | null;
}

async function readLikeState(page: Page, handle: ElementHandle<Element>): Promise<LikeState> {
  // evaluate の戻り値はプリミティブに制限される可能性があるため JSON 文字列で受け渡す
  const raw = await page.evaluate((el: Element): string => {
    const norm = (s: string | null): string => (s ?? '').trim().replace(/\s+/g, ' ');
    const text = norm(el.textContent);
    const m = text.match(/([\d,]+)/);
    const count = m ? Number(m[1].replace(/,/g, '')) : null;
    const cls = typeof el.className === 'string' ? el.className : '';
    const ariaPressed = el.getAttribute('aria-pressed');
    const ariaLabel = norm(el.getAttribute('aria-label'));
    let liked: boolean | null = null;
    let source = `text="${text}"`;
    if (ariaPressed === 'true') {
      liked = true;
      source = 'aria-pressed=true';
    } else if (/取り消す|解除/.test(ariaLabel)) {
      liked = true;
      source = `aria-label="${ariaLabel}"`;
    } else if (/(^|[\s_-])is?-?liked([\s_-]|$)/i.test(cls)) {
      liked = true;
      source = 'class(liked)';
    } else if (ariaPressed === 'false') {
      liked = false;
      source = 'aria-pressed=false';
    }
    return JSON.stringify({ liked, source, count });
  }, handle);
  return JSON.parse(raw) as LikeState;
}

async function clickLikeButton(page: Page, handle: ElementHandle<Element>): Promise<void> {
  try {
    await handle.click({ delay: 60 });
  } catch {
    // オーバーレイ等に阻まれる場合は DOM クリックへフォールバック
    await page.evaluate((el: Element) => (el as HTMLElement).click(), handle);
  }
}

async function hasLoginModal(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], dialog, [class*="modal" i]'));
    return dialogs.some((d) => /ログイン|新規登録|サインイン/.test(d.textContent ?? ''));
  });
}

/** 開いている note 記事ページでいいねを実行する */
export async function performLike(page: Page): Promise<LikeOutcome> {
  const key = noteKeyFromUrl(page.url());

  // API でいいね済みか確認 (二重いいね・誤解除を防ぐため必ず押下前に判定する)
  const infoBefore = key ? await fetchNoteInfo(page, key) : null;
  if (infoBefore?.isLiked === true) {
    return { outcome: 'already-liked', detail: 'API: is_liked=true' };
  }

  const beforeHandle = await findLikeButton(page, 30_000);
  if (!beforeHandle) throw new Error('いいね(スキ)ボタンが見つかりませんでした');

  // DOM側の状態も念のため確認 (API判定不能時のフォールバック)
  const beforeDom = await readLikeState(page, beforeHandle);
  if (beforeDom.liked === true) {
    return { outcome: 'already-liked', detail: `押下前からいいね済み (${beforeDom.source})` };
  }

  await clickLikeButton(page, beforeHandle);
  await sleep(1_800);

  // 1) API で成否を確定検証
  if (key) {
    const infoAfter = await fetchNoteInfo(page, key);
    if (infoAfter.isLiked === true) {
      return { outcome: 'liked', detail: 'API: is_liked=true を確認' };
    }
    // カウントは増えたのに is_liked が立たない = 匿名スキ扱い (ログインセッション失効)
    if (
      infoAfter.likeCount != null &&
      infoBefore?.likeCount != null &&
      infoAfter.likeCount > infoBefore.likeCount
    ) {
      throw new LoginError('いいねが匿名扱いになりました (ログインセッションが失効しています)');
    }
  }

  // 2) DOM シグナルで検証 (APIが使えない場合のフォールバック)
  const afterHandle = await findLikeButton(page, 15_000);
  const afterDom = afterHandle ? await readLikeState(page, afterHandle) : null;

  if (afterDom?.liked === true) {
    return { outcome: 'liked', detail: afterDom.source };
  }
  if (beforeDom.count != null && afterDom?.count != null) {
    if (afterDom.count > beforeDom.count) {
      return { outcome: 'liked', detail: `いいね数が ${beforeDom.count} → ${afterDom.count} に増加` };
    }
    if (afterDom.count < beforeDom.count) {
      // 押下前からいいね済みだった場合、誤って取り消しているので元に戻す
      if (afterHandle) await clickLikeButton(page, afterHandle);
      return { outcome: 'already-liked', detail: '押下前にいいね済みだったため取り消し→再いいねで元に戻しました' };
    }
  }
  if (await hasLoginModal(page)) {
    throw new LoginError('いいね押下時にログインモーダルが表示されました (未ログイン/ログイン失効)');
  }
  return { outcome: 'clicked-unverified', detail: 'クリックを実行しましたが状態変化を確認できませんでした' };
}
