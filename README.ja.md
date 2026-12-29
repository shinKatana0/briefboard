# BriefBoard

[English](https://github.com/shinKatana0/briefboard/blob/main/README.md) · [Русский](https://github.com/shinKatana0/briefboard/blob/main/README.ru.md) · 日本語

*リリースの間は [英語版 README](https://github.com/shinKatana0/briefboard/blob/main/README.md) が先に更新されます。*

**Git プロジェクトで AI コーディングエージェントの作業を管理するローカルボードです。** Claude Code に実装を任せ、Codex CLI や Kimi CLI にブランチのレビューを依頼できます。マージするかどうかは自分で決めます。端末を閉じても、次回はカードから作業内容を確認できます。

[![サンプルプロジェクト Harbor のタスク一覧](https://raw.githubusercontent.com/shinKatana0/briefboard/main/doc/screenshots/board-light.png)](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## 既存のプロジェクトで試す

ブラウザ、npm、Node.js 21 以降（22 または 24 を推奨）を用意します。初回コミットがあり、未保存の変更がない信頼できる Git リポジトリのルートで作業します。ログが Git に入らないよう、ルートの `.gitignore` に `.briefboard/` を手動で追加します。

```sh
npx briefboard init
git check-ignore .briefboard/installed.json
git ls-files .briefboard/
```

最初の確認ではパスが表示され、次の確認では何も表示されないのが正常です。追跡済みのファイルがあれば、共有する前に確認してください。`AGENTS.md` と `CLAUDE.md` の追記を含めて差分を確認し、共有するボードのファイルだけをコミットします。

```sh
npx briefboard serve
```

端末の URL を開き、「README に実行例を追加する」というタスクを作成して Open に移します。エージェントや BriefBoard アカウントは不要です。Ctrl+C で停止し、同じコマンドで再開できます。

## 実装とレビューを分ける

ボードを停止し、各 CLI をインストールしてログインします。Windows のプリセットにはプロジェクト外のネイティブ .exe が必要です。検出しても認証状態は確認できません。設定を保存してもモデルは呼び出されません。

```sh
npx briefboard agents
npx briefboard agents --worker claude --reviewer codex --save
npx briefboard serve --agents
```

どちらの役割にも `kimi` を指定できます。自分でレビューする場合は実装担当だけを設定します。エージェントを起動すると外部サービスへのコード送信や課金が発生する場合があります。

1. [ブリーフを作成してタスクを「着手可能」に変更](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.ja.md)し、「README にコマンドと期待する出力がある」などの確認条件を書きます。
2. 準備ができたカードを作業中に移し、開始を確認します。実装担当は別の Git 作業ツリーで作業します。ログで進捗を確認できます。
3. レビューを開始し、ログの指摘と差分を確認してテストします。必要なら差し戻します。最後に自分でマージして承認します。

[活用例（英語）](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/workflows.en.md) · [画面一覧](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## 複数の作業を確認する

- **Attention** には判断が必要な依頼が集まります。
- **Storage** で空き容量と指定したフォルダーのサイズを確認できます。削除には別途許可が必要です。
- **[Insights](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/insights.en.md)** は登録したプロジェクトの実行履歴を表示します。Codex Desktop と CLI ではフックを承認するとボード外のセッションも記録できます。Claude と Kimi の直接観測には対応していません。使用量や費用が不明な場合は不明のままです。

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

[doc/producer-contract.md](doc/producer-contract.md)

</details>

[コントリビュート](https://github.com/shinKatana0/briefboard/blob/main/CONTRIBUTING.md) · [MIT](https://github.com/shinKatana0/briefboard/blob/main/LICENSE)
