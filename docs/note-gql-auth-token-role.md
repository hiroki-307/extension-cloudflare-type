# note.com フロントエンド実装解析: いいねAPIと `note_gql_auth_token` の役割確定

調査日: 2026-12-01 (JST)
調査者: Webリサーチ担当サブエージェント (noteアカウントなし)
目的: 実装者からの「`note_gql_auth_token` こそ重要なトークンでは?」との指摘に対し、
**note.com 公式フロントエンドの実際のJSバンドル解析 + 認証なし実測**で以下を確定する:

1. 記事ページの「スキ」ボタンが呼ぶAPI (REST か GraphQL か)
2. `note_gql_auth_token` の使われ方 (Cookie / Bearer / カスタムヘッダー)
3. 匿名発行JWTで graphql.note.com の読み取りクエリが叩けるか
4. `note_gql_auth_token` と `_note_session_v5` (ログインセッション) の関係

前回レポート: `docs/note-api-research.md` (前提: ログインは `_note_session_v5`、いいねRESTは `POST /api/v3/notes/{key}/likes` 匿名実測済み)

凡例:
- 【実測】= 本調査中の実際のHTTPリクエストで確認 (2026-12-01)
- 【バンドル解析】= note.com 本番JSバンドルの文字列解析・逆難読化で確認 (チャンクURL付き)
- 【出典】= 公開記事・GitHub等の二次情報 (URL付き)

**制約の遵守**: 本調査は GET リクエストと `POST /api/v3/graphql/auth` (JWT発行) のみ。
**いいね・コメント・フォロー等の書込リクエスト (POST/PUT/DELETE) は一切実行していない** → 実データへの影響なし (§8)。

---

## 0. エグゼクティブサマリー

1. **いいねボタンはRESTを呼ぶ。GraphQLミューテーションは存在しない。**
   公式フロントエンドのいいねトグル実装 (JSバンドル module 68306) は
   **`POST https://note.com/api/v3/notes/{key}/likes`** (ログイン時) /
   **`POST https://note.com/api/v3/notes/{key}/anonymous_likes`** (未ログイン時) を直接fetchする。
   バンドル全体 (記事ページがロードする全53チャンク、約2.4MB) に GraphQL の like 系 mutation 定義は **0件**。
2. **`note_gql_auth_token` は graphql.note.com 専用の `Authorization: Bearer` 用短命JWT** (RS256、exp-iat=1800秒=30分)。
   GraphQLクライアント (Apollo) のみが使用。REST API (いいね含む) の認証には **一切関与しない**。
3. **匿名でも発行できるが匿名JWTでは何も認証されない。**
   `POST /api/v3/graphql/auth` は無認証でJWTを発行するが、そのJWTの claim は `gu:true` (ゲスト) で、
   viewer は `NotLoggedInViewer`、ダッシュボード統計は全項目0の「サイレント匿名フォールバック」になる【実測】。
   公開記事一覧系のGraphQL読み取りクエリは **JWTなしで最初から叩ける**【実測】。
4. **`note_gql_auth_token` は `_note_session_v5` から派生する子クレデンシャル。**
   ログインセッションを持って発行すると claim にユーザーIDとセッションID (`sub`, `sid`) が入る【出典: ekusie0627】。
   無ければゲスト向けJWTになる【実測】。**根幹は `_note_session_v5` のまま変更なし。**
5. フロントエンドのトークン更新は「30分毎のタイマー」ではなく **遅延発行方式**: GraphQLリクエスト時にクッキーになければ発行し、
   `Unauthenticated` エラーでクッキーを削除→次リクエストで再発行【バンドル解析】。

---

## 1. 検証方法

