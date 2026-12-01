# note.com 非公式WebAPI・ログインクッキー調査レポート

調査日: 2026-12-01 (JST)
調査者: Webリサーチ担当サブエージェント (noteアカウントなし・認証なしで検証)
目的: note記事への自動「スキ(いいね)」Cloudflare Workersサービスの実装に必要な内部API仕様の確定

凡例:
- 【実測】= 本調査中に実際のHTTPリクエストで確認した事実 (2026-12-01時点)
- 【出典】= 公開記事・GitHubリポジトリ等の二次確認 (URL付き)
- 【推測】= 証拠に基づくが直接検証できていない事項

---

## 0. エグゼクティブサマリー

1. **ログインクッキーは `note_glq_token` ではない。正しくは `_note_session_v5`**。`note_glq_token` という名前はどこにも存在せず、`note_gql_auth_token`(GraphQL用の30分JWT)の言い間違い・記憶混同と思われる。
2. **いいねAPIは `POST /api/v3/notes/{key}/likes`** (スキ解除は `DELETE`)。クッキー認証で足りる。**`X-Requested-With: XMLHttpRequest` ヘッダーが必須** (無いとWAF/ミドルウェアが422で拒否)。
3. **未ログインでも記事へのスキは可能** (note公式仕様, 2018-07-05〜)。匿名セッションに紐付く「匿名スキ」として like_count に加算される。
4. **ログイン判定は `GET /api/v2/current_user`**。未ログイン→401 `{"data":"認証に失敗しました"}`【実測】。軽量かつ最も確実。
5. いいね済み判定は `GET /api/v3/notes/{key}` の `is_liked` フィールド (ログインユーザー視点)。
6. DOMはNext.js (App Router/RSC)。いいねUIは `<span class="... border-2 border-text-like ...">` 内のハートSVGで、SSR HTMLにはネイティブ`<button>`は存在しない。

---

## 1. ログインクッキー (調査項目1)

### 1-1. クッキー名の確定

| クッキー名 | 役割 | 根拠 |
|---|---|---|
| `_note_session_v5` | **ログインセッション本体**。これ1つでAPI認証が成立 | 【実測】複数回のSet-Cookie観測 + 【出典】複数の独立した記事・リポジトリ (下記) |
| `XSRF-TOKEN` | CSRFトークン用クッキー (JS読み取り可)。クライアントは `X-XSRF-TOKEN` ヘッダーとして送り返す | 【出典】goodnasubi/note-mcp, airdoro |
| `note_gql_auth_token` | graphql.note.com 専用の短命JWT (**exp-iat ≒ 30分**)。ダッシュボード統計等のGraphQLクエリ用。REST APIには不要 | 【実測】`POST /api/v3/graphql/auth` を無認証で叩くと201 + このJWTが発行された + 【出典】Marie 2026 |
| `fp_editor` / `vid_editor` / `vid_note` | エディタUI(editor.note.com)自動化に必要だった補助クッキー | 【出典】airdoro |
| `note_email_last_login` | **存在は確認できず** (要出典) | 検索で情報なし |

`note_glq_token` は websearch/GitHub検索で一切ヒットせず、note.com に実在しない名称と判定。`note_gql_auth_token` の変形と思われる。**「このクッキー1つでログイン済みになる」という説の前提が誤りで、正しいクッキー名は `_note_session_v5`**。

### 1-2. `_note_session_v5` の属性 【実測】

note.com のAPIレスポンスの Set-Cookie を直接観測:

```
Set-Cookie: _note_session_v5=<32桁hex>; domain=note.com; path=/; expires=<発行+24時間>; secure; HttpOnly
```

- **Secure + HttpOnly 両方とも付与される**【実測】
- 値は32桁のhex文字列【実測】
- 匿名セッションとして発行された場合は **expires=発行から約24時間**【実測】
- ログイン済みセッションの有効期限は **数か月程度** (定期的なログインなしで継続使用を確認したとの報告)【出典: Marie 2026】。ログアウトで即無効化、パスワード変更でも無効化【出典: amepress FAQ】

