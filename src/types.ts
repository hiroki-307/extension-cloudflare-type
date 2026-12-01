/** queue に積むジョブ本文 */
export interface LikeJobBody {
  jobId: string;
  /** いいね対象の note 記事URL (https://note.com/<user>/n/<id>) */
  url: string;
  enqueuedAt: number;
}

/** 拡張機能からPOSTされたクッキーの正規化形式 */
export interface CookieData {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** unix秒。null = 期限のないセッションクッキー */
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** 拡張機能から受信した最新トークン (KV: note:token) */
export interface TokenRecord {
  /** 対象クッキー名 (デフォルト: _note_session_v5) */
  cookieName: string;
  value: string;
  /** ms epoch。null = 期限不明 */
  expiresAt: number | null;
  updatedAt: number;
  /** 拡張機能から投稿されたクッキー一式 */
  cookies: CookieData[];
}

/** ログイン済みブラウザセッションのクッキー (KV: note:session) — ログイン処理の最小化用 */
export interface SessionRecord {
  cookies: CookieData[];
  savedAt: number;
}

export type JobStatus = 'queued' | 'processing' | 'done' | 'skipped' | 'failed';

export interface JobRecord {
  id: string;
  url: string;
  status: JobStatus;
  /** skipped / failed の理由 */
  reason?: string;
  /** done の結果 (liked / already-liked / clicked-unverified) */
  result?: string;
  detail?: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
}

export interface Env {
  /** Cloudflare Queues (producer) */
  LIKE_QUEUE: Queue<LikeJobBody>;
  /** Workers KV (トークン・セッション・ジョブ状況) */
  KV: KVNamespace;
  /** Cloudflare Browser Rendering バインディング */
  BROWSER: Fetcher;
  /** ログインに使う note のセッショントークンが入るクッキー名 (default: _note_session_v5) */
  NOTE_COOKIE_NAME?: string;
  /** いいね実行方法: 'browser' (default, Browser Renderingでボタンを押す) | 'api' (非公開APIを直接呼ぶ) */
  LIKE_METHOD?: string;
  /** POST /like を保護するAPIキー (設定した場合のみ必須) */
  LIKE_API_KEY?: string;
  /** 拡張機能からの /token POSTを保護する共有シークレット (必須) */
  EXTENSION_SECRET?: string;
}