- 解析対象: 実在公開記事 `https://note.com/marie_222/n/n6a10366298b0` のHTML (200, 約778KB)
- フレームワーク: Next.js App Router (RSC flight ペイロードにロードチャンク一覧が埋め込まれている)
- 手順: HTMLから `frontend.st-note.com/next/_next/static/chunks/` 配下のJSチャンクURLを53件抽出 →
  全件取得 (合計 約2.4MB) → 文字列パターン検索 (`api/v3/notes`, `/likes`, `anonymous_likes`, `toggleLike`,
  `likeNote`, `graphql.note.com`, `graphql/auth`, `note_gql_auth_token`, `mutation`, `X-Requested-With` 等) →
  該当モジュールの逆難読化
- 重要な発見ポイント: 初期 `<script>` タグ (11件) にはいいね実装は無く、RSC flight ペイロード内の
  `static/chunks/...` 参照 (53件) に含まれる **遅延ロードチャンク** にあった

主要チャンク (解析で根拠としたもの、2026-12-01時点のハッシュ):
- いいねトグル実装: `https://frontend.st-note.com/next/_next/static/chunks/35457-c14395ba0e10a77d.js`
- GraphQLクライアント設定: `https://frontend.st-note.com/next/_next/static/chunks/app/layout-f5843408630e6da7.js`
- GraphQLホスト定義・トークン格納: `https://frontend.st-note.com/next/_next/static/chunks/98335-05f34c85ac5a0331.js`, `.../80621-e7b2d8b73476340a.js`
- コメントいいねREST: `https://frontend.st-note.com/next/_next/static/chunks/71096-f3eb3a0be04479f5.js`

---

## 2. 検証課題1: いいねボタンの実際のAPI呼び出し — **REST確定**

### 2-1. いいねトグルの実装コード (module 68306, チャンク35457)【バンドル解析】

逆難読化した本体 (コメント付き、実コードの写し):

```js
// ゲスト(未ログイン)用: 匿名スキREST
g = async ({keys: {key: e}, method: t = "POST"}, i) => {
  let a = {
    "x-xsrf-token": parseCookies()["XSRF-TOKEN"],   // クッキーが無ければundefined→ヘッダー自体が落とされる
    "x-requested-with": "XMLHttpRequest"
  };
  return await apiClient(`/v3/notes/${e}/anonymous_likes`, {method: t, headers: a, credentials: "include"}, void 0, i);
},
// ログインviewer用: 通常スキREST
f = async ({keys: {key: e}, method: t = "POST"}, i) => {
  let a = {
    "x-xsrf-token": parseCookies()["XSRF-TOKEN"],
    "x-requested-with": "XMLHttpRequest"
  };
  return await apiClient(`/v3/notes/${e}/likes`, {method: t, headers: a, credentials: "include"}, void 0, i);
},
k = async (e, t) => { t ? await f({keys: e, method: "DELETE"})   // 解除もログイン/ゲストで同じ分岐
                        : await g({keys: e, method: "DELETE"}) },
// トグルフック (コンポーネントの onClick から呼ばれる)
x = (e, t) => {
  let {viewer: i} = useViewer(),                    // ← ログイン/未ログインの分岐はここで決まる
      {mutate: x} = useSWRConfig();                // ※ SWRのローカルキャッシュ mutate。ネットワーク呼び出しではない
  return useCallback(async () => {
    let o = /* 現在の like state (SWRキャッシュ or props) */;
    let l = LikeEntity.like(o);                     // 楽観的に isLiked を反転
    await writeSwrCache(x, l);                      // 楽観状態をキャッシュに書くだけ
    try {
      if (l.isLiked === true) {
        a = viewer ? f({keys: {key: e}}, on429track)   // ← ログイン: POST /api/v3/notes/{key}/likes
                   : g({keys: {key: e}}, on429track); // ← ゲスト:  POST /api/v3/notes/{key}/anonymous_likes
      } else {
        await k({key: e}, !!viewer);                  // ← 解除:  DELETE (同じ分岐)
      }
    } catch { a = void 0 }
    return {result: l, reaction: a?.extraFields};
  }, [...]);
}
```

`on429track` は `429 === e.status` を検出して `like-rate-limit` を計測イベントとして送るコールバック —
**公式UI自身がいいねのレート制限 (429) をハンドリングしている**証拠でもある【バンドル解析】。