### 1-3. 「クッキー1つで認証される」ことの裏付け

- 【出典: ekusie0627 (2026-10-13)】https://note.com/ekusie0627/n/ne3c6f55d44d2 — 「ブラウザからcookieを丸ごとコピーすると9個ほど付いてきますが、**効いているのは `_note_session_v5` の1つだけ**でした。1つずつ外して試して分かりました」
- 【出典: TaisukeAndo/note-mcp】https://github.com/TaisukeAndo/note-mcp — DevTools (Application→Cookies→note.com) から `_note_session_v5` の値をコピーするだけで、下書き作成APIが認証通過
- 【出典: satokenx】https://note.com/satokenx/n/n8427a09deec0 — 「認証はセッションCookieで行われていた。`_note_session_v5` というCookieの値をrequestに含めればOK」
- 【出典: stak22 (Zenn, 2025-12)】https://zenn.dev/stak22/articles/8f1b4925f556d4 — `curl 'note.com/api/v1/stats/pv...' -H 'Cookie: _note_session_v5=xxxx'` で自分のPV統計が取得できる
- 【出典: amepress】https://amepress.client.jp/note-api-login.html — 「認証確認は `/api/v2/current_user` で行う」

### 1-4. クッキーの取得経路 (ログインAPIは塞がれている)

- ログインAPI `POST /api/v1/sessions/sign_in` は **2026年5月下旬から payload に reCAPTCHA v3 トークン (`g_recaptcha_response`) が必須化**され、サーバサイド/CLIからのプログラムログインは事実上不可能【出典: Marie 2026 (2026-05-22追記)】
- 【実測】無認証・reCAPTCHAなしで `POST /api/v1/sessions/sign_in` (`{"login":"test@example.invalid","password":"test123",...}`) を叩くと → **HTTP 201** で `{"error":{"code":"auth","message":"メールアドレスおよびパスワードをご確認ください"}}`。**2xxが返るがSet-Cookieは発行されない**「成功に見える失敗」であることを直接確認
- したがって現実的な取得方法は「**普段使いのブラウザでログイン → DevToolsで `_note_session_v5` の値をコピー**」のみ【出典: Marie, amepress, TaisukeAndo/note-mcp】

### 1-5. ブラウザへのクッキー注入について (調査項目1末尾の説)

- `_note_session_v5` は **HttpOnly** だが、これは `document.cookie` からの「読み取り」を防ぐ属性で、DevToolsや拡張機能からの「設定」は可能。サーバ側セッション方式のため、**クッキーをブラウザに設定してページを再読み込みすればログイン済み状態でSSRされる**という説は仕組み上正しいと判断【推測(高確度): サーバ側セッション + 全MCPツールがstorageState/クッキー注入でログイン状態を再現している実績から】
- 【出典: Go-555/note-post-mcp PR#1】https://github.com/Go-555/note-post-mcp/pull/1 — Playwrightの `storageState` (クッキー一式を含むnote-state.json) でログイン済みブラウザコンテキストを再現し内部APIを叩く実績
- Cloudflare Workers実装ではブラウザは不要。クッキー値をヘッダーに付けるだけでよい (後述)

---

## 2. ログイン状態判定 (調査項目2)

### 推奨: `GET https://note.com/api/v2/current_user`

| 状態 | レスポンス 【実測】 |
|---|---|
| 未ログイン (クッキーなし) | **401** `{"data":"認証に失敗しました"}` (content-type: application/json; charset=utf-8) |
| 未ログイン (匿名セッションCookieあり) | 同じく **401** (匿名セッションはログインとみなされない) |
| ログイン済み | **200** + `data` にユーザー情報 (nickname, urlname, key 等)【出典: Marie, amepress】 |

