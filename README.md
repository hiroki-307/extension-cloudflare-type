# extension-cloudflare-type

Cloudflare を利用した拡張機能開発用のワークスペースです。

## 開発方針

- `main` は常にビルド可能な状態を保ちます。
- 機能追加や修正は、`main` から作業用ブランチとワークツリーを作成して進めます。
- 作業後はブランチを push し、GitHub 上で Pull Request を作成します。

## ワークツリーの作成例

```powershell
git switch main
git pull --ff-only
git worktree add ../extension-cloudflare-type-<task> -b feature/<task>
```

Orca 管理下では、Orca のワークツリー作成機能からも作成できます。

## 初期設定

プロジェクトの実装開始時に、パッケージマネージャーと Cloudflare の設定を追加してください。

---

# note-auto-like

note の記事URLを受け取ると、**Cloudflare Queues** を経由して **Cloudflare Browser Rendering (Browser Run)** が実際にページを開き、いいねボタンを自動で押すサービス。Chrome拡張機能が note のクッキー(ログインセッション `_note_session_v5` 等)を15分ごとに Workers へ POST することで、ログイン状態を自動維持します。

> **注意**: 当初要件の「note_glq_token」というクッキーは note.com に実在しませんでした。調査の結果、
> ログインセッションの本体は `_note_session_v5` です(詳細は下の「非公開API検証結果」と `docs/note-api-research.md`)。
> 拡張機能は note.com のクッキーをすべて送信するため、特に設定なしに対応します。

## アーキテクチャ

```
[Chrome拡張機能]                        [Workers (producer)]
  note.com のクッキーを読み込み、          POST / {url}
  15分に1度 POST /token  ──────────────▶  ・URL検証・ジョブID発行
       (_note_session_v5 等)              ・KVにジョブ状況を記録
                                          ・queue へ投入 ──┐
                                                            ▼
                                    Cloudflare Queues (note-auto-like-queue)
                                                            │
                                            max_concurrency=1 / max_batch_size=1
                                            (同時実行を防止)
                                                            ▼
                                          [Workers (consumer)]
                                            1. KVのセッショントークンを確認
                                               └─ 期限切れならログインせず skipped
                                            2. 前回保存のセッションクッキーを復元
                                               (一度ログインすれば以降のログインは不要)
                                            3. 未ログインなら _note_session_v5 を
                                               クッキーに書き込んで再読み込み → ログイン
                                            4. Browser Rendering でいいねボタンを押す
                                            5. セッションクッキーをKVに保存
```

## 構成

| パス | 内容 |
|---|---|
| `src/index.ts` | Workers 本体。`POST / {url}` を受け取り queue に積む。`POST /token`(拡張機能用)、`GET /status/:id`、`GET /health` |
| `src/consumer.ts` | Queues の consumer。max_concurrency=1 で1件ずつ処理 |
| `src/browser.ts` | Browser Rendering 操作 (クッキー注入・ログイン判定・いいねボタン押下) |
| `src/note-api.ts` | 非公開APIによるいいね (LIKE_METHOD=api 時) |
| `src/note.ts` | note のURL検証・記事キー抽出、KV保存 (トークン/セッション/ジョブ状況) |
| `src/types.ts` | 型定義 |
| `extension/` | Chrome拡張機能 (15分ごとに note クッキーを POST) |
| `wrangler.jsonc` | Workers / Queues / KV / Browser Run の設定 |

## API

| メソッド/パス | 説明 |
|---|---|
| `POST /` または `POST /like` | `{ "url": "https://note.com/<user>/n/<id>" }` を受け取りジョブ化 → `202 {jobId, statusUrl}` (`LIKE_API_KEY` 設定時は `X-API-Key` ヘッダー必須) |
| `POST /token` | 拡張機能が15分ごとに呼ぶ。`{ cookies: [...] }` をKVに保存 (`X-Extension-Secret` 必須) |
| `GET /status/:jobId` | ジョブ状況 (`queued/processing/done/skipped/failed` + 理由・結果) |
| `GET /health` | トークンの有無・有効期限の確認 |

## セットアップ