### 2-2. RESTクライアントのURL構築【バンドル解析】

```js
// module 82139 (チャンク98335): 全REST呼び出しの共通クライアント
let G = async (path, opts = {}, base = YF /* clientApiHost */) => {
  // ...ヘッダー整形 (undefined のヘッダーは除去)...
  let res = await fetch(`${base}/api${path}`, {credentials: "include", ...opts, headers});
  // ...JSONを正規化キャッシュに投入...
}
```

- 本番の `clientApiHost` は記事ページのRSCペイロードに `"clientApiHost":"https://note.com","currentEnv":"production"` と
  埋め込まれている【バンドル解析+実測】
- したがって `apiClient("/v3/notes/{key}/likes")` = **`https://note.com/api/v3/notes/{key}/likes`**。
  前回レポートで匿名実測済みのエンドポイントと完全一致

### 2-3. いいね状態の取得もREST【バンドル解析+実測】

```js
// module 54862 (チャンク35457): いいね状態のバッチ取得 (DataLoader, maxBatchSize=30)
fetch(`${YF}/api/v3/notes/lookup?keys=${keys.join(",")}&fields=key,is_liked,like_count`,
      {credentials: "include"})
```

実測 (2026-12-01, 無認証GET — 許可範囲):

```
GET https://note.com/api/v3/notes/lookup?keys=n6a10366298b0&fields=key,is_liked,like_count
→ 200 {"data":[{"key":"n6a10366298b0","is_liked":false,"like_count":140}]}
```

ハイドレーション時の初期 `isLiked`/`likeCount` はこのRESTエンドポイント (Cookie認証) で補完される。
(RSC埋め込みの `isLiked` と二重構造。ログイン視点の is_liked はセッションCookieでここに反映される)

### 2-4. GraphQLミューテーションの不存在【バンドル解析】

- 全53チャンクに対し GraphQL 操作定義パターン `mutation <Name>(...)` を検索 → **0件**
- "mutation" 文字列のヒット15件 (チャンク59861等) はすべて **Apollo Client / graphql パーサーのライブラリコード**
  (操作タイプenum `QUERY/MUTATION/SUBSCRIPTION`、`mutationStore` 等) で、アプリケーション側の操作定義ではない
- `LikeNote`/`likeNote` のヒットは:
  - `handleLikeNoteComment` → コメントへのスキ。これもREST: `POST /v3/notes/{key}/note_comments/{commentId}/likes`
    (callerName `"likeNoteCommentV3"`) (module 48071, チャンク71096)
  - `PromoteLikeNoteDialog` → スキ後のプロモーション用UIダイログのコンポーネント名 (チャンク83292)
- Apolloキャッシュの `typePolicies` に登録されているGraphQL操作は読み取り系のみ:
  `homeTimeline`, `noteLikesConnectionByUrlname`, `noteArchivesConnectionByUrlname`,
  `creatorNotesConnectionByUrlname`, `creatorNotesByPopularityConnectionByUrlname`,
  `creatorNotesByMenuTagConnectionByUrlname`, `membershipNotes*`, `Viewer.noteLikesConnection`
  (module 2202, チャンクapp/layout)【バンドル解析】

### 2-5. 結論 (検証課題1)

| 項目 | 確定値 |
|---|---|
| いいね付与 (ログイン) | **REST `POST https://note.com/api/v3/notes/{key}/likes`** |
| いいね付与 (未ログイン) | **REST `POST https://note.com/api/v3/notes/{key}/anonymous_likes`** (新発見) |
| いいね解除 | REST `DELETE` 同URL (ログイン/ゲストで同じ分岐) |
| 必須ヘッダー | `x-requested-with: XMLHttpRequest` (+ `x-xsrf-token: <XSRF-TOKENクッキー>` — クッキーがある場合のみ付与される。公式は両方送る) |
| 認証 | `credentials: "include"` = **Cookie (`_note_session_v5`)** のみ。JWT/Authorization は不使用 |
| 状態取得 | REST `GET /api/v3/notes/lookup?keys=...&fields=key,is_liked,like_count`【実測200】 |
| GraphQLの関与 | **なし** (いいねはmutation/queryいずれにも GraphQL を使わない) |

