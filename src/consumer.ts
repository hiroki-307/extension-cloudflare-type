import puppeteer from '@cloudflare/puppeteer';
import type { Env, LikeJobBody } from './types';
import {
  deleteSession,
  getLatestToken,
  getSession,
  noteCookieName,
  saveSession,
  tokenIsExpired,
  updateJob,
} from './note';
import { detectLogin, getCookies, injectTokenCookie, LoginError, performLike, setCookies } from './browser';
import { likeViaApi } from './note-api';

/** この試行回数を超えたら再試行せず失敗で確定させる */
const MAX_ATTEMPTS = 3;
/** 1ジョブあたりの処理上限 */
const JOB_TIMEOUT_MS = 240_000;

/**
 * Cloudflare Queues の consumer。
 * wrangler.jsonc で max_concurrency=1 / max_batch_size=1 にしているため、
 * Browser Rendering が同時使用されることはない。
 */
export async function handleQueue(batch: MessageBatch<LikeJobBody>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    try {
      await updateJob(env, body.jobId, { status: 'processing', attempts: message.attempts });
      await withTimeout(processLikeJob(env, body), JOB_TIMEOUT_MS, 'ジョブがタイムアウトしました');
      message.ack();
    } catch (err) {
      const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(`[consumer] jobId=${body?.jobId} attempt=${message.attempts} failed: ${reason}`);

      if (err instanceof LoginError || message.attempts >= MAX_ATTEMPTS) {
        // ログイン失効は再試行しても同じ結果になるため打ち切り。
        // 失効したセッションを消して次回は新しいトークンでログインし直す。
        if (err instanceof LoginError) await deleteSession(env).catch(() => {});
        await updateJob(env, body.jobId, { status: 'failed', reason }).catch(() => {});
        message.ack();
      } else {
        await updateJob(env, body.jobId, {
          status: 'queued',
          reason: `再試行待ち: ${reason}`,
        }).catch(() => {});
        // バックオフしつつ再試行
        message.retry({ delaySeconds: Math.min(60 * message.attempts, 300) });
      }
    }
  }
}

async function processLikeJob(env: Env, job: LikeJobBody): Promise<void> {
  // 1) トークンゲート: 最新のセッショントークンが期限切れ/未投稿ならログイン作業は行わない
  const token = await getLatestToken(env);
  if (!token) {
    await updateJob(env, job.jobId, {
      status: 'skipped',
      reason: `${noteCookieName(env)} が未投稿のためログインできません`,
    });
    return;
  }
  if (tokenIsExpired(token)) {
    await updateJob(env, job.jobId, {
      status: 'skipped',
      reason: `${noteCookieName(env)} の有効期限切れ (${new Date(
        token.expiresAt as number,
      ).toISOString()}) — ログイン作業を中断しました`,
    });
    return;
  }

  // 2) LIKE_METHOD=api の場合は非公開APIを直接呼ぶ (検証済み仕様: docs/note-api-research.md)。
  //    失敗時はブラウザ方式へフォールバックする。
  if (env.LIKE_METHOD === 'api') {
    try {
      const result = await likeViaApi(env, job.url, token);
      await updateJob(env, job.jobId, {
        status: 'done',
        result: result.outcome,
        detail: result.detail,
      });
      return;
    } catch (err) {
      // セッション自体が無効な場合、ブラウザで同じクッキーを注入しても結果は同じため打ち切り
      if (err instanceof LoginError) throw err;
      console.warn('[consumer] API方式に失敗、ブラウザ方式へフォールバック:', err);
    }
  }

  // 3) Browser Rendering で処理 (max_concurrency=1 なので同時実行されない)
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });

    // 4) 前回保存したセッションクッキーを復元する。
    //    note は一度ログインすればクッキーが有効な間はログインし直す必要がないため、
    //    これによりログイン処理は最小限になる。
    const session = await getSession(env);
    if (session?.cookies?.length) {
      await setCookies(browser, session.cookies).catch((e) => console.warn('セッション復元に失敗:', e));
    }

    // 5) 記事ページを開く
    await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // 6) 未ログインなら、拡張機能からPOSTされたセッショントークンをクッキーに
    //    書き込んで再読み込みする (これでログインが完了する)
    let injected = false;
    if (!(await detectLogin(page))) {
      await injectTokenCookie(browser, env, token);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
      injected = true;
    }

    // 7) いいねボタンを押す (ログイン失効検出時は再ログインして1回だけリトライ)
    let result;
    try {
      result = await performLike(page);
    } catch (err) {
      if (err instanceof LoginError && !injected) {
        await injectTokenCookie(browser, env, token);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
        result = await performLike(page);
      } else {
        throw err;
      }
    }

    // 8) ログイン済みセッションのクッキーを保存して次回以降のログイン作業を省く
    const cookies = await getCookies(browser);
    if (cookies.length) await saveSession(env, { cookies, savedAt: Date.now() });

    await updateJob(env, job.jobId, {
      status: 'done',
      result: result.outcome,
      detail: `${result.detail ?? ''}${
        injected ? ' (セッショントークンを注入してログイン)' : ' (保存済みセッションでログイン維持)'
      }`,
    });
  } finally {
    await browser.close().catch(() => {});
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
