# BriefBoard

[English](https://github.com/shinKatana0/briefboard/blob/main/README.md) · [Русский](https://github.com/shinKatana0/briefboard/blob/main/doc/locales/README.ru.md) · 日本語

*リリースの間は [英語版 README](https://github.com/shinKatana0/briefboard/blob/main/README.md) が先に更新されます。*

**Git プロジェクトで AI コーディングエージェントの作業を管理するローカルボードです。** Claude Code に実装を任せ、Codex CLI や Kimi CLI にブランチのレビューを依頼できます。マージするかどうかは自分で決めます。端末を閉じても、次回はカードから作業内容を確認できます。

[![サンプルプロジェクト Harbor のタスク一覧](https://raw.githubusercontent.com/shinKatana0/briefboard/main/doc/screenshots/board-light.png)](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## 既存のプロジェクトで試す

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

## 実装とレビューを分ける

Claude Code が実装し、Codex がレビューします。マージする変更は自分で決めます。

各 CLI をインストールし、個別にログインします。「エージェント」で実装とレビューの担当を選び、「保存して有効化」を押します。どちらの役割にも Codex CLI、Claude Code、Kimi CLI を選べます。1 つだけなら「自分でレビューする」を選びます。検出で分かるのは実行ファイルの場所だけです。保存時にモデルは呼び出されません。実行すると外部サービスへのコード送信や課金が発生する場合があります。

1. 新しいタスクのタイトルに「実行例を追加」と入力し、「作成して指示書を書く」を選びます。期待する結果を書き、受け入れ条件を 1 行に 1 つずつ記入します。例は「README にコマンドと期待される出力がある」です。制約は任意です。
2. 「プレビュー」で確認し、「保存してオープンに移す」を選びます。指示書を読み、依存するタスクを完了してから「承認して着手可能にする」を押します。モデルは不要です。
3. 「作業を開始」を選んで実行を確認します。 ログで進捗を確認します。レビュー担当を起動するか、自分で差分を確認します。テストし、必要なら修正を依頼します。自分でマージしてから承認します。

[最初の指示書、エージェント設定、手動レビュー](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.ja.md) · [活用例（英語）](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/workflows.en.md) · [画面一覧](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## 複数の作業を確認する

- **Attention** には判断が必要な依頼が集まります。
- **Storage** で空き容量と指定したフォルダーのサイズを確認できます。削除には別途許可が必要です。
- **[Insights](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/insights.en.md)** ボードから実行した作業と、Codex、Claude Code、Kimi CLI で直接始めたセッションを確認できます。比較する前に、モデル、時間、トークン数が記録された範囲をご確認ください。

### 記録する情報は自分で選べます

アカウント登録は不要です。BriefBoard に利用統計が送信されることはありません。初期設定では収集はオフです。プロジェクトごとに記録するツールを選べます。分析データはこの端末に保存され、プロンプトやソースコードは含まれません。AI プロバイダーのデータ処理や料金は各社の条件に従います。[収集の停止とデータの削除](https://github.com/shinKatana0/briefboard/blob/main/PRIVACY.md)。

タスクとブリーフは `doc/` 内の Markdown です。`.briefboard/` のログは公開しないでください。任意の分析データは既定で `~/.briefboard/insights-v1` に保存されます。クラウドサーバーは不要です。Windows と Linux で検証しており、macOS は未検証です。

[更新と削除](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.ja.md) · [ガイド](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/guide.ja.md) · [セキュリティ](https://github.com/shinKatana0/briefboard/blob/main/SECURITY.md) · [変更履歴](https://github.com/shinKatana0/briefboard/blob/main/CHANGELOG.md)

<details>
<summary>Claude Code のカスタムコマンド例</summary>

ブリーフ作成、実装、レビューの順に Bash の例を示します。それぞれ別のサーバーを起動します。プリセットの代わりに使う場合は、権限、テストコマンド、利用料金を確認してください。

`BRIEFBOARD_WATCHDOG_MS` の最小値と既定値は `10000` ミリ秒です。`0` も最小値に引き上げられます。停止するには `off` を指定します。表示されるメッセージは `Write "off" to stop the board asking git at all.` です。

```bash
BRIEFBOARD_SESSION_CMD='claude -p "Take task {id} from doc/backlog.md and act per agents/ORCHESTRATOR.md.
First read the task and its whole description.
If the requirements are clear: write the brief into doc/brief/ and set the task to ready.
If you have even one substantive question: do NOT set ready. Append a section titled
### Session questions
to the end of the task description, one concrete answerable question per bullet, leave the task in open, and stop.
Never invent an answer for the user, and never bury a doubt in the text of the brief.
If that section is already there and now carries answers: take them into account, write the brief, set ready."
--allowedTools "Read,Glob,Grep,Edit(doc/brief/**),Bash(node tools/task.mjs:*)"' \
  node server/server.js
```

```bash
BRIEFBOARD_WORKER_CMD='claude -p "Implement task {id} from doc/backlog.md per agents/WORKER.md.
You are ALREADY isolated: the board started you in your own git worktree on branch task/{id}. Do not create another worktree or switch branches.
Your worktree was made from the last commit, so a brief written minutes ago and not yet committed is NOT in it. Read the task and its briefs from the SHARED checkout, whose path the board puts in AGENTBOARD_ROOT — print it with: printenv AGENTBOARD_ROOT
node tools/task.mjs show {id}
Then read ALL the briefs it lists, at $AGENTBOARD_ROOT/doc/brief/{id}-*.md — those files, never the doc/brief inside your worktree; do not copy them into it and do not commit them.
Implement exactly what they describe — nothing beyond their scope. Cover the change with tests, and commit each finished piece on your branch as you go — a session cut off by a limit loses everything uncommitted.
Do NOT set the task to in_progress: the drop on the board already did that.
Write the status and your report with the CLI below — it already writes to the backlog of the SHARED checkout, never to the copy inside your worktree, so it needs no path and no environment prefix:
node tools/task.mjs status {id} review
Put the report there with the same CLI, using the note command shown in agents/WORKER.md step 3 — never by editing doc/backlog.md.
Your branch must contain no changes to doc/backlog.md at all.
Anything you find along the way that deserves a card of its own — a bug, a missing capability, scope left outside this task, an external blocker — is filed as a SEPARATE task with the same CLI, with the type that fits it. Do not fix it quietly, do not widen your task, and do not leave it only in the report; file it and carry on:
node tools/task.mjs add --type bug|feature|external --priority Major --title ... --desc Found while working on {id}
If the briefs are unclear or contradictory: do NOT guess and do NOT set review. Append a section titled
### Session questions
to the end of the task description with that same note command, one concrete answerable question per bullet, leave the task in in_progress, and stop.
If that section is already there and now carries answers: take them into account and carry the work on.
If a brief asks you to check how something looks, look: this takes a picture of the board and prints its path, and you read the png like any other file.
node tools/screenshot.mjs --lang en"
--allowedTools "Read,Glob,Grep,Edit(**),Bash(printenv:*),Bash(git:*),Bash(node tools/task.mjs:*),Bash(node tools/screenshot.mjs:*),Bash(npm test),Bash(npm run:*),Bash(node --test:*)"
--disallowedTools "Edit(doc/backlog.md)"' \
  node server/server.js
```

```bash
BRIEFBOARD_REVIEW_CMD='claude -p "Review task {id} of this project and write a verdict.
The board started you in the project directory — do not create a worktree and do not switch branches. Its path is in AGENTBOARD_ROOT: printenv AGENTBOARD_ROOT
The --full below is what prints the worker report, which you are reviewing; without it show leaves reports out:
node tools/task.mjs show {id} --full
Read ALL the briefs it lists, at $AGENTBOARD_ROOT/doc/brief/{id}-*.md
The work is on branch task/{id}. Read what it changed, without checking anything out:
git log --oneline HEAD..task/{id}
git diff HEAD...task/{id}
Run the tests on that branch in the worktree the worker left behind, which is that branch checked out:
cd .briefboard/worktrees/{id} && npm test
If that directory is not there, do not test something else — say so in the verdict.
Write your verdict with this CLI, and it is your ONLY output. The text comes from stdin, so use a heredoc as agents/WORKER.md step 3 shows:
node tools/task.mjs note {id} --section '\''Review verdict'\'' --text -
Say in it: which acceptance criteria of the briefs are met and which are not, what the tests did, what you would change, and plainly whether you would merge it.
Do NOT set any status, done least of all. Do NOT merge, do NOT rebase, do NOT delete the worktree. You have no permission to write code, and that is deliberate: report what you found, do not repair it.
If the briefs or the diff leave you unable to judge: append a section titled
### Session questions
with that same note command, one concrete answerable question per bullet, leave the task in review, and stop.
A criterion about how something looks is judged by looking, not by reading the diff — this photographs the board and prints the path of the png, which you read like any other file:
node tools/screenshot.mjs --lang en"
--allowedTools "Read,Glob,Grep,Bash(printenv:*),Bash(cd:*),Bash(git log:*),Bash(git diff:*),Bash(git show:*),Bash(git status:*),Bash(git branch:*),Bash(node tools/task.mjs:*),Bash(node tools/screenshot.mjs:*),Bash(npm test),Bash(npm run:*),Bash(node --test:*)"
--disallowedTools "Edit,Write,NotebookEdit"' \
  node server/server.js
```

[doc/producer-contract.md](../producer-contract.md)

</details>

[コントリビュート](https://github.com/shinKatana0/briefboard/blob/main/CONTRIBUTING.md) · [MIT](https://github.com/shinKatana0/briefboard/blob/main/LICENSE)
