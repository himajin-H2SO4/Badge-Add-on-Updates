# Badge Add-on Updates

このリポジトリはBadge Add-onの更新履歴を管理し、GitHub Actionsから@wikiへ同期するためのものです。

## 更新履歴の登録

ルートにある `updates.json` の `updates` 配列へ履歴を追加します。

```json
{
  "updates": [
    {
      "version": "2.1.0",
      "date": "2026-12-02",
      "changes": [
        "変更内容をここに記入"
      ]
    }
  ]
}
```

- 新しいバージョンを配列の先頭に追加してください。
- `version` は重複させないでください。
- `date` は日本時間の日付を `YYYY-MM-DD` 形式で記入してください。
- `changes` には変更点を1項目ずつ記入してください。
- 過去の履歴は削除せず残してください。
- 実際に公開した変更だけを登録してください。

## 同期

`updates.json` が `main` ブランチで変更されると、GitHub ActionsがGASへ通知します。Actionsの手動実行にも対応しています。

GitHubリポジトリの Settings → Secrets and variables → Actions → New repository secret で、次のSecretを登録してください。

- Name: `GAS_WEBHOOK_SECRET`
- Secret: GAS側で発行した同名の共有秘密情報

秘密情報はチャットやリポジトリのファイルに書かないでください。