- 変種 `GET /api/v2/current_user/email` はemailを含む詳細を返す【出典: Marie】。未ログインでは同じく401【実測】
- **注意**: `GET /api/v1/stats/pv` は未ログインでも **HTTP 200** で body に `not_login` とだけ書かれて返る (エラーにならない)【出典: ekusie0627】。**ステータスコードだけでの判定は危険**なので `current_user` を使うこと
- GraphQL (`graphql.note.com`) の `viewer` は `_note_session_v5` クッキーだけでは `NotLoggedInViewer` (匿名) にフォールバックする (エラーにならない silent failure)。`POST /api/v3/graphql/auth` で30分JWTをもらって `Authorization: Bearer` で送る必要がある【出典: Marie 2026】【実測: 無認証でも201+JWT発行されることを確認】。**いいね機能にはGraphQLは不要**

---

## 3. いいね(スキ)API (調査項目3)

### 3-1. エンドポイント確定

| 操作 | メソッド・パス | 根拠 |
|---|---|---|
| スキを付ける | `POST https://note.com/api/v3/notes/{key}/likes` | 【出典: ego_station 2024, Marie 2026, fuji1080 2025】+【実測でカウント増加を確認】 |
| スキを外す | `DELETE https://note.com/api/v3/notes/{key}/likes` | 同上 +【実測204で解除確認】 |
| スキ一覧 | `GET https://note.com/api/v3/notes/{key}/likes` | 同上 +【実測200でユーザー一覧 (created_at, user{nickname,urlname,...}) を確認】 |

`{key}` は `n` 始まり12桁hex (例: `n6a10366298b0`)。

### 3-2. 実測プロトコル詳細 (2026-12-01)

**成功時 (セッションクッキーあり):**
```
POST /api/v3/notes/n6a10366298b0/likes
Cookie: _note_session_v5=<32hex>
X-Requested-With: XMLHttpRequest      ← 必須
Content-Type: application/json
User-Agent: <ブラウザ相当のUA>
(Origin: https://note.com / Referer: 記事URL — 無くても通ることを実測済み)
Body: {}

→ 201 Created
{"data":{"extra_fields":{"reaction_text":"スキ🫶","reaction_image_url":"https://assets.st-note.com/...gif"}}}
```
- レスポンスの `reaction_text` はランダムなお祝い文言 (「スキ🫶」「スキの魔法❣️」等)【実測】
- 匿名セッションでスキを付けた場合、**`like_count` も `anonymous_like_count` も両方+1** (公開のスキ数表示に匿名スキが含まれる)【実測】
- 解除: `DELETE` 同URL (同じヘッダー) → **204 No Content**、カウントは元に戻る【実測】

**WAF/ミドルウェアのゲート (422):**
- `X-Requested-With: XMLHttpRequest` が無いと **422** `{"status":422,"error":"Unprocessable Entity"}` が返る【実測】
- Origin/Refererが無くても X-Requested-With があれば 201 になる【実測】→ **必須ヘッダーは X-Requested-With のみ**
- `Content-Type: text/plain` では422【実測】

**クッキーなしPOSTの特異挙動 (重要):**
- **Cookieヘッダーを一切送らずにPOSTすると、201 + 新規匿名セッションのSet-Cookie + お祝いJSON が返ってくるが、スキは永続化されない**【実測】
  - like_count/anonymous_like_count 不変、発行されたセッションで `is_liked=false`、そのセッションでの `DELETE` は 404 `{"error":{"message":"記事が見つかりません","type":"not_found"}}`
  - → **スキの永続化には「リクエスト時に既存セッションCookieを送る」ことが必要**

**コメント系との対比:**
- `POST /api/v3/notes/{key}/note_comments` (未ログイン) → **401** `{"error":{"message":"認証に失敗しました","type":"require_login"}}`【実測】。コメントにはログイン必須
- コメントの書込系 (POST/PUT/DELETE) には `X-Note-Client-Code` (64hex) ヘッダーが必須だが、**スキには不要**【出典: Marie 2026】

### 3-3. 公式仕様: 未ログインスキ (2018-07-05〜)