- 前回レポートの匿名実測 (セッションCookie+`X-Requested-With`で `POST /api/v3/notes/{key}/likes` が201で永続化、
  DELETE 204で復元) は **公式フロントエンドのログイン時パスと同じエンドポイント** であり、本解析で裏付けられた。
  公式がゲストに対して使うのは `anonymous_likes` の方だが、`likes` も匿名セッションを受け付ける (前回実測済み)。
  ※ `anonymous_likes` 自体の実動作は書込のため本調査では未検証 (バンドル解析のみ)
- 実装への含意: 自動いいねは前回レポートどおり `_note_session_v5` + `X-Requested-With` (+あれば `X-XSRF-TOKEN`) で
  `POST /api/v3/notes/{key}/likes` を叩けば、**公式UIと同一のネットワーク呼び出しを再現している**ことになる

---

## 3. 検証課題2: `note_gql_auth_token` の使われ方

### 3-1. 認証方式: `Authorization: Bearer` (クッキー送信ではない)【バンドル解析+実測】

`app/layout` チャンクの GraphqlProvider (module 2202) は **Apollo Client** を構成する:

```js
// setContext リンク: 全GraphQLリクエスト前に実行
new ApolloLink(async ({headers}) => {
  let token = await authTokenModule.get(currentEnv);      // クッキー "note_gql_auth_token" を document.cookie 経由で読む
  if (token === undefined || authFailed) {
    await POST("/v3/graphql/auth");                        // JWT発行 (bodyなし)
    token = await readCookieWithRetry();                   // Set-Cookie を document.cookie から読み直し
    authFailed = false;
  }
  return {headers: {...headers, ...(token ? {Authorization: `Bearer ${token}`} : {})}};
}),
new ErrorLink(({error, forward, operation}) => {
  if (isApolloError(error) && error.errors.some(e => "Unauthenticated" === e.message)) {
    authFailed = true; authTokenModule.del(currentEnv);    // クッキー削除 → 次リクエストで再発行
  }
  // forward(operation) で再試行
}),
new HttpLink({uri: getLinkUrl("graphql")})                 // https://graphql.note.com/graphql
```

実測による三方式比較 (2026-12-01、匿名発行JWTで `viewer` クエリ):

| 送り方 | viewer の結果 |
|---|---|
| `Authorization: Bearer <JWT>` | 200 (ただし `NotLoggedInViewer` — 匿名JWTだから) |
| `Cookie: note_gql_auth_token=<JWT>` のみ | 200 `NotLoggedInViewer` (**Cookie方式では認証されない**) |
| 無認証 | 200 `NotLoggedInViewer` |

→ **graphql.note.com の認証は `Authorization: Bearer` ヘッダーのみ**。クッキーを付けても無視される。

### 3-2. トークンの格納・寿命【実測+バンドル解析】

- 発行: `POST https://note.com/api/v3/graphql/auth` (bodyなし)
  - **`X-Requested-With: XMLHttpRequest` が必須** — 無いと **422** `{"status":422,"error":"Unprocessable Entity"}`【実測】
    (いいねAPIと同じWAFゲート。GETで叩くと404【実測】)
  - 無認証 (クッキーなし) でも **201 + `Set-Cookie: note_gql_auth_token=<JWT>`**【実測】
- Cookie属性【実測】: `secure; SameSite; domain(=note.com系); path=/; expires=発行+30分`、**HttpOnlyなし**
  (フロントエンドが `document.cookie`/js-cookie からJSで読むため。`CookieStorage.setItem(name, value, {expires: 7})`
  というjs-cookieラッパーで7日有効のクッキーに書き込む実装だが【バンドル解析: module 14885/14961】、
  サーバがSet-Cookieする分にはexpires=+30分)
