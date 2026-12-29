[English](start.en.md) · [Русский](start.ru.md) · 日本語

# 既存のプロジェクトに導入してレビューする

ボードだけでも試せます。Codex Desktop のセッションを記録するだけなら、プロジェクトにインストールせずに[観測を設定](workflows.en.md)できます。

## インストール

信頼できる Git プロジェクトで、未保存の変更がないブランチを使います。Node.js 21 以上（22 または 24 を推奨）、npm、ブラウザーが必要です。エージェントや BriefBoard アカウントがなくても使えます。

```sh
npx briefboard
```

ターミナルに表示されたローカル URL を開き、タスクを作成します。Ctrl+C で停止し、次回も同じコマンドを実行します。

初回はサブフォルダーから起動しても Git ルートにボードのファイルが追加されます。変更を確認し、ステージする前にルートの `.gitignore` に `.briefboard/` を自分で追加してください。共有前に別のターミナルでルートから確認できます。

```sh
git check-ignore .briefboard/installed.json
git ls-files .briefboard/
```

最初の確認でパスが表示され、次の確認で何も表示されなければ正常です。追跡済みのローカルファイルがあれば共有前に対処します。エージェント用の作業コピーにはコミット済みのファイルだけが入ります。実行前に最初のコミットが必要です。

## エージェントの設定

Claude Code が実装し、Codex がレビューします。マージする変更は自分で決めます。

各 CLI をインストールし、個別にログインします。「エージェント」で実装とレビューの担当を選び、「保存して有効化」を押します。どちらの役割にも Codex CLI、Claude Code、Kimi CLI を選べます。1 つだけなら「自分でレビューする」を選びます。検出で分かるのは実行ファイルの場所だけです。保存時にモデルは呼び出されません。実行すると外部サービスへのコード送信や課金が発生する場合があります。

初回はタスク、エージェント、Insights のいずれかを選ぶか、この手順をスキップします。タスク管理だけなら Git は不要です。実行には Git プロジェクトが必要です。既に起動している場合は URL を確認します。設定が読み取り専用なら、セッション終了後に `npx briefboard` で再起動します。

**無効にするには？** 「エージェント」で「このボードで無効化」を選びます。設定はプロジェクトごとに保存されます。再起動後に有効な役割を確認してください。保存すると両方の役割が置き換わります。

**タスクごとにターミナルが必要ですか？** 下のフォームだけで準備できます。スクリプトでは `npx briefboard init` で導入し、`npx briefboard serve` で起動できます。ヘルプは `npx briefboard --help` です。CLI で設定する場合は以下を使います。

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

1. 新しいタスクのタイトルに「実行例を追加」と入力し、「作成して指示書を書く」を選びます。期待する結果を書き、受け入れ条件を 1 行に 1 つずつ記入します。例は「README にコマンドと期待される出力がある」です。制約は任意です。
2. 「プレビュー」で確認し、「保存してオープンに移す」を選びます。指示書を読み、依存するタスクを完了してから「承認して着手可能にする」を押します。モデルは不要です。
3. 「作業を開始」を選んで実行を確認します。 外部サービスへのコード送信や課金が発生する場合があります。カードでセッションログを確認します。作業用の別ブランチにはコミット済みのファイルが入ります。必要な依存関係をインストールし、共有タスクや Git への書き込みが拒否された場合はアクセス権を確認します。保護機能は維持してください。
4. 「レビュー」で、実装担当だけを設定した場合はレビューセッションを省略します。レビュー担当も設定した場合はレビューセッションを開始し、ログの指摘を読みます。どちらの場合もタスクのブランチの差分を確認し、実装担当の作業ツリーで自分でテストを実行します。プロセスが正常に終了しても承認にはなりません。差し戻すと同じブランチで次の試行が始まります。Kimi の変更を Codex で修正する場合、セッション終了後にボードを停止し、`npx briefboard agents` に `--worker codex --reviewer claude --save --replace` を指定して保存します。`--agents` で再開してから差し戻します。
5. 内容に納得したら、対象ブランチとカード上のマージコマンドを確認し、自分でマージしてから「受け入れる」を選びます。セッション終了後、Ctrl+C でサーバーを停止できます。