【出典: note公式】https://note.com/info/n/nb4bcf9eb079e 「noteにログインしていなくてもスキができるようになりました」
- 会員でなくても記事にスキできる (2018年7月5日〜)
- **コメントへのスキは従来どおりログイン必須**
- **「連続して同じ人がスキすることはできない仕様」** (連打防止)
- noteIDのないログインユーザーの制限は7/9に解除
- スキ数表示には匿名スキが含まれる (実測とも整合)

### 3-4. レート制限・連打対策

- 【出典: ego_station 2023】「すき」などを**1度に50を超える数をしたとき**など制限超過で **403** が返る
- 【出典: note公式 2018】連続スキ不可の仕様
- 【出典: amepress】「他人へのスキ・フォローの機械的な連打は避けるべき (スパム判定・アカウント制限対象)」
- → 実装では1件あたり数秒〜数分の間隔 + 403/429のハンドリングが必須

### 3-5. トグル動作か冪等か

- **POST=付与 / DELETE=解除の独立動作** (UIの「押すとハートが filled/unfilled」はこの2APIの切替)【出典: ego_station 2024, Marie 2026】【実測: POST→+1, DELETE→-1】
- すでにスキ済みの状態でさらにPOSTした場合の挙動 (二重カウントか、エラーか、no-opか) は未検証【不明点】。公式の「連続スキ不可」仕様からエラー/no-opと推測。**実装側はPOST前にいいね済み判定を入れるべき**

---

## 4. 記事ページDOM (調査項目4)

実在記事 `https://note.com/marie_222/n/n6a10366298b0` のHTML (200, 約778KB) を取得して分析【実測】。

### 4-1. ページ構造

- **Next.js App Router + RSC (React Server Components)**: `_next/static` あり、`__NEXT_DATA__` / `__NUXT__` / `window.__INITIAL_STATE__` は**存在しない** (Pages Router/Nuxtのマーカーは陳腐化)
- ビューア固有状態は **RSC flight ペイロード** (`self.__next_f.push`) 内に camelCase で埋め込まれる: `"isLiked":false, "isLimited":false, "isMyNote":false, ...`【実測で抽出】→ **ログイン閲覧者の「いいね済み」状態はページ埋め込みされる (キー名は `isLiked`)**。旧調査記事にあった `window.__NUXT__.state` は現在の記事ページでは使えない【出典: Go-555/note-post-mcp PR はトップページの `window.__NUXT__.state` から urlname を取得 — ページによって混在】
- **JSON-LD**: `<script type="application/ld+json" id="json-ld">` に `BlogPosting` (`mainEntityOfPage`, `headline`, `keywords`, `datePublished`)。【実測: like_countはJSON-LDに含まれない】

### 4-2. いいねボタンの正確なマークアップ 【実測】

SSR HTML上のスキUI (記事フッター部):

```html
<footer class="mx-4 my-4 ...">
  <div class="my-6 sm:my-8 print:hidden">
    <div class="flex flex-wrap items-center gap-[min(1rem,24px)] sm:gap-[min(2rem,48px)]">
      <!-- いいねボタン (ネイティブ<button>ではない!) -->
      <span class="flex h-10 w-10 items-center justify-center rounded-full border-2 border-text-like text-text-like">
        <svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24"
             data-id="Icon" class="inline-flex text-[1.5rem]" focusable="false"
             width="1em" height="1em" aria-label="" aria-hidden="true" role="img">
          <path d="M16.14 3.535c3.494.122 5.807 2.945 5.832 6.308..."></path>
        </svg>
      </span>
      <!-- 直後にカウント等を含む div が続く -->
      <div class="b...">
```

- ページ内には `aria-label="スキ"` を持つハートSVG (`class="inline-flex text-[1.5rem] text-text-clickable-icon"`) も存在【実測】
- **SSR HTMLにはいいね制御のネイティブ `<button>` タグは存在しない** (ドキュメント内 `<button` は26個あるが、スキSVGより前にある `<button` は0個)。クリックハンドラはReactハイドレーション後に span に付与される【実測+推測】
- **`data-testid` はいいねボタンには付与されていない** (ページ内の testid は `hashtag-*` / `foldable-text-*` のみ)【実測】
- DOM自動化でのセレクタ候補: `span.rounded-full.border-text-like` (フッターの丸枠ハート) または `svg[aria-label="スキ"]`。ハイドレーション完了後のクリックが安全