- JWT構造【実測: 匿名発行】:

```
ヘッダー: { alg: RS256, typ: JWT }        ← RS256 (非対称署名。検証はサーバ側公開鍵)
claims:  { iss: "note.com",
           sub: <UUID v4形式36文字>,      ← 発行主体のID (匿名発行ではゲストID)
           iat, exp,                      ← exp - iat = 1800秒 (30分固定)
           cd: false,                     ← カスタムドメイン関連フラグと推定
           gu: true,                      ← Guest User フラグ (匿名発行の証拠)
           sid: "" }                      ← セッションID (匿名発行では空文字列)
```

- ログイン済み (`_note_session_v5` 保持) で発行した場合のclaims【出典: ekusie0627 2026-09-05】:
  `{iss:"note.com", sub:<アカウントID>, iat, exp, sid:<セッションID>}` — **`sid` にセッションが束ねられる**
  (ゲストフラグ `gu` は入らない)。つまり **`_note_session_v5` → (発行API経由) → JWT** の一方向派生

### 3-3. 発行元と更新タイミング【バンドル解析】

- 発行元は note.com 本体のREST (`/api/v3/graphql/auth`)。graphql.note.com 自身は発行しない
- 「30分毎に自動更新」の実態は:
  1. **遅延発行**: GraphQLリクエスト時にクッキーが無ければその場で発行
  2. **期限切れ検出**: 期限の切れたJWTを送るとGraphQLが `Unauthenticated` エラー → ErrorLinkがクッキー削除+再発行フラグ → 再試行で新JWT
  → 常駐タイマーではなく、**GraphQLを使う場面でのみ都度更新**される

---

## 4. 検証課題3: 匿名発行JWTで読み取りクエリが叩けるか

graphql.note.com のエンドポイントと認証方式:

```
POST https://graphql.note.com/graphql
Content-Type: application/json
Authorization: Bearer <note_gql_auth_token のJWT>   ← 認証が必要なクエリのみ
body: {"query": "...", "variables": {...}, "operationName": "..."}   (標準形式)
```

実測結果 (2026-12-01、read-onlyクエリのみ実行):

| クエリ | Bearerなし | 匿名JWT Bearer |
|---|---|---|
| `creatorNotesConnectionByUrlname(urlname:"marie_222", first:1, ...)` (公開記事一覧) | **200 + データ**【実測】 | 200 + データ【実測】 |
| `viewer { __typename }` | 200 `NotLoggedInViewer`【実測】 | 200 `NotLoggedInViewer`【実測】 |
| `dashboardSummary(unit:LAST_7_DAYS,...)` (ダッシュボード統計) | — | **200 + 全指標0のサイレントフォールバック**【実測】 |

- **JWT単体・セッションなしで「追加的に」できることは無い**: 公開読み取りは元々無認証で可能、
  非公開 (viewer自身) のデータは匿名JWTでは `NotLoggedInViewer`/ゼロ落下
- `dashboardSummary` がエラーにならず全ゼロを返す「サイレント失敗」は Marie 記事の記述どおり【出典】—
  実装者がハマりやすい点として前回レポートに記載済みの挙動を本実測でも再現
- 前回レポートの「GraphQLのviewerは `_note_session_v5` クッキーだけでは `NotLoggedInViewer` にフォールバックする」
  (セッションクッキーをそのまま送ってもgraphql.note.comは認証しない) とも整合 — graphql.note.comはCookieを見ない

---

## 5. 検証課題4: ログイン状態との関係

1. **派生関係: `_note_session_v5` → `note_gql_auth_token`**【出典+実測】
   - 発行APIは `_note_session_v5` を「読んで」JWTに `sub`(ユーザーID)と `sid`(セッションID) を刻む。
     匿名 (セッションなし) で発行すると `gu:true`, `sid:""` のゲストJWTになる【実測】。
   - **セッションが根、JWTは葉**。セッションを失効 (ログアウト) すれば、次の発行でゲストJWTに戻るだけ。
     逆にJWTだけを持っていても `_note_session_v5` を再構成することはできない (RS256署名 + sid はセッションへの参照に過ぎない)
