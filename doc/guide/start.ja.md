[English](start.en.md) · [Русский](start.ru.md) · 日本語

# 既存のプロジェクトに導入してレビューする

ボードだけでも試せます。Codex Desktop のセッションを記録するだけなら、プロジェクトにインストールせずに[観測を設定](workflows.en.md)できます。

## インストール

初回コミットがある信頼できる Git プロジェクトのルートを開きます。作業ツリーに変更がないことを確認してください。ブラウザ、npm、Node.js 21 以降（22 または 24 を推奨）が必要です。管理者権限、グローバルインストール、BriefBoard アカウントは不要です。

ステージする前にルートの `.gitignore` に `.briefboard/` を手動で追加してください。初期化では Git の除外設定は変わりません。npm がパッケージの取得を確認したら名前を確認します。

```sh
npx briefboard init
git check-ignore .briefboard/installed.json
git ls-files .briefboard/
```

最初の確認ではパスが表示され、次の確認では何も表示されないのが正常です。追跡済みファイルには除外設定が効きません。公開前に確認してください。`AGENTS.md` と `CLAUDE.md` の追記や競合を確認し、承認したファイルだけをコミットします。`doc/` のタスクやブリーフには機密情報が含まれる場合があります。

```sh
npx briefboard serve
```

端末のローカル URL を開きます。エージェントの設定前に Ctrl+C で停止してください。同じコマンドで保存済みの担当を使わずに再開できます。コマンドのヘルプは `npx briefboard --help` で確認できます。

## エージェントの設定

`npx briefboard agents` で PATH 上の Git と CLI を確認します。Windows ではプロジェクト外のネイティブ .exe が必要です。検出だけでは認証、権限、バージョンの互換性を確認できません。各 CLI に別途ログインしてください。

| 環境 | 保存前の確認 |
| --- | --- |
| Codex CLI | `npx briefboard agents --worker codex` |
| Claude Code | `npx briefboard agents --worker claude --reviewer claude` |
| Kimi CLI | `npx briefboard agents --worker kimi` |
| Moonshot の Kimi と Anthropic のレビュー担当 | `npx briefboard agents --worker kimi:moonshot --reviewer claude:anthropic` |
| Moonshot に接続済みの Claude Code | `npx briefboard agents --worker claude:moonshot` |

選んだコマンドに `--save` を付けて保存します。片方の担当だけでも設定できます。`--save --replace` は `~/.briefboard/agents` にあるこのプロジェクトの担当設定全体を置き換えます。サービス名を付けても接続先やモデルは変わりません。省略した場合は不明として扱います。保存した設定では `npx briefboard serve --agents` で起動します。独自のコマンドや `BRIEFBOARD_PROFILES` がある場合は `npx briefboard serve` と[明示的なモデル設定](../insights-managed-attribution.md)を使います。別機能の `acceptance-review` では設定した OpenAI 互換サーバーに受け入れ基準と作業報告が送信される場合があります。結果は人が確認します。

実装だけを任せる場合は `npx briefboard agents --worker claude --save` を実行し、`npx briefboard serve --agents` で起動します。`claude` の代わりに `codex` または `kimi` も使えます。Claude Code に実装、Codex CLI にレビューを依頼する場合は、代わりに次の 2 行を実行します。

```sh
npx briefboard agents --worker claude --reviewer codex --save
npx briefboard serve --agents
```

## 最初のタスク