### 4-3. 未ログイン時にいいねボタンを押した場合

- **ログインモーダルは表示されず、そのまま匿名スキとして登録される** (2018-07-05の公式仕様。当調査の実測でも未ログインPOSTでカウント増加を確認)
- ログインを求められるのは「コメントへのスキ」等のみ【出典: note公式】
- (参考) 一部ユーザーの「スキが押せない/ログインを求められる」報告は2018年以前の仕様か、コメント欄・一時的な不具合の類【出典: moko_a_moko900, hayataro_spb のnote記事】
- webfetch/自前fetchがブロックされることは**無かった** (ブラウザ相当UAで200取得可能)。ただし headers の付け方によっては接続切断の報告あり (「Accept: application/json を付けると切られる」— creators系エンドポイントでの報告【出典: ekusie0627】。本実測では notes/{key} でAccept: application/jsonでも200だったが、**ヘッダーは最小限+ブラウザ相当UAにするのが安全**)

---

## 5. URL形式 (調査項目5)

| URL形式 | 対象 | いいね可否 |
|---|---|---|
| `https://note.com/<username>/n/<key>` (key=^n[0-9a-f]{12}$) | 記事 (TextNote/TalkNote等すべてのノートタイプ) | **○ いいね可能** |
| `https://note.com/<username>/m/<mkey>` (mkey=m+12hex) | マガジン | × (フォロー/購読のみ) |
| `https://note.com/magazines/<key>` | (テストした実在キーで404【実測】。現行は `<user>/m/<mkey>` 形式) | × |
| `https://note.com/<user>/likes` `/followers` `/followings` `/archives` `/magazines` | ユーザーページ系 (robots.txtでもDisallow指定) | × |
| `https://note.com/contents` | ページは存在 (200【実測】) するが、`/contents/<key>` 形式の実在は確認できず【不明点】 | — |
| `https://note.com/hashtag/<tag>` | ハッシュタグ | × |

- canonical link は `https://note.com/marie_222/n/n6a10366298b0`【実測】
- 実装上は **`/n/` セグメント + key が `^n[0-9a-f]{12}$` にマッチするURLのみをいいね対象とすればよい**
- robots.txt【実測】:
```
User-agent: *
Disallow: /embed/*  /intent/*  /preview/*  /api/*  /pdf/*  /wrap_up/*  /search
Disallow: /login?*  /signup?*  /m/*/archive
Disallow: /*/archives  /*/followers  /*/followings  /*/likes  /*/magazines
(検索エンジンボット向けの例外セクションあり)
```
→ `/api/*` は一般クローラにDisallow。自動化は「低頻度・自己責任」のグレーゾーンである点に注意【出典: kiwa_san_san (Zenn)】

---

## 6. 実装推奨 (a)〜(e)

### (a) ログイン状態チェックの推奨方法

```
GET https://note.com/api/v2/current_user
Cookie: _note_session_v5=<value>
User-Agent: <ブラウザ相当UA>
```
- **401 → クッキー無効/未ログイン** (body: `{"data":"認証に失敗しました"}`)
- **200 → ログイン有効**。`data.urlname` / `data.key` を保存しておく (自分自身をスキ一覧照合で判定する場合に使用)
- 失敗時のハンドリング: 401でCookie再取得をユーザーに促す。**ステータスコードだけで判定**してよい (stats/pvのような200-not_login型ではない)
- 検証頻度: Workers cron毎で良い (クッキーは数か月スパン)

### (b) HTTP APIによるいいね — 実現可能性: **高い (確定仕様)**