## 判断待ちの項目、容量、分析

- **要対応** に回答待ちの項目が集まります。人の判断、レビュー結果、Git のマージは別々に記録されます。
- **ストレージ** には空き容量が表示されます。フォルダーを測る場合は起動前に許可されたローカルディレクトリを `BRIEFBOARD_STORAGE_ROOTS` に指定します。[設定方法](guide.en.md#storage-inventory)を読み、保存前に対象を確認してください。不完全な測定では削除の安全性は判断できません。使い捨てと確認された出力の整理は別途有効にします。
- **インサイト** は初期設定でオフです。対象プロジェクトでボードからの実行を選択するか、ルートで `npx briefboard insights consent --enable managed` を実行します。`npx briefboard insights status` で設定と保存先を確認できます。履歴の取り込みは別の操作です。
- **ボード外のセッション** を記録するには、プロジェクトのルートで `npx briefboard insights consent --enable claude` を実行します。Codex または Kimi CLI の場合は `claude` を `codex` または `kimi` に置き換えます。プロジェクト外の固定ディレクトリで `npm install --prefix ./observer-tools briefboard@0.8.2` を実行します。設定をバックアップしてから `./observer-tools/node_modules/.bin/briefboard insights hooks install claude` でフックを追加します。ツールが確認を求めたらコマンドを確認して承認し、新しいセッション後に最終受信時刻を確認します。直接のトークン計測は対応する Codex のリクエストのみです。料金は不明な場合があります。
- **停止** するにはプロジェクトのルートで `npx briefboard insights consent --disable claude` を実行します。フックの削除はインストールした場所で `hooks install` を `hooks remove` に置き換えます。そのフックを使う全プロジェクトに影響します。[エクスポート、保存期間と削除](insights.en.md#storage-and-available-coverage)。

## プライバシーとトラブル対応

セッションログには機密情報が含まれる場合があります。公開しないでください。分析用の `~/.briefboard/insights-v1` は別の保存先です。既定の保持設定は 365 日、500 MiB です。`BRIEFBOARD_HOME` を使う場合は status で確認してください。匿名化した JSON と CSV も共有前に点検します。料金、トークン、人の介入の記録がなければ不明として扱います。

実行できない場合は Git の初回コミット、CLI のパス、担当設定を確認し、「エージェント」で保存済みの設定を有効にします。ポートが使用中なら起動時の URL または `npx briefboard status` を確認します。認証やアクセス許可は各エージェントで行います。

## 更新、復元、削除

旧バージョンのフックを一時停止し、設定をバックアップします。古いフックと各プロジェクトのツールは個別の許可に対応していません。両方を更新し、プロジェクトごとに設定を確認してください。新しい収集元は明示的に選択するまでオフです。

セッション終了後にボードを止め、未追跡ファイルと `.briefboard/installed.json` を含めてバックアップします。`npx briefboard@0.8.2 update` で計画を確認します。競合を確認してから `npx briefboard@0.8.2 update --apply` を実行します。`--force` は避けてください。再度計画と差分を確認します。元に戻す場合は、以前の実行ファイルと対応するマニフェストを一緒に復元します。置き換えられたファイルは `.briefboard/backup/` に保存されています。新規ファイルは個別に確認します。

削除前にプロジェクト ID を控え、各ルートで `npx briefboard insights disable` を実行します。履歴は残ります。追加した BriefBoard のフックだけを外します。ボードを停止し、タスクや未マージの変更を保存してください。マニフェストを確認し、変更されていない追加ファイルと指示の追加ブロックだけを削除します。観測パッケージ、担当設定と[ローカル履歴](insights.en.md#storage-and-available-coverage)は必要に応じて別に管理します。