1. 「使用例を追加する」というタスクを作り、「バックログ」から「オープン」 に移します。ブリーフは手動で準備します。別の端末で、以下の `T-0001` をカードの ID に置き換えます。
2. `node tools/task.mjs brief T-0001 usage` を実行し、表示されたファイルに背景、方針、作業範囲、確認できる条件を書きます。例えば「README にコマンドと期待する出力を記載する」です。保存後、`node tools/task.mjs status T-0001 ready` を実行します。
3. 「着手可能」のカードを「作業中」に移して確認すると実行が始まります。外部サービスへのコード送信や課金が発生する場合があります。カードでセッションログを確認します。作業用の別ブランチにはコミット済みのファイルが入ります。必要な依存関係をインストールし、共有タスクや Git への書き込みが拒否された場合はアクセス権を確認します。保護機能は維持してください。
4. 「レビュー」で、実装担当だけを設定した場合はレビューセッションを省略します。レビュー担当も設定した場合はレビューセッションを開始し、ログの指摘を読みます。どちらの場合もタスクのブランチの差分を確認し、実装担当の作業ツリーで自分でテストを実行します。プロセスが正常に終了しても承認にはなりません。差し戻すと同じブランチで次の試行が始まります。Kimi の変更を Codex で修正する場合、セッション終了後にボードを停止し、`npx briefboard agents` に `--worker codex --reviewer claude --save --replace` を指定して保存します。`--agents` で再開してから差し戻します。
5. 内容に納得したら、対象ブランチとカード上のマージコマンドを確認し、自分でマージしてから「受け入れる」を選びます。セッション終了後、Ctrl+C でサーバーを停止できます。

## 判断待ちの項目、容量、分析

- **要対応** に回答待ちの項目が集まります。人の判断、レビュー結果、Git のマージは別々に記録されます。
- **ストレージ** には空き容量が表示されます。フォルダーを測る場合は起動前に許可されたローカルディレクトリを `BRIEFBOARD_STORAGE_ROOTS` に指定します。[設定方法](guide.en.md#storage-inventory)を読み、保存前に対象を確認してください。不完全な測定では削除の安全性は判断できません。使い捨てと確認された出力の整理は別途有効にします。
- **インサイト** は対象のルートで `npx briefboard insights enroll` を実行して有効化します。`npx briefboard insights status` で確認し、ローカルボードの Insights を開きます。`npx briefboard insights import` で履歴を確認し、`--apply` を追加して取り込みます。繰り返しても同一記録は重複しません。
- **Codex の直接観測** はプロジェクトにボードを導入せずに使えます。対象を登録してから、プロジェクトの外で `npm install --prefix ./observer-tools briefboard@0.8.0` を実行します。[設定例](../examples/insights-codex-hooks.json)には Windows なら `observer-tools/node_modules/briefboard/bin/insights-codex-hook.cmd`、Linux なら `observer-tools/node_modules/.bin/briefboard insights codex-hook` の絶対パスを指定します。空白を含むパスや一時キャッシュは避けてください。既存のフックを保持し、追加した二つだけを Desktop の Settings → Hooks または CLI の `/hooks` で確認します。同じデータ保存先を使い、登録したルートから新しいセッションを開始します。対応する開始と終了だけが記録されます。Claude と Kimi の直接観測は利用できません。

## プライバシーとトラブル対応

セッションログには機密情報が含まれる場合があります。公開しないでください。分析用の `~/.briefboard/insights-v1` は別の保存先です。既定の保持設定は 365 日、500 MiB です。`BRIEFBOARD_HOME` を使う場合は status で確認してください。匿名化した JSON と CSV も共有前に点検します。料金、トークン、人の介入の記録がなければ不明として扱います。

実行できない場合は Git の初回コミット、CLI のパス、担当設定を確認し、`--agents` で再起動します。ポートが使用中なら起動時の URL または `npx briefboard status` を確認します。認証やアクセス許可は各エージェントで行います。

## 更新、復元、削除

セッション終了後にボードを止め、未追跡ファイルと `.briefboard/installed.json` を含めてバックアップします。`npx briefboard@0.8.0 update` で計画を確認します。競合を確認してから `npx briefboard@0.8.0 update --apply` を実行します。`--force` は避けてください。再度計画と差分を確認します。元に戻す場合は、以前の実行ファイルと対応するマニフェストを一緒に復元します。置き換えられたファイルは `.briefboard/backup/` に保存されています。新規ファイルは個別に確認します。

削除前にプロジェクト ID を控え、各ルートで `npx briefboard insights disable` を実行します。履歴は残ります。追加した二つのフックだけを外します。ボードを停止し、タスクや未マージの変更を保存してください。マニフェストを確認し、変更されていない追加ファイルと指示の追加ブロックだけを削除します。観測パッケージ、担当設定と[ローカル履歴](insights.en.md#storage-and-available-coverage)は必要に応じて別に管理します。