2. **ログイン判定に寄与しない**【バンドル解析+出典】
   - フロントエンドのviewer取得フック (module 22110, app/layout) は **REST `GET /api/v2/current_user`** を
     `x-xsrf-token` + `x-requested-with` + Cookie で呼ぶ。`note_gql_auth_token` は使わない
   - REST全般の認証は `_note_session_v5` Cookieのみ【出典: ekusie0627 の切り分け実験 —
     `note_gql_auth_token` 単体では not_login、`_note_session_v5` 単体でOK】
3. **公式UIのGraphQL利用範囲**【バンドル解析+出典】
   - 記事一覧/タイムライン/スキした記事一覧 (`noteLikesConnection` 系) = 公開読み取り (JWT不要)
   - ダッシュボード統計 (`dashboardSummary` 等) = ログインJWT必要 (ダッシュボード画面用)
   - **いいね・フォロー・コメント等のソーシャル書込操作 = REST + セッションCookie** (GraphQLでは提供されていない)
4. (参考) エディタ領域の例外: アイキャッチ画像アップロード `/api/v1/image_upload/note_eyecatch` のみ、
   RESTでありながら `note_gql_auth_token` の期限切れで421/422的に拒否されるという報告あり
   【出典: keeyo0711 2026-09-18, https://note.com/keeyo0711/n/na841c9234a4d】。
   editor.note.com 領域の仕様で、いいね等の本体APIには関与しない

---

## 6. 結論 (a)〜(d)

### (a) いいねボタンの実際のAPI呼び出し

**REST `POST https://note.com/api/v3/notes/{key}/likes`** (解除 `DELETE`、未ログインUIは `POST .../anonymous_likes`)。
- 必須: `Cookie: _note_session_v5=<値>` + `X-Requested-With: XMLHttpRequest` + `Content-Type: application/json`
- 官方UIは `XSRF-TOKEN` クッキーがあれば `X-XSRF-TOKEN` (`x-xsrf-token`) も送る (匿名では無ければ付かない=実質任意)
- GraphQL/`note_gql_auth_token` は **不使用**。公式バンドルにいいねのGraphQLミューテーションは存在しない

### (b) `note_gql_auth_token` の役割・生命時間・発行元

| 項目 | 値 |
|---|---|
| 役割 | graphql.note.com (`POST https://graphql.note.com/graphql`) 専用の `Authorization: Bearer` JWT。主にダッシュボード統計・viewer系クエリの認証 |
| 生命時間 | **30分 (exp-iat=1800秒)**【実測】 |
| 発行元 | `POST https://note.com/api/v3/graphql/auth` (bodyなし、`X-Requested-With` 必須、`_note_session_v5` があればログインJWTに) |
| 署名 | RS256【実測】 |
| claims | `iss`(note.com) / `sub`(ユーザーID or ゲストUUID) / `iat` / `exp` / `sid`(セッションID) / `gu`(ゲストフラグ) / `cd`【実測+出典】 |
| 更新方式 | フロントエンドは「クッキー欠落時に遅延発行 + `Unauthenticated` で削除・再発行」。タイマーではない |
| REST APIへの寄与 | **なし** (いいね・current_user・統計RESTすべて `_note_session_v5` のみ) |

### (c) 「ログイン再現 + 自動いいね」における根幹クレデンシャル

**`_note_session_v5` のまま。`note_gql_auth_token` は自動いいね用途には不要。**

根拠:
1. いいねAPIはRESTで `_note_session_v5` Cookie認証 (公式バンドルの実装を直接確認、§2)
2. `note_gql_auth_token` はRESTの認証に一切使われない (バンドル + ekusie0627 の切り分け実験)
3. `note_gql_auth_token` はセッションから「都度発行できる」派生トークンであり、保存しても30分で切れる。
   セッションCookie自体は数か月スパンで有効【出典: Marie】— 自動化の保存対象として適切なのはセッション側
