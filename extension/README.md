# note auto-like token sync (Chrome拡張機能)

note.com のクッキー(ログインセッション `_note_session_v5` 等)を読み込み、**15分に1度** Workers へ POST する拡張機能。

## セットアップ

1. `chrome://extensions` を開き、右上の「デベロッパーモード」を有効にする
2. 「パッケージ化されていない拡張機能を読み込む」でこの `extension/` フォルダを選択
3. ツールバーの拡張機能アイコンをクリックして設定画面を開く
4. Workers の URL と共有シークレット(`wrangler secret put EXTENSION_SECRET` で設定した値)を入力して保存
5. note.com にログインしておく

「今すぐ送信」ボタンで即時送信できます。以降は15分ごとに自動送信されます。

## 動作要件

- note.com にログイン済みの Chrome プロファイルであること(未ログインだと `_note_session_v5` が存在せず、POST は 400 を返します)
- 拡張機能の service worker は Chrome 起動中のみ動作するため、Chrome を起動している間だけ同期されます
- Workers をカスタムドメインで運用する場合は `manifest.json` の `host_permissions` にそのドメインを追加してください

## プライバシー

読み込んだクッキーは設定した Workers にのみ送信されます(`x-extension-secret` ヘッダーによる認証必須)。