```js
await fetch(`https://note.com/api/v3/notes/${noteKey}/likes`, {
  method: "POST",
  headers: {
    "Cookie": `_note_session_v5=${session}`,
    "X-Requested-With": "XMLHttpRequest",   // 必須 (無いと422)
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 ... (ブラウザ相当)",
    "Origin": "https://note.com",
    "Referer": `https://note.com/${urlname}/n/${noteKey}`,
  },
  body: "{}",
});
// 201 = 成功, 422 = X-Requested-With欠落, 403/429 = レート制限, 404 = 記事key誤り
```
- 解除は `DELETE` 同URL → 204
- **クッキー認証のみで足りる** (CSRFヘッダー不要を無認証・匿名セッションで実測。※ログイン済みセッションで追加のXSRF要求があるかは未検証 → 下記「不明点」参照)
- 間隔制御: 1件/数秒以上。連打は403/公式仕様でブロック
- 副作用: 記事作者に通知が飛ぶ (通常のスキと同じ)

### (c) DOMクリックによるいいね (ブラウザ自動化を採用する場合)

Workers単体ではDOM操作は不可能 (ヘッドレスブラウザサービスが別途必要)。採用する場合:
1. 記事URLを開き、ハイドレーション完了を待つ (networkidle)
2. クリック対象: `span.rounded-full.border-text-like` 内のハートSVG、または `svg[aria-label="スキ"]` (いずれもSSRで存在を確認済み)
3. **押下前**: `GET /api/v3/notes/{key}` (Cookie付き) の `is_liked` で二重スキ防止
4. **押下後の検証**: 同エンドポイントの `like_count` が +1 されたこと、または `is_liked===true` になったことを確認 (DOMの見た目の変化だけで判定しない)
5. 未ログインのブラウザでクリックすると匿名スキとして登録されるため、**先に `_note_session_v5` をブラウザコンテキストに注入**しておく (Playwright: `context.addCookies(...)`)
- 結論: DOM方式はAPI方式の完全下位互換 (APIで同等+検証可能なため非推奨)。APIが塞がれた場合のフォールバックとしてのみ意味がある

### (d) いいね済み判定方法

1. **第一候補: `GET /api/v3/notes/{key}` (Cookie付き) → `data.is_liked`** (ログインユーザー視点のフラグ。RSCにも `isLiked` として埋め込まれる)【実測: フィールド存在。未ログインでは常にfalse】
2. **フォールバック: `GET /api/v3/notes/{key}/likes`** (ページング付きでユーザー一覧) → 自分の `user.key` (current_userで取得済み) が含まれるか走査。スキ件数が多い記事では全ページ取得コストに注意
3. 匿名セッションでは `is_liked` が true にならない (カウントが動いても false のまま)【実測】→ **判定には必ずログインクッキーを使う**

### (e) クッキー注入によるログインの実現方法

1. ユーザーが普段使いのブラウザで note.com にログイン (reCAPTCHAのためプログラムログインは不可)
2. DevTools → Application → Cookies → `https://note.com` → **`_note_session_v5` の Value をコピー** (他の8個前後のクッキーは不要【出典: ekusie0627】)
3. Workersでは Secret (`wrangler secret put NOTE_SESSION_COOKIE`) に保存し、リクエスト時に `Cookie: _note_session_v5=<value>` ヘッダーとして送出
4. 有効性は (a) の current_user で検証。401になったら再取得を案内 (期限は数か月〜、ログアウト/パスワード変更で即失効)
5. 参考: `XSRF-TOKEN` クッキーも一緒にコピーして `X-XSRF-TOKEN` ヘッダーとして送る実装例あり (goodnasubi/note-mcp) — いいねAPIでは不要だったが、ログイン済みセッションで万一422/403が出た場合の対処として用意しておくとよい

---

## 7. 不明点 (要・実アカウント検証)