4. 仮に `note_gql_auth_token` を保存して使っても、いいねはGraphQLでは実行できないため再現すらできない
5. 前回レポードの匿名実測 (セッションCookie+`X-Requested-With`で likes POSTが201) は公式ログインユーザーの
   ネットワーク呼び出しと同一経路であることが本次解析で確定 — 「実はGraphQLが必要だった」可能性は消滅

### (d) `note_gql_auth_token` を使うべきケース (もしあれば)

自動いいね本体には **不要**。使うべきは「**自分のダッシュボード統計 (インプレッション/PV/スキ推移/流入元) を
GraphQLから取得したい**」場合のみ。その場合の正しい使い方:

```
1. POST https://note.com/api/v3/graphql/auth
   headers: Cookie: _note_session_v5=<値>
            X-Requested-With: XMLHttpRequest
            Content-Type: application/json
   → 201 + Set-Cookie: note_gql_auth_token=<JWT>   (30分)
2. POST https://graphql.note.com/graphql
   headers: Authorization: Bearer <JWT>
            Content-Type: application/json
   body: {"query": "query($date: Datetime!){ dashboardSummary(unit: DAY, date: $date){ ... } }", "variables": {...}}
3. 30分毎 (または "Unauthenticated" 検出時) に 1 へ戻って再発行  ← 永続化せず「毎回作る」
```

- JWTを設定ファイルに保存するのは誤り (30分で無効 → 翌日の自動実行が静かに失敗)【出典: ekusie0627 の失敗談】
- `note_gql_auth_token` はHttpOnlyでないためブラウザのDevTools/cookieストアから読めるが、
  使い捨て派生トークンなので収集する価値が無い。**`_note_session_v5` を保管し、必要時に発行APIを叩く**のが正解

---

## 7. 前回レポート (docs/note-api-research.md) への追加・修正事項

| 項目 | 内容 |
|---|---|
| 追加 | 公式フロントエンドのいいねトグル実装の直接確認 (REST確定、GraphQLミューテーション0件)。前回「エンドポイント一覧からの推定」が実装レベルの裏付けを得た |
| 追加 | 未ログインUIは `POST /api/v3/notes/{key}/anonymous_likes` を使う (公式実装)。`likes` 側も匿名セッションを受け付けるため従来通りで動く |
| 追加 | いいね状態取得のバッチREST `GET /api/v3/notes/lookup?keys=...&fields=key,is_liked,like_count`【実測200】 |
| 追加 | いいねAPIの公式クライアントは `XSRF-TOKEN` クッキーがあれば `x-xsrf-token` を付ける実測済み実装。匿名では自動的に付かないため前回の「匿名では不要」実測と矛盾しない |
| 追加 | `POST /api/v3/graphql/auth` にも `X-Requested-With` が必須 (無いと422)【実測】 |
| 確定 | JWT claims 構造 (RS256, iss/sub/iat/exp/cd/gu/sid, 30分) を匿名発行で直接確認 |
| 確定 | graphql.note.com認証は `Authorization: Bearer` のみ (Cookie送信では認証されない)【実測】 |
| 修正なし | 前回の結論 (ログイン=`_note_session_v5`、いいねREST、`note_gql_auth_token`=GraphQL専用30分JWT) はすべて維持・強化された |

---

## 8. 本調査での実データ影響について (透明性の記録)