```powershell
# 1. 依存インストール
npm install

# 2. Cloudflare ログイン
npx wrangler login

# 3. キュー作成
npm run setup:queue

# 4. KVネームスペース作成 → 出力された id を wrangler.jsonc の
#    kv_namespaces[0].id に貼り付ける
npm run setup:kv

# 5. シークレット設定
npx wrangler secret put EXTENSION_SECRET   # 拡張機能との共有シークレット
npx wrangler secret put LIKE_API_KEY        # (任意) /like 呼び出しの保護

# 6. デプロイ
npm run deploy
```

デプロイ後、Chrome拡張機能をセットアップします (手順は `extension/README.md`)。

## 使い方

```powershell
curl -X POST "https://note-auto-like.<account>.workers.dev/like" `
  -H "content-type: application/json" `
  -d '{\"url\":\"https://note.com/<user>/n/<id>\"}'

# → {"jobId":"...","status":"queued","statusUrl":"/status/<jobId>"}

curl "https://note-auto-like.<account>.workers.dev/status/<jobId>"
```

## ログインとトークンの仕組み

- Chrome拡張機能が note.com のクッキーをすべて読み込み、**15分に1度** `POST /token` でWorkersへ送信する
- Workers はログインセッションクッキー (`_note_session_v5`, 環境変数 `NOTE_COOKIE_NAME` で変更可) の値と有効期限を KV に保存する
- consumer はジョブ処理時に最新のセッショントークンを確認する:
  - **有効期限が切れている → ログイン作業を行わず、ジョブを `skipped` にする**
  - 有効な場合のみ、必要に応じてクッキーに `_note_session_v5` を書き込んでページを再読み込みしてログインする
- ログイン判定は note の内部API `GET /api/v2/current_user` (200=ログイン済み, 401=未ログイン) で確実に行う
- note は一度ログインすればクッキーが有効な間はログインし直す必要がないため、
  ログイン後のセッションクッキーを KV に保存し、次のジョブからはそれを復元して
  **ログイン処理は最小限**に抑える

## 非公開API検証結果 (サブエージェント調査)

要件の「非公開APIでいいねできるか」の検証をサブエージェントが実施しました。**結論: 可能** (詳細レポート: `docs/note-api-research.md`)。

- いいねAPI: `POST https://note.com/api/v3/notes/{key}/likes` → **201** (解除は `DELETE` → 204)
- 認証: `Cookie: _note_session_v5=<value>` のみで足りる
- **`X-Requested-With: XMLHttpRequest` ヘッダーが必須** (欠落時はWAFが422)
- いいね済み判定: `GET /api/v3/notes/{key}` の `data.is_liked` (ログインクッキー必須)
- ログイン判定: `GET /api/v2/current_user` (未ログインは401)
- 注意: `note_glq_token` というクッキーは実在せず、ログインセッションは `_note_session_v5`。
  「クッキー1つでログイン成立」の説自体は正しいことが確認済み
- 未ログインでもクリックすると「匿名スキ」扱いでカウントに加算されるため、
  本サービスは必ずログインを確認してからボタンを押す

この結果を反映し、`LIKE_METHOD=api` を設定すると Browser Rendering を使わず
APIだけでいいねするモードも選べます (失敗時は自動でブラウザ方式にフォールバック)。
デフォルトは要件どおり Browser Rendering でボタンを押す `browser` モードです。

## ローカル開発

```powershell
npm run dev
```

`wrangler dev` はローカルモードで **マシンの Chrome** を使って Browser Run バインディングを動かし、Queues もローカルでシミュレートされる (公式 Known Issue: consumer concurrency のみローカル非対応)。Cloudflare 側のリモートブラウザで試す場合は `wrangler.jsonc` の `browser` バインディングに `"remote": true` を追加。

## 注意事項

- **Browser Run は Free プランでも利用可能だが、ブラウザ利用時間は10分/日**。継続利用には Workers Paid 推奨 (月10時間込み、超過 $0.09/時)
- Queues のメッセージ保持は Free プランで24時間
- consumer は1ジョブずつ直列処理 (`max_concurrency=1`, `max_batch_size=1`) のため、ジョブが溜まると順番に処理される
- いいね済みの記事に再実行した場合は `already-liked` として完了扱い (二重いいね・解除は行わないよう状態を確認してからクリックする)

