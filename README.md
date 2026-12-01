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