1. **ログイン済みクッキーでの `POST /api/v3/notes/{key}/likes`** が `X-Requested-With` 以外に `X-XSRF-TOKEN` / `X-Note-Client-Code` を要求するか → 実アカウントで最初の1回を検証 (匿名では不要を確認済み)
2. **すでにスキ済みの状態で再度POSTした場合** (2重POST時の挙動: 201? 409? no-op?) → 実装ではPOST前にis_liked判定で回避
3. **ログイン閲覧時の `is_liked=true` の表示** (匿名では常にfalseのため直接未検証。RSC/RESTにフィールドがあり、note-post-mcp等の実装から強く示唆)
4. `note_email_last_login` クッキーの実在と役割
5. `/contents/<key>` 形式のURLが現行で実在するか
6. レート制限の正確なしきい値 (非公式情報では「1度に50超」で403)

---

## 8. 本調査での実データ影響について (透明性の記録)

- 未ログインPOST (`X-Requested-With` あり・クッキーなし) を合計6回実施 → **いずれもスキは永続化されず** (like_count 140 / anonymous_like_count 6 の不変、likes一覧に本日のエントリなし、発行セッションでのis_liked=false、DELETE 404 で確認)
- 挙動確定のため1回だけ、事前発行の匿名セッションCookieを付けてスキを登録 (like_count 140→141, anonymous_like_count 6→7 を観測) → **直後に同セッションでDELETE (204) し、140/6に復元したことを確認済み**。最終状態は元通り
- 上記以外に書込・作成データなし (コメントPOSTは401で拒否、ログイン試行は失敗レスポンスのみ)

---

## 9. 出典一覧

**一次実測 (本調査, 2026-12-01):** note.com への無認証HTTPプローブ (APIステータス・Set-Cookie・記事HTML解析含む)

**主要出典:**
- note非公式API 2026年版エンドポイント一覧 (Marie, 最終更新2026-09-14): https://note.com/marie_222/n/n6a10366298b0
- note公式「noteにログインしていなくてもスキができるようになりました」(2018-07-05): https://note.com/info/n/nb4bcf9eb079e
- 2024年版 note API 非公式一覧表 (えっぐらす): https://note.com/ego_station/n/n1a0b26f944f4 / https://note.egg-glass.jp/プログラミング/2024/06/28/noteAPI.html
- 【2023年度】noteの非公式API一覧 (えっぐらす, 403制限の記載): https://note.com/ego_station/n/n85fcb635c0a9
- 【2025年7月】noteの非公式APIを整理 (ブオナローティ): https://note.com/fuji1080/n/n0b22ae25a97b
- noteの非公式APIで取れる数字・取れない数字 (えくしえ, クッキー実験): https://note.com/ekusie0627/n/ne3c6f55d44d2
- Pythonでnoteにログインする方法 (アメプレスラボ): https://amepress.client.jp/note-api-login.html
- note非公式APIをPythonで叩く入門 (アメプレスラボ): https://amepress.client.jp/note-api-intro.html
- TaisukeAndo/note-mcp (GitHub, クッキー取得手順): https://github.com/TaisukeAndo/note-mcp
- goodnasubi/note-draft-mcp (Glama, XSRF-TOKEN扱い): https://glama.ai/mcp/servers/goodnasubi/note-mcp
- note.com のMCPを自作 (satokenx): https://note.com/satokenx/n/n8427a09deec0
- Go-555/note-post-mcp PR#1 (GitHub, storageState方式): https://github.com/Go-555/note-post-mcp/pull/1
- noteのPVをNotionに自動保存 (Zenn, stak22): https://zenn.dev/stak22/articles/8f1b4925f556d4
- Google ChromeでCookieの値を取得する方法 (airdoro): https://note.com/airdoro/n/nfb52f53c897b
- note自動投稿を試みたが…非公式APIの規約考察 (Zenn, kiwa_san_san): https://zenn.dev/kiwa_san_san/articles/3ca5cc0996a1b5
- noteの非公式APIとエディタ仕様を調べた話 (lyttonblog): https://lyttonblog.com/programming/note-internal-api
- 認証の2段階トリックとGraphQL (Marie): https://note.com/marie_222/n/n545f85885da7