- **書込リクエスト (いいね/コメント/フォロー等の POST/PUT/DELETE) は 1件も実行していない**
- 実行したリクエストはすべて読み取りまたは許可済み発行:
  - GET: 記事HTML (2回), JSチャンク53種 (計約2.4MB, frontend.st-note.com), `GET /api/v3/notes/lookup?...` (1回),
    `GET /api/v3/graphql/auth` (1回 → 404)
  - POST (JWT発行のみ、許可範囲): `POST /api/v3/graphql/auth` 計4回 (匿名、bodyなし。 Set-CookieのJWTを受領しただけで使用は読み取りクエリ検証のみ)
  - POST (読み取り専用GraphQL query): `POST https://graphql.note.com/graphql` 計7回 (`viewer`×3, `creatorNotesConnectionByUrlname`×2, `dashboardSummary`×1 — すべて query 操作、データ不変)
- `dashboardSummary` は自分の所有アカウントが無いため全ゼロレスポンスを受領したのみ (他人のデータには到達していない)
- 副作用としてサーバ側に生成された可能性があるもの: 匿名セッション/ゲストJWTの発行ログ、通常のアクセスログのみ

---

## 9. 出典一覧

**一次実測 (本調査, 2026-12-01):**
- note.com 記事HTML・JSバンドル53チャンクの取得と逆難読化 (frontend.st-note.com/next/_next/static/chunks/)
- `POST /api/v3/graphql/auth` 匿名発行 ×4 (201, Set-Cookie確認, claims decode)
- `POST https://graphql.note.com/graphql` 読み取りクエリ ×7 (viewer / creatorNotesConnection / dashboardSummary, Bearer・Cookie・無認証比較)
- `GET /api/v3/notes/lookup` (200, is_liked/like_count)

**バンドル解析根拠 (対象チャンク):**
- いいねトグル: `35457-c14395ba0e10a77d.js` (module 68306: likes/anonymous_likes POST・DELETE, 429ハンドリング, module 54862: lookup)
- RESTクライアント: `98335-05f34c85ac5a0331.js` (module 82139: `${base}/api${path}` fetch) + RSC埋め込み `clientApiHost:"https://note.com"`
- GraphqlProvider: `app/layout-f5843408630e6da7.js` (module 2202: Apollo setContext Bearer付与, ErrorLink Unauthenticated再発行, module 22110: viewer via REST `/v2/current_user`)
- トークン格納: `98335-05f34c85ac5a0331.js` (module 14961/14885: `note_gql_auth_token` cookie + graphql-tada, js-cookie CookieStorage)
- GraphQLホスト表: `80621-e7b2d8b73476340a.js` (production: `https://graphql.note.com`, `POST /v3/graphql/auth` フック `/v3/graphql/auth`)
- コメントいいね: `71096-f3eb3a0be04479f5.js` (module 48071: `/v3/notes/{key}/note_comments/{id}/likes`, callerName `likeNoteCommentV3`)

**主要出典 (公開情報):**
- Marie「noteダッシュボード刷新まとめ｜認証の2段階トリックとGraphQLクエリ4つを解説」: https://note.com/marie_222/n/n545f85885da7
  (graphql.note.com = Bearer必須, NotLoggedInViewer フォールバック, POST /api/v3/graphql/auth, 30分JWT, ダッシュボード系クエリ一覧)
- Marie「note非公式APIを徹底調査｜2026年版」: https://note.com/marie_222/n/n6a10366298b0
- えくしえ「noteのインプレッションをPythonで自動収集する」: https://note.com/ekusie0627/n/n9266a9255b2d
  (2段階認証フロー実装例、x-requested-with必須、トークンは「貼らず毎回作る」)
- えくしえ「noteのPVをPythonで自動収集する【cookieは1個でいい】」: https://note.com/ekusie0627/n/nf1d37c9bc06f
  (クッキー切り分け実験: `note_gql_auth_token`単体=not_login / `_note_session_v5`単体=OK、ログイン時JWTのclaims {iss,sub,iat,exp,sid})
- えくしえ「noteの非公式APIで取れる数字・取れない数字」: https://note.com/ekusie0627/n/ne3c6f55d44d2
- keeyo「サムネ画像だけ弾かれ続けた話」(エディタのアイキャッチアップロードだけ note_gql_auth_token 期限を検証する例外報告): https://note.com/keeyo0711/n/na841c9234a4d
