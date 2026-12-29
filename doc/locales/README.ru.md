# BriefBoard

[English](https://github.com/shinKatana0/briefboard/blob/main/README.md) · Русский · [日本語](https://github.com/shinKatana0/briefboard/blob/main/doc/locales/README.ja.md)

*Между выпусками первым обновляется [английский README](https://github.com/shinKatana0/briefboard/blob/main/README.md).*

**Локальная доска для работы с ИИ-агентами в вашем Git-проекте.** Поручите задачу Claude Code, попросите Codex CLI или Kimi CLI проверить ветку и решите, что стоит принять. Когда вернётесь к задаче, в карточке останутся задание, ход работы и замечания.

[![Задачи учебного проекта Harbor от бэклога до ревью](https://raw.githubusercontent.com/shinKatana0/briefboard/main/doc/screenshots/board-light.png)](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## Попробуйте в своём проекте

Откройте свой Git-проект на чистой ветке. Понадобятся Node.js 21 или новее (лучше 22 или 24), npm и браузер. Можно начать без агента и без учётной записи BriefBoard.

```sh
npx briefboard
```

Откройте адрес из терминала и нажмите «Новая задача». Для остановки нажмите Ctrl+C. В следующий раз запустите ту же команду.

При первом запуске BriefBoard добавит файлы доски в корень репозитория, даже если вы открыли вложенную папку. Проверьте изменения. До индексации добавьте `.briefboard/` в корневой `.gitignore` вручную. Перед отправкой изменений проверьте из корня проекта в другом терминале, что локальные данные не попадут в Git.

```sh
git check-ignore .briefboard/installed.json
git ls-files .briefboard/
```

Первая команда должна показать путь к файлу, вторая ничего не выводит. Если Git уже отслеживает локальные данные, разберитесь с ними до отправки изменений. Исполнителю нужен первый коммит. В его рабочую копию попадают только закоммиченные файлы.

## Один агент пишет код, второй проверяет

Поручите задачу Claude Code, а проверку — Codex. Решение о слиянии остаётся за вами.

Установите нужные CLI и войдите в каждый отдельно. Откройте «Агенты», назначьте исполнителя и проверяющего, нажмите «Сохранить и включить». Для обеих ролей доступны Codex CLI, Claude Code и Kimi CLI. С одним агентом выберите «Проверю самостоятельно». Доска находит программу, но не проверяет вход. Сохранение не вызывает модель. При запуске сеанса поставщик может получить код и списать оплату.

1. Выберите «Новая задача», введите «Добавить пример запуска» и нажмите «Создать и составить задание». Опишите результат. Каждый критерий укажите с новой строки. Например, «В README есть команда и ожидаемый вывод». При необходимости добавьте ограничения.
2. Нажмите «Предпросмотр», затем «Сохранить в „Открыта“». Прочитайте задание и нажмите «Одобрить и подготовить к работе». Сначала закройте блокирующие задачи. Модель для этого не нужна.
3. Нажмите «Начать работу» и подтвердите запуск. Следите за журналом в карточке. На этапе ревью запустите проверяющего или проверьте изменения сами. Прогоните тесты. При необходимости верните задачу на доработку. Выполните слияние самостоятельно и примите результат.

[Первое задание, настройка агентов и ручная проверка](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.ru.md) · [Шесть сценариев](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/workflows.ru.md) · [Светлая и тёмная темы](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/gallery.md)

## Когда в работе несколько задач

- **Attention** собирает вопросы, по которым агентам нужно ваше решение.
- **Storage** показывает свободное место и размер выбранных каталогов. Для очистки нужно отдельное разрешение.
- **[Insights](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/insights.en.md)** Сравнивайте запуски с доски с сеансами, которые вы открыли сами в Codex, Claude Code или Kimi CLI. Перед сравнением проверьте, для каких сеансов известны модель, длительность и расход токенов.

### Вы решаете, что сохранять

Регистрация не нужна. BriefBoard не получает вашу статистику. Сбор выключен по умолчанию. Вы сами выбираете источники для каждого проекта. Аналитика хранится на этом компьютере, без запросов к моделям и исходного кода. У провайдеров свои условия обработки данных и оплаты. [Как отключить наблюдение и удалить данные](https://github.com/shinKatana0/briefboard/blob/main/PRIVACY.md).

Задачи и задания хранятся в Markdown в `doc/`. Не публикуйте журналы из `.briefboard/`. Если включить аналитику, по умолчанию она хранится в `~/.briefboard/insights-v1`. Для доски не нужен облачный сервер. Проверены Windows и Linux. macOS не проверяли.

[Обновление и удаление](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/start.ru.md) · [Руководство](https://github.com/shinKatana0/briefboard/blob/main/doc/guide/guide.ru.md) · [Безопасность](https://github.com/shinKatana0/briefboard/blob/main/SECURITY.md) · [История версий](https://github.com/shinKatana0/briefboard/blob/main/CHANGELOG.md)

<details>
<summary>Примеры собственных команд Claude Code</summary>

Вместо готовых настроек можно задать команды для подготовки задания, исполнения и ревью. Каждый пример запускает отдельную доску из Bash. Проверьте права на изменение файлов и запуск команд, замените тесты на подходящие для проекта. Учитывайте возможные расходы на вызовы агента.

`BRIEFBOARD_WATCHDOG_MS` задаёт интервал проверки Git. Минимум и значение по умолчанию составляют `10000` мс. `0` увеличивается до минимума. Для отключения укажите `off`. Подсказка программы звучит так: `Write "off" to stop the board asking git at all.`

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

[Как участвовать](https://github.com/shinKatana0/briefboard/blob/main/CONTRIBUTING.md) · [MIT](https://github.com/shinKatana0/briefboard/blob/main/LICENSE)
