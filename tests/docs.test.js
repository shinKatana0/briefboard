'use strict';

// T-0106: translations are written once per release, not in every task. The rule
// only holds if the two things that carry it stay in place — the header notice
// that warns the reader about the lag, and the release step that ends it — so
// they are asserted here rather than trusted to memory.
// Run with: npm test

require('./helpers/env.js');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { skipOutsideExport } = require('./helpers/public-tree.js');
const { tempDir } = require('./helpers/tmp.js');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

// Everything above the first `##` section: the title, the language switcher, the
// badges, and the notice under test.
const header = (text) => text.split('\n## ')[0];

describe('translated docs warn that they lag behind English (T-0106)', () => {
  const TRANSLATIONS = [
    ['doc/locales/README.ru.md', 'README.md'],
    ['doc/locales/README.ja.md', 'README.md'],
    ['doc/guide/guide.ru.md', 'guide.en.md'],
    ['doc/guide/guide.ja.md', 'guide.en.md'],
  ];

  for (const [file, english] of TRANSLATIONS) {
    it(`${file}: the header points at ${english} as the leading version`, () => {
      // An italic run in the header, naming the English document. The language
      // switcher links to it too, which is why the notice has to be the emphasised
      // one — that is what distinguishes it from a plain navigation line.
      const notices = header(read(file)).match(/\*[^*]+\*/g) || [];
      assert.ok(
        notices.some((notice) => notice.includes(english)),
        `${file} must open with a notice naming ${english} as the version that leads`
      );
    });
  }
});

// T-0113: `.claude/agents/worker.md` is the Claude Code entry point for the
// same protocol — frontmatter, the whole of agents/WORKER.md, then a tail about
// being a subagent. Kept as two files, they drift, and a rule fixed in one of
// them reaches only half the workers.
describe('the worker protocol is one document, in both of its copies', () => {
  const WORKER = 'agents/WORKER.md';
  const CLAUDE_WORKER = '.claude/agents/worker.md';

  it(`${CLAUDE_WORKER} carries the whole body of ${WORKER}`, () => {
    assert.ok(
      read(CLAUDE_WORKER).includes(read(WORKER).trim()),
      `${CLAUDE_WORKER} must contain ${WORKER} verbatim — regenerate it with \`npm run sync:worker-agent\` instead of editing one side`
    );
  });

  it('both send the worker to the shared checkout for the briefs', () => {
    for (const file of [WORKER, CLAUDE_WORKER]) {
      const text = read(file);
      assert.match(text, /\$AGENTBOARD_ROOT\/doc\/brief\//, `${file} must name the shared checkout's brief path`);
      assert.match(text, /T-0113/, `${file} must keep the reason with the rule`);
    }
  });
});

// T-0126: a worker session started from the board runs under a permission rule
// that matches `node tools/task.mjs …` and nothing in front of it — an env prefix
// makes the rule fail to match, and the command is blocked with nobody to approve
// it (measured twice: T-0107, T-0112). So every command the protocol shows has to
// exist in the prefix-free form as well. The `add` that files a finding was the
// one left prefix-only, and it is the worst one to lose: a blocked status still
// leaves a stuck card on the board, a finding that never reaches the backlog
// leaves nothing at all.
describe('every task.mjs command the worker protocol shows exists prefix-free (T-0126)', () => {
  const WORKER_DOCS = ['agents/WORKER.md', '.claude/agents/worker.md'];

  // `node tools/task.mjs <sub>` with no assignment in front of it, either as a
  // line of a code block or inline in backticks.
  const showsPlain = (text, sub) =>
    new RegExp(String.raw`(^|\n|\x60)node tools/task\.mjs ${sub}\b`).test(text);

  for (const file of WORKER_DOCS) {
    it(`${file}: status, note, add and show are each shown without a prefix`, () => {
      const text = read(file);
      for (const sub of ['status', 'note', 'add', 'show']) {
        assert.ok(showsPlain(text, sub), `${file} must show \`node tools/task.mjs ${sub}\` with no env prefix`);
      }
    });

    // The generalisation of the bug rather than the one instance of it: a
    // prefixed example is fine (a dispatched subagent has no variable in its
    // environment), but never as the only form of that subcommand.
    it(`${file}: no subcommand is documented only in its prefixed form`, () => {
      const text = read(file);
      const prefixed = text.matchAll(/AGENTBOARD_ROOT=[^\n]*?node tools\/task\.mjs (\w+)/g);
      const seen = new Set();
      for (const match of prefixed) seen.add(match[1]);
      assert.ok(seen.size > 0, `${file} must still show the subagent form somewhere`);
      for (const sub of seen) {
        assert.ok(
          showsPlain(text, sub),
          `${file} shows \`${sub}\` only with an env prefix — a board session cannot run that`
        );
      }
    });

    // T-0126, third part: workers already file findings that are not bugs
    // (T-0109 was a piece of scope carried out of T-0107 as a `feature`). The
    // rule said "a new problem" and the example hard-coded `--type bug`.
    it(`${file}: the finding rule covers more than bugs and names what not to do`, () => {
      const text = read(file);
      const start = text.indexOf('### 2. Implement');
      const end = text.indexOf('### 3. Submit for review');
      assert.ok(start !== -1 && end > start, `${file} must keep step 2 and step 3`);
      const step2 = text.slice(start, end);

      assert.match(step2, /finding/i, 'the rule is about findings, not only problems');
      for (const type of ['feature', 'bug', 'external']) {
        assert.match(step2, new RegExp(`\\b${type}\\b`), `step 2 must name the \`${type}\` type as a choice`);
      }
      assert.match(step2, /--type/, 'the type is chosen for the finding');
      // The three ways a finding is lost, all of which look like work at the time.
      assert.match(step2, /quietly|silent/i, 'not a quiet fix');
      assert.match(step2, /widen|scope/i, 'not a widened scope');
      assert.match(step2, /report/i, 'not only a line in the report');
    });
  }
});

// T-0126, second part: a rule left as a reference is followed worse than one
// written into the prompt. The shipped worker prompt spelled out the question
// protocol and said nothing about filing a finding, so a session that found one
// had to go looking for the rule in a file it was merely pointed at.
describe('the shipped worker prompt carries the finding rule (T-0126)', () => {
  // English docs only: the translations are written once per release (T-0106).
  for (const file of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${file}: the worker prompt tells the session to file a finding as its own task`, () => {
      const text = read(file);
      const prompt = /BRIEFBOARD_WORKER_CMD='[\s\S]*?'\s*\\\n\s*node server\/server\.js/.exec(text);
      assert.ok(prompt, `${file} must ship a ready-to-copy BRIEFBOARD_WORKER_CMD`);
      const body = prompt[0];

      assert.match(body, /node tools\/task\.mjs add\b/, 'the command that files it');
      assert.match(body, /--type[^\n]*feature/, 'a finding is not only a bug');
      assert.match(body, /--type[^\n]*external/, 'an external blocker is a finding too');
      assert.match(body, /separate task/i, 'it becomes a card of its own');
      // The prompt has to close the three exits, not just mention the command.
      assert.match(body, /quietly|silently/i, 'not a quiet fix');
      assert.match(body, /widen/i, 'not a widened scope');
      assert.match(body, /only in the report/i, 'not only a line in the report');
      // And it must stay runnable by the session: no env prefix anywhere (T-0118).
      assert.ok(!body.includes('AGENTBOARD_ROOT='), 'the prompt must ask for no env prefix');
    });
  }
});

// T-0172: the protocol said nothing about intermediate commits while the shipped
// prompt asked to "commit on your branch" — one commit, at the end. The protocol
// won: of three worker sessions killed by a usage limit in one day, two had
// changed files and not a single commit. Both texts are asserted here, because a
// rule that lives in only one of them is exactly the state that failed.
describe('the worker is told to commit as it goes (T-0172)', () => {
  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: step 2 asks for commits along the way, with both reasons`, () => {
      const text = read(file);
      const start = text.indexOf('### 2. Implement');
      const end = text.indexOf('### 3. Submit for review');
      assert.ok(start !== -1 && end > start, `${file} must keep step 2 and step 3`);
      const step2 = text.slice(start, end);

      assert.match(step2, /as you go/i, 'the cadence is named');
      assert.match(step2, /not once at the end|single commit at the end/i, 'against what it replaces');
      // The first reason: the session is taken away from you mid-task.
      assert.match(step2, /\b(limit|timeout)\b/i, 'a session ends without asking');
      // The second, less obvious one: the directory is taken away from you, and
      // only if you behaved well and rolled your prototype back (T-0133).
      assert.match(step2, /worktree[\s\S]{0,160}(clean|delet|remov)/i, 'an unchanged worktree can be cleaned up');
      assert.match(step2, /T-0133/, 'the observation stays with the rule');
      // And the new rule must not read as leave to commit the shared backlog.
      assert.match(step2, /doc\/backlog\.md/, 'committing often does not loosen T-0079');
    });
  }

  for (const file of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${file}: the shipped prompt no longer implies one commit before review`, () => {
      const text = read(file);
      const prompt = /BRIEFBOARD_WORKER_CMD='[\s\S]*?'\s*\\\n\s*node server\/server\.js/.exec(text);
      assert.ok(prompt, `${file} must ship a ready-to-copy BRIEFBOARD_WORKER_CMD`);
      const body = prompt[0];

      assert.match(body, /commit/i, 'the prompt still asks for commits');
      assert.match(body, /as you go/i, 'and asks for them while the work happens');
      assert.match(body, /\b(lose|loses|lost)\b/i, 'with the reason on the same line');
      assert.ok(
        !/commit on your branch\./.test(body),
        'the sentence that read as a single commit before review is gone'
      );
    });
  }
});

// T-0121: a run profile takes two steps — declaring the values AND putting
// {profile} into your own command template — and the ready-to-copy commands
// deliberately have no placeholder. Told in two separate paragraphs, that reads
// as one step, and the reader ends up with a selector that reaches nothing. The
// pair has to stay in the same section, with an example.
describe('the run profile is documented as both of its steps (T-0121)', () => {
  // From the "run profile" heading to the next heading of any level.
  function profileSection(file) {
    const text = read(file);
    const start = text.search(/^#{2,4} .*run profile/im);
    assert.notStrictEqual(start, -1, `${file} must have a run profile section`);
    const rest = text.slice(start);
    const afterHeading = rest.indexOf('\n');
    const end = rest.slice(afterHeading).search(/\n#{2,4} /);
    return end === -1 ? rest : rest.slice(0, afterHeading + end);
  }

  for (const file of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${file}: the declaration and the placeholder are named together`, () => {
      const section = profileSection(file);
      assert.match(section, /BRIEFBOARD_PROFILES/, 'the declaration step');
      assert.match(section, /BRIEFBOARD_SESSION_CMD/, 'the briefing template');
      assert.match(section, /BRIEFBOARD_WORKER_CMD/, 'the worker template');
      assert.match(section, /\{profile\}/, 'the placeholder the reader has to add');
    });

    it(`${file}: an example command with the placeholder is right there`, () => {
      const blocks = profileSection(file).match(/```bash\n[\s\S]*?```/g) || [];
      assert.ok(
        blocks.some((b) => b.includes('{profile}') && b.includes('BRIEFBOARD_PROFILES')),
        `${file} must show a runnable example carrying both halves`
      );
    });
  }
});

describe('the rule that produces the lag, and the step that ends it (T-0106)', () => {
  it('CONTRIBUTING.md keeps tasks to the English docs and exempts the UI strings', () => {
    const text = read('CONTRIBUTING.md');
    assert.match(text, /README\.ru\.md/);
    assert.match(text, /doc\/guide\/guide\.en\.md/);
    assert.match(text, /RELEASING\.md/);
    // Without this carve-out the rule would hold a translated button back until
    // the next release, which is a product bug, not a documentation lag.
    assert.match(text, /i18n/);
  });

  // RELEASING.md is the private repo's release checklist and the export drops it,
  // so in the public tree there is no file to read (T-0252). Skipped on a positive
  // marker of that tree, never on "the file is missing" — deleted here by accident,
  // RELEASING.md must make this fail, not fall silent.
  it('RELEASING.md translates before it bumps the version and publishes', { skip: skipOutsideExport('RELEASING.md') }, () => {
    const text = read('RELEASING.md');
    const translate = text.indexOf('README.ru.md');
    const bump = text.indexOf('Bump `package.json` version');
    const publish = text.indexOf('npm publish');

    assert.notStrictEqual(translate, -1, 'RELEASING.md must carry the translation step');
    assert.notStrictEqual(bump, -1);
    assert.notStrictEqual(publish, -1);
    // After the bump or the publish, the step would translate a release that has
    // already shipped.
    assert.ok(translate < bump, 'the translation step must come before the version bump');
    assert.ok(translate < publish, 'the translation step must come before the publish');
  });
});

// T-0115: streaming output is a property of one agent CLI, so it is documented
// as an alternative and the ready-to-copy commands stay plain. The two caveats
// are the whole reason to write it down: the flags belong to that CLI, and the
// log turns into JSON the board deliberately does not render.
describe('the streaming variant is documented as a variant (T-0115)', () => {
  // From the heading that introduces the empty log to the next heading.
  function streamingSection(file) {
    const text = read(file);
    const start = text.search(/^#{3,4} .*empty log/im);
    assert.notStrictEqual(start, -1, `${file} must explain an empty log under a live session`);
    const rest = text.slice(start);
    const afterHeading = rest.indexOf('\n');
    const end = rest.slice(afterHeading).search(/\n#{2,4} /);
    return end === -1 ? rest : rest.slice(0, afterHeading + end);
  }

  for (const file of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${file}: shows the streaming flags with both caveats`, () => {
      const section = streamingSection(file);
      assert.match(section, /--output-format stream-json/, 'the flag itself');
      assert.match(section, /--include-partial-messages/);
      assert.match(section, /JSON/, 'the log becomes JSON in that mode');
      assert.match(section, /CLI/, 'the flags belong to one agent CLI');
      assert.match(section, /\b(variant|option)\b/i, 'presented as an alternative');
    });

    it(`${file}: the default ready-to-copy commands stay plain`, () => {
      const blocks = (read(file).match(/```bash\n[\s\S]*?```/g) || []).filter((b) =>
        /BRIEFBOARD_(SESSION|WORKER)_CMD/.test(b)
      );
      // `stream-json` and not `--output-format`: since T-0152 a second command
      // carries `--output-format json`, for the other reason to leave text mode
      // — printing a token count the board can read. Both are variants of the
      // plain default, and each is named once.
      const streaming = blocks.filter((b) => b.includes('stream-json'));
      const nonDefault = blocks.filter((b) => b.includes('--output-format'));
      assert.ok(blocks.length > nonDefault.length, `${file} must keep commands without the flag`);
      assert.strictEqual(streaming.length, 1, 'streaming appears once, as the variant');
    });
  }
});

// T-0152: three gaps found by walking the docs as a user with a Flutter project
// and an agent that is not Claude Code. Each of them reads as documentation
// prose, which is exactly why they are asserted: prose is what gets rewritten
// for tone in a later pass, and the fact inside it goes missing.
const ENGLISH_DOCS = ['README.md', 'doc/guide/guide.en.md'];

// A heading and everything under it, up to the next heading of the same level or
// higher — so subsections written under it stay in.
function section(file, heading) {
  const text = read(file);
  const start = text.search(heading);
  assert.notStrictEqual(start, -1, `${file} must have a section matching ${heading}`);
  const level = /^#+/.exec(text.slice(start))[0].length;
  const rest = text.slice(start);
  const afterHeading = rest.indexOf('\n');
  const end = rest.slice(afterHeading).search(new RegExp(`\\n#{2,${level}} `));
  return end === -1 ? rest : rest.slice(0, afterHeading + end);
}

describe('an isolated worktree is documented as empty, with the way out (T-0152)', () => {
  for (const file of ENGLISH_DOCS) {
    it(`${file}: the isolation section says a worktree has nothing installed`, () => {
      const text = section(file, /^#{3,4} .*isolated sessions/im);

      assert.match(text, /node_modules/, 'the emptiness is named concretely, not implied');
      assert.match(text, /BRIEFBOARD_SETUP_CMD/, 'the supported answer is named where the problem is');
      // T-0150 prepares a worktree; it does not know your stack and does not
      // install anything you did not declare. Promising more than that is the
      // failure this assertion exists against.
      assert.match(text, /\b(declare|declared)\b/i, 'the command is the user\'s to give');
      assert.match(text, /\b(price|cost|costs)\b/i, 'what it costs is named');
      assert.match(text, /per task/i, 'and the cost is per task, not per session');
      // The alternative — the agent installing for itself — is the one that hits
      // a permission list with nobody to approve it (T-0107).
      assert.match(text, /allowedTools/, 'the alternative goes through the permission list');
      assert.match(text, /approv/i, 'and a headless session has nobody to approve it');
    });
  }

  // T-0341: two workers in one wave are handed the SAME scratchpad path, and one
  // overwrote the other's smoke.sh mid-measurement. The rule has to live in step
  // 0, next to the worktree rule, because that is the only part of this document
  // a worker reads BEFORE it writes anything.
  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: step 0 tells the worker the scratchpad is shared, and what to do first`, () => {
      const text = read(file);
      const start = text.indexOf('### 0. Isolation');
      const end = text.indexOf('### 1. Take the task');
      assert.ok(start !== -1 && end > start, `${file} must keep step 0 and step 1`);
      const step0 = text.slice(start, end);

      // Prose wraps, so every multi-word phrase below is matched across a line
      // break: asserting the exact spacing would make this test a reformatting
      // alarm rather than a rule.
      assert.match(step0, /scratchpad/i, 'the directory is named where the worker meets it');
      // The premise the worker's own prompt gets wrong: it calls that directory
      // isolated, so the document has to contradict it in so many words.
      assert.match(step0, /session-specific|isolated/i, 'the claim it has to correct');
      assert.match(step0, /parent\s+session|SAME\s+directory/i, 'why the claim is wrong');
      // The instruction itself, and the fact that it comes BEFORE any writing.
      assert.match(step0, /subdirectory/i, 'the fix is a directory of your own');
      assert.match(step0, /named\s+for\s+your\s+task/i, 'named so two workers cannot pick the same one');
      assert.match(step0, /before\s+you\s+write/i, 'and it happens before the first file');
      // The expensive case is the silent one; a rule that only cites the crash
      // teaches the worker to expect an error message that will not come.
      assert.match(step0, /succeed/i, 'the failure that does not announce itself');
      assert.match(step0, /T-0341/, 'the card that measured it');
    });
  }

  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: the worker is told what an unprepared worktree looks like`, () => {
      const text = read(file);
      assert.match(text, /node_modules/, 'the worker meets this as a failing test command');
      assert.match(text, /BRIEFBOARD_SETUP_CMD/, 'and it may have been prepared for it already');
    });
  }
});

// T-0149: the example expression waits for JSON while the ready-to-copy commands
// print text, so the counter is configured, correct, and matches nothing. The
// section has to connect the two ends: the number is read from the log, so
// something has to put it there.
describe('the token counter says where the number comes from (T-0152)', () => {
  for (const file of ENGLISH_DOCS) {
    it(`${file}: the token section names the output format and its price`, () => {
      const text = section(file, /^#{3,4} What a task took/im);

      assert.match(text, /--output-format/, 'the number has to be printed before it can be read');
      assert.match(text, /text mode/, 'the handed-out command prints none');
      assert.match(text, /\b(price|cost|costs)\b/i, 'turning it on costs the readable log');
      // Measured, and pinned to the version it was measured on: every match is
      // summed, so an expression matching the same figure twice doubles it.
      assert.match(text, /2\.1\.232/, 'the measurement names the version it holds for');
      assert.match(text, /twice|2 matches/, 'the obvious expression double-counts');
    });

    it(`${file}: the example pairs the expression with a command that prints one`, () => {
      const blocks = (read(file).match(/```bash\n[\s\S]*?```/g) || []).filter((b) =>
        b.includes('BRIEFBOARD_TOKENS_RE')
      );
      assert.ok(
        blocks.some((b) => b.includes('--output-format')),
        `${file} must show the counter next to a command whose output carries a number`
      );
    });
  }
});

// T-0163: counting the matches (above) tells the reader the sum is wrong; this
// is the section that has to tell them what to do about it.
describe('the token counter says how to choose sum or last (T-0163)', () => {
  for (const file of ENGLISH_DOCS) {
    it(`${file}: both modes are named, with the default marked`, () => {
      const text = section(file, /^#{3,4} What a task took/im);

      assert.match(text, /BRIEFBOARD_TOKENS_MODE/, 'the declaration is named where it is needed');
      assert.match(text, /\blast\b/, 'the mode that ends the doubling');
      assert.match(text, /sum[^\n]*default|default[^\n]*sum/i, 'the old behaviour is still the default');
      assert.match(text, /running total/i, 'and the case last exists for');
      // The counting instruction is what makes the choice answerable; a mode
      // nobody knows they need is no better than no mode.
      assert.match(text, /count the matches/i, 'the reader still has to check the real log');
    });
  }
});

// T-0151, points 2-3: the requirements were readable only by inference from one
// example, so a reader with another CLI had nothing to check it against.
describe('what an agent must be able to do is a list (T-0152)', () => {
  for (const file of ENGLISH_DOCS) {
    it(`${file}: the four requirements are stated, not implied`, () => {
      const text = section(file, /^#{3,4} What briefboard (needs|requires)/im);

      assert.match(text, /\bexit(s|ing)?\b/i, 'one prompt, then the process ends');
      assert.match(text, /stdin|terminal/i, 'nothing can answer a prompt');
      assert.match(text, /files/i, 'files in the working directory are the only channel');
      assert.match(text, /node tools\/task\.mjs/, 'and the CLI is how a session reports back');
    });

    it(`${file}: the CLI's syntax is separated from briefboard's own`, () => {
      const text = section(file, /^#{3,4} What briefboard (needs|requires)/im);

      assert.match(text, /--allowedTools/, 'the flags that are not briefboard\'s');
      assert.match(text, /Claude Code/, 'named as one CLI\'s');
      assert.match(text, /BRIEFBOARD_/, 'against what briefboard does own');
      // The dangerous half: our warnings assume an agent that refuses and exits
      // 0. A CLI defaulting the other way turns the same paragraphs into
      // reassurance while it runs everything it is asked to.
      assert.match(text, /default/i, 'the permission default is named as a default');
      assert.match(text, /opposite|other way/i, 'and as one that can go the other way');
    });
  }
});

// T-0149, second half: a report template is copied as it stands, so `npm test`
// in it is an instruction to run npm in a project that may have no npm.
describe('the worker report template carries no stack of its own (T-0152)', () => {
  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: every Verify line is a placeholder`, () => {
      const lines = read(file).match(/^Verify: .*$/gm) || [];
      assert.ok(lines.length >= 3, `${file} must still show the report template`);
      for (const line of lines) {
        assert.match(line, /^Verify: <[^>]+>$/, `"${line}" must be a placeholder, not one project's command`);
      }
    });
  }
});

// T-0148: the board now accepts a task and removes a worktree, and the limits on
// that power are the interesting part — a doc pass that drops them leaves a
// reader expecting a merge button, or not knowing why an action is refused.
describe('closing a task from the board is documented with its limits (T-0148)', () => {
  for (const file of ENGLISH_DOCS) {
    it(`${file}: both actions are named, and the merge is still the human's`, () => {
      const text = read(file);
      assert.match(text, /\*\*Accept\*\*/, 'the action that sets done is named');
      assert.match(text, /Remove the worktree/, 'and the one that cleans up');
      assert.match(text, /never merges/i, 'what the board still does not do');
      assert.match(text, /not merged/i, 'and the refusal a user will meet');
    });
  }

  // The correction on T-0148: briefboard runs on Node, the project it serves may
  // be anything, so a command it hands over to copy would be an invention.
  it("the section about closing a task invents no test command", () => {
    for (const file of ENGLISH_DOCS) {
      const text = section(file, /^#{2,4} .*(merging and cleaning up|isolated sessions)/im);
      assert.doesNotMatch(
        text,
        /\bnpm (test|run)\b|\bpytest\b|\bcargo test\b/,
        `${file} hands the reader a test command as briefboard's own`
      );
    }
  });
});

// T-0139: an undocumented port value is one nobody outside this repository can
// use. Both English documents name it — and the guide says that PORT=0 is not
// the spelling, because that is the first thing a reader tries.
describe('the way to ask for any free port is documented (T-0139)', () => {
  for (const file of ['README.md', 'doc/guide/guide.en.md']) {
    it(`${file}: names the auto port and the range it stays out of`, () => {
      const text = read(file);
      assert.match(text, /PORT=auto|--port auto/, 'the value itself');
      assert.match(text, /4571-4590|4571`-`4590/, 'and the range it exists to leave alone');
    });
  }

  it('doc/guide/guide.en.md: says PORT=0 is not that spelling', () => {
    assert.match(read('doc/guide/guide.en.md'), /`PORT=0` does not mean this/);
  });
});

// T-0348: the format gained a field, and PROTOCOL.md is the single source of
// truth about the format — a field the spec does not carry is a field the next
// parser deletes (the `- depends:` loss T-0095 records). What has to be in the
// spec is not only the name: the whole point of this field is that an absent
// line and a `0` are different statements, and a reader who misses that writes
// a serializer with a falsy check in it.
describe('the recorded rework count is in the format spec (T-0348)', () => {
  const PROTOCOL = 'agents/PROTOCOL.md';

  it('agents/PROTOCOL.md carries the reworked field in the fields table', () => {
    const text = read(PROTOCOL);
    const row = text.split('\n').find((line) => /^\|\s*`reworked`\s*\|/.test(line));
    assert.ok(row, 'the fields table must carry a `reworked` row');
    assert.match(row, /T-0348/, 'the card that added it');
    // Who writes it, and the fact that a human does not.
    assert.match(row, /never by hand|not by hand/i, 'a hand-written value would be a guess');
    assert.match(row, /review/, 'the transition it records');
    // The distinction the whole design rests on.
    assert.match(row, /absence is meaningful|absent|no line at all/i, 'an absent line says something');
    assert.match(row, /`- reworked: 0`|explicit\s+`?0`?/, 'and it is not the same as a recorded zero');
    assert.match(row, /plus one|number plus one/i, 'how the round is read off it');
  });

  it('agents/PROTOCOL.md no longer calls the round derived and stored nowhere', () => {
    const text = read(PROTOCOL);
    // The sentence T-0348 replaced. It was true under T-0329 and is not now, and
    // a spec that still said it would send the next reader looking for a
    // derivation the code stopped preferring.
    assert.doesNotMatch(
      text,
      /round[\s\S]{0,80}derived and stored nowhere/i,
      'the spec still describes the round as derived and stored nowhere'
    );
    assert.match(text, /round the\s+dispatch opens is \*\*recorded\*\*/i, 'and says what it is instead');
    // The fallback is still real, and the spec has to keep saying so: most cards
    // in an existing backlog carry no record at all.
    assert.match(text, /fallback/i, 'the heading count survives as the fallback');
  });
});

// T-0141: the step back down is only usable if a reader knows it is there, and
// only trustworthy if the docs say what it does NOT take with it — the fear a
// user brings to any backwards move is that something written is lost. The
// lifecycle diagram is where a reader looks for the graph, so the new edge has to
// be in the picture and not only in the prose.
describe('the way back out of open is documented with its limits (T-0141)', () => {
  for (const file of ['agents/PROTOCOL.md', 'doc/guide/guide.en.md']) {
    it(`${file}: the lifecycle diagram carries the edge`, () => {
      const text = read(file);
      const diagram = (text.match(/```\n[\s\S]*?backlog ──▶ open[\s\S]*?```/) || [''])[0];
      assert.match(diagram, /open ──▶ backlog/, `${file} draws the graph without the step back`);
    });

    it(`${file}: says what the move keeps, and that ready has no way back`, () => {
      const text = read(file);
      assert.match(text, /open (→|-->|──▶) backlog|`\/backlog`|api\/task\/:id\/backlog/,
        'the transition is named');
      assert.match(text, /no way back out of `ready`|no counterpart out of `ready`/i,
        'and the step that deliberately has none');
      assert.match(text, /erases nothing|nothing is erased|stay exactly as they were/i,
        'what the move does not take with it');
    });
  }

  it('both English documents say the drop into Open does not brief a briefed task twice', () => {
    for (const file of ['agents/PROTOCOL.md', 'doc/guide/guide.en.md']) {
      const text = read(file);
      assert.match(text, /no\*{0,2} brief|has no brief|with no brief/i, `${file}: the condition`);
      assert.match(text, /\/briefing|briefing session\*{0,2} button|Start the\s+\*{0,2}briefing session/i,
        `${file}: and the action that starts one anyway`);
    }
  });
});

// T-0181: T-0141 could not touch README — another task was editing it — so the
// feature shipped documented everywhere except the file most readers start from.
// The board's action list is the inventory of what the UI can do; an action
// missing from it is an action nobody finds.
describe('README carries the way back out of Open (T-0181)', () => {
  const boardUi = () => section('README.md', /^## The board UI/m);

  it('the action list has the drag back into Backlog, with what it does not take', () => {
    const text = boardUi();
    assert.match(text, /"Open" back into "Backlog"/, 'the drag itself, in the direction it goes');
    // The fear a user brings to any backwards move, answered where the move is.
    assert.match(text, /erased/i, 'the move takes nothing with it');
    assert.match(text, /not confirmed|no confirmation/i, 'a reversible move does not ask');
    assert.match(text, /briefing session/i, 'except about the one thing it stops');
  });

  it('and the button that starts a briefing session by hand', () => {
    const text = boardUi();
    assert.match(text, /\*\*Start the briefing session\*\*/, 'the button is named as the UI names it');
    assert.match(text, /changes no status/i, 'what it does not do is what makes it safe to press');
  });

  it('the sessions section says a drop into Open briefs only a task with no brief', () => {
    const text = section('README.md', /^## Agent sessions/m);
    assert.match(text, /no\*{0,2} brief/i, 'the condition');
    assert.match(text, /\*\*Start the briefing session\*\*/, 'and the way to ask for one anyway');
  });
});

// T-0176: T-0167 made preserving whatever stands above the first task a
// guarantee of the format — a note to readers, a link, a project header now
// survives the CLI and the board. PROTOCOL.md is the single source of truth
// about the format and said nothing about that region, so the guarantee lived
// only in the parser, where the next rewrite is free to drop it.
describe('the backlog preamble is documented as preserved (T-0176)', () => {
  it('agents/PROTOCOL.md says where it is, what survives, and what is never added', () => {
    const text = section('agents/PROTOCOL.md', /^#{3} The preamble/im);

    assert.match(text, /above the first/i, 'the region is defined by where it ends');
    assert.match(text, /verbatim|unchanged/i, 'a write gives it back as it was');
    assert.match(text, /never normali[sz]ed/i, 'and does not tidy it up on the way');
    // '' and null are different states in the parser, and the difference is
    // visible to a user: an empty preamble is not an invitation to add one.
    assert.match(text, /preamble is empty|empty preamble/i, 'an empty preamble is a state of its own');
    assert.match(text, /no file yet/i, 'the built-in head has exactly one case');
  });
});

// T-0179: the sentence was true when it was written, and 'and only those' is
// exactly the phrasing an agent reads as a closed list — the kind of staleness
// that gets acted on. Counted from the CLI rather than from the prose, because
// counting from the prose is what produced the claim.
describe('the CLI reference does not close a list it does not own (T-0179)', () => {
  // The line is built from SPECS at run time now (T-0307), so reading the source
  // for it would find a template and not a list. Asking the CLI is the same
  // question and a better one: what a reader of the tool actually gets.
  let cached = null;
  function subcommands() {
    if (cached) return cached;
    const run = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'task.mjs')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.strictEqual(run.status, 0, `tools/task.mjs answered nothing: ${run.stderr}`);
    const help = /commands: (.+?)\s+\(see/.exec(run.stdout);
    assert.ok(help, 'tools/task.mjs must keep printing the list of commands it has');
    cached = help[1].split('|').map((s) => s.trim());
    return cached;
  }

  it('every subcommand tools/task.mjs dispatches is named in the guide', () => {
    const guide = read('doc/guide/guide.en.md');
    for (const sub of subcommands()) {
      assert.match(
        guide,
        new RegExp(String.raw`node tools/task\.mjs ${sub}\b`),
        `\`${sub}\` is a subcommand the guide never shows`
      );
    }
  });

  // T-0215: the same list went stale a second time in the README, where nothing
  // was watching it — `profile` had been a subcommand for weeks and the CLI
  // reference did not have it. Same source of truth as above: the tool's own
  // help line, never the prose next to it.
  it('every subcommand tools/task.mjs dispatches is in the README CLI reference', () => {
    const reference = section('README.md', /^## CLI reference/m);
    for (const sub of subcommands()) {
      assert.match(
        reference,
        new RegExp(String.raw`node tools/task\.mjs ${sub}\b`),
        `\`${sub}\` is a subcommand the README's CLI reference never shows`
      );
    }
  });

  it('section 7 does not present its own list as the whole of it', () => {
    const text = section('doc/guide/guide.en.md', /^## 7\. CLI reference/m);
    const intro = text.slice(0, text.indexOf('\n### '));

    assert.doesNotMatch(intro, /and only those/i, 'a closed list is what went stale');
    assert.match(intro, /with no\s+arguments/i, 'the tool itself is the list that cannot go stale');
  });
});

// T-0215: what has been verified is narrower than what the design allows, and a
// reader decides whether to adopt the tool from the first screen. Both halves are
// asserted — that the limits are stated, and that the older claim of running
// everywhere does not come back with the next editing pass, since it is the
// pleasant sentence and the one that reads as harmless.
describe('the docs say what briefboard has been run on (T-0215)', () => {
  const limits = (file) => section(file, /^#{2,3} What it has been run on/m).replace(/\s+/g, ' ');

  for (const file of ENGLISH_DOCS) {
    it(`${file}: the agent it was tested on, and what that does not promise`, () => {
      const text = limits(file);

      assert.match(text, /Claude Code 2\.1\.\d+/, 'the agent and the version it was run on');
      assert.match(text, /should work/, 'another CLI meeting the requirements is expected to');
      assert.match(text, /no second one has been tried/, 'and that nobody has checked one');
    });

    it(`${file}: the platform it was measured on, down to the one not supported`, () => {
      const text = limits(file);

      assert.match(text, /Windows 11/, 'where the measurements were taken');
      assert.match(text, /Linux/, 'the one checked by the tests');
      assert.match(text, /container/, 'and how far that check went');
      // T-0244: how far it goes is the part that changed. "Checked in part" was
      // the honest word while one area had been run there and three tests
      // failed; the whole suite runs there now, and two tests skip themselves
      // for a Windows-only reason. A reader choosing a platform needs which.
      assert.match(text, /whole suite/, 'what was run on Linux, not merely that something was');
      assert.match(text, /skip/, 'including the tests that do not run there');
      // The whole point of the card: macOS was never run, and saying so is the
      // difference between an honest limit and a guess presented as support.
      assert.match(text, /macOS has never been run/, 'stated, not implied');
      assert.match(text, /not supported/, 'with the conclusion drawn');
    });

    it(`${file}: neither limit is presented as something the code enforces`, () => {
      assert.match(limits(file), /nothing (checks|asks) which agent/, 'no gate, just a statement');
    });

    it(`${file}: does not claim to run on every OS again`, () => {
      assert.doesNotMatch(
        read(file),
        /OS-agnostic|runs anywhere Node/i,
        `${file} promises every platform, which macOS is not (T-0203)`
      );
    });
  }
});

// T-0208: the promise that stopping the board kills its sessions used to be
// unqualified on the orderly path, while the code deliberately refuses to wait
// forever for a descendant that broke out of the tree (T-0171, T-0173). An
// unqualified promise is the one a reader takes literally, so the bound has to
// stand next to it — and with it what the reader sees when the bound is what
// ends the wait, or the leftover `running` record reads as a broken board
// rather than as a case the board named in advance.
describe('the stop is documented as a kill with a bounded wait (T-0208)', () => {
  // The promise and the paragraphs qualifying it, not the whole document: what
  // the card is about is that these two stand together.
  const promise = (file) => {
    const text = read(file);
    const start = text.search(/stopping (it|the server) kills the\s+sessions it/);
    assert.notStrictEqual(start, -1, `${file} must still carry the promise about stopping`);
    return text.slice(start, start + 2500);
  };

  for (const file of ENGLISH_DOCS) {
    it(`${file}: the bound is stated where the promise is`, () => {
      const text = promise(file);
      assert.match(text, /\bbounded\b|\bbound\b/, 'that the wait has a limit at all');
      assert.match(text, /descendant/, 'what an unbounded wait would be waiting for');
      assert.match(text, /log/, 'and what the board is waiting to have released');
    });

    it(`${file}: and what a reader sees when the bound ends the wait`, () => {
      const text = promise(file);
      assert.match(text, /`running`/, 'the record left behind, which is what looks broken');
      assert.match(text, /next start|next board start/, 'and that it is cleaned up later');
    });
  }
});

// T-0217: rules paid for one incident at a time and living only in the cards that
// caught them. Asserted for the same reason as everything above — an editing pass
// keeps the sentence and drops the operative half of it, which here is always the
// same half: the question that decides the case, the command that answers it, or
// the thing that must NOT be accepted as proof.
describe('the rules established over two days are written down (T-0217)', () => {
  const ORCHESTRATOR = 'agents/ORCHESTRATOR.md';

  // These rules are one or two wrapped lines each, so every phrase below is a
  // line break away from being unfindable. The assertions read the prose with its
  // wrapping collapsed: rewrapping a paragraph must not fail a test, and moving a
  // rule out of the document must.
  const prose = (text) => text.replace(/\s+/g, ' ');

  // Step 2 of the worker protocol, in either of its two copies.
  function implementStep(file) {
    const text = read(file);
    const start = text.indexOf('### 2. Implement');
    const end = text.indexOf('### 3. Submit for review');
    assert.ok(start !== -1 && end > start, `${file} must keep step 2 and step 3`);
    return prose(text.slice(start, end));
  }

  it(`${ORCHESTRATOR}: an absorbed task is cancelled, and depends on its host at once`, () => {
    const text = prose(section(ORCHESTRATOR, /^### 6\. Cancellation/m));

    assert.match(text, /absorbed/i, 'the case is named as its own');
    assert.match(text, /`cancelled`, not `done`/, 'and settled, since it was done three ways in a day');
    assert.match(text, /reviewed|merged/, 'with the reason `done` would be a lie');
    assert.match(text, /naming the host/i, 'the description says which task shipped it');
    // The half a shortened version drops, and the one a user caught first: without
    // it the card reads as abandoned for as long as the host takes.
    assert.match(text, /node tools\/task\.mjs depends/, 'the command, not just the idea');
    assert.match(text, /abandoned/i, 'and what the board shows while it is missing');
  });

  it(`${ORCHESTRATOR}: platform behaviour is measured before it is briefed`, () => {
    const text = prose(section(ORCHESTRATOR, /^### 3\. Briefing/m));

    assert.match(text, /[Mm]easure before/, 'the order of the two steps is the rule');
    assert.match(text, /sockets/, 'the kinds of claim that keep being wrong');
    assert.match(text, /probe/, 'and how cheaply the brief could have checked itself');
    assert.match(text, /T-0131[\s\S]{0,40}T-0133/, 'both briefs stay named');
  });

  it(`${ORCHESTRATOR}: a raised deadline has to answer what we stop noticing`, () => {
    const text = prose(section(ORCHESTRATOR, /^### 5\. Review/m));

    assert.match(text, /deadline/i, 'the decision the reviewer actually faces');
    assert.match(text, /stop noticing/, 'the question that decides it');
    assert.match(text, /"nothing"/, 'and the only answer that lets it through');
    assert.match(text, /measured/, 'the number comes from a measurement');
    assert.match(text, /green test/, 'against the one thing it may never buy');
  });

  // T-0110: the protocol is copied into projects with no npm and no suite of ours,
  // so a rule about our tests is false there. Both new CONTRIBUTING rules are about
  // this suite; this is the assertion that they stayed there.
  it(`${ORCHESTRATOR} keeps this repository's test suite out of the shipped protocol`, () => {
    assert.doesNotMatch(
      read(ORCHESTRATOR),
      /\bnpm (test|run)\b|\bpytest\b|\bcargo test\b|suite-hygiene/,
      `${ORCHESTRATOR} states something that is false in a project without our tests`
    );
  });

  it('CONTRIBUTING.md: the run is its own command, never chained to a status change', () => {
    const text = prose(section('CONTRIBUTING.md', /^## Running the tests/m));

    assert.match(text, /output in a file/i, 'the output outlives the terminal');
    assert.match(text, /[Cc]hained/, 'the shape of the mistake');
    assert.match(text, /status/, 'chained with what');
    assert.match(text, /before the result can be read/, 'and what that costs');
  });

  it('CONTRIBUTING.md: a guard that needs exemptions is named as dead', () => {
    const text = prose(section('CONTRIBUTING.md', /^## Running the tests/m));

    assert.match(text, /exemptions/, 'the symptom to watch for');
    assert.match(text, /dead guard/, 'and the verdict on it');
    // The rule is only actionable with its other half: what to write instead.
    assert.match(text, /\*shape\*|shape of the mistake/, 'the guard asserts a shape');
    assert.match(text, /T-0189/, 'the pass that produced it');
  });

  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: a test is proved against the mistake it guards, not against the old commit`, () => {
      const step2 = implementStep(file);

      assert.match(step2, /fail on broken code/, 'a green test is not evidence by itself');
      assert.match(step2, /previous commit/, 'and the cheap proof that is not enough');
      assert.match(step2, /T-0130/);
      // The other way a test proves nothing while passing and failing correctly.
      assert.match(step2, /fixture/, 'the fixture is the second suspect');
      assert.match(step2, /assertion true by itself|satisfy the assertion/, 'what it must not be able to do');
      assert.match(step2, /T-0182/);
    });

    it(`${file}: a data migration is counted by something other than itself`, () => {
      const step2 = implementStep(file);

      assert.match(step2, /[Mm]igrat/, 'the case is named');
      assert.match(step2, /before and after/, 'counted on both sides');
      assert.match(step2, /independent/, 'by a means that is not the migration');
      assert.match(step2, /own counter/, 'which is the number that cannot disagree with itself');
      assert.match(step2, /T-0166/);
    });
  }
});

// T-0229: the same defect as the CLI reference above, one file further in. The
// header comment of server/server.js enumerates the HTTP routes, and it had gone
// three task actions short — `backlog`, `briefing` and `profile` were dispatched
// for weeks with nothing in the header saying so, because the only thing that
// could notice was a human reading both lists at once.
//
// Counted from the map that dispatches them, never from the prose next to it,
// and it needs no exemptions: an action is in TASK_ACTIONS or it is not a route.
const SERVER = 'server/server.js';

// Read by both blocks below — the server's own header and agents/PROTOCOL.md
// have each gone stale against this map, so both are held against it here.
function taskActions() {
  const map = /const TASK_ACTIONS = \{([^}]*)\}/.exec(read(SERVER));
  assert.ok(map, `${SERVER} must keep TASK_ACTIONS as a literal map — it is what this reads`);
  // Whatever the key looks like, quoted or not: a pattern that only accepted
  // plain words would skip the odd one instead of failing on it, and the
  // assertion about metacharacters below could never fire.
  const keys = [...map[1].matchAll(/^\s*(?:'([^']*)'|([^\s':]+))\s*:/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(keys.length > 1, `only ${keys.length} action(s) were read out of TASK_ACTIONS`);
  return keys;
}

describe('the server header lists every task action it dispatches (T-0229)', () => {
  // The file's opening block comment: everything above the first `*/`.
  function headerComment() {
    const text = read(SERVER);
    const end = text.indexOf('*/');
    assert.notStrictEqual(end, -1, `${SERVER} must open with the block comment that lists its routes`);
    return text.slice(0, end);
  }

  it('every action in TASK_ACTIONS is named in the header', () => {
    const header = headerComment();
    for (const action of taskActions()) {
      assert.match(
        header,
        new RegExp(String.raw`/api/task/T-\d{4}/${action}\b`),
        `\`${action}\` is a route the header comment never shows`
      );
    }
  });

  it('the header names no task action the server does not dispatch', () => {
    const dispatched = taskActions();
    const listed = [...headerComment().matchAll(/\/api\/task\/T-\d{4}\/([\w-]+)/g)].map((m) => m[1]);
    assert.ok(listed.length, 'the header must go on listing the task routes');
    for (const action of listed) {
      assert.ok(
        dispatched.includes(action),
        `the header offers \`${action}\`, which TASK_ACTIONS does not dispatch`
      );
    }
  });

  // TASK_ACTION_RE is built by joining these keys with `|`, so a key carrying a
  // regex metacharacter would not 404 — it would quietly change what the router
  // accepts on every task route.
  it('the actions are plain words, because the route pattern is built from them', () => {
    for (const action of taskActions()) {
      assert.match(action, /^[a-z][a-z-]*$/, `\`${action}\` is not safe to join into a pattern`);
    }
  });
});

// T-0331: the same defect one document further out, and this one is the format
// contract agents read before their first write. Writing rule 6 of
// agents/PROTOCOL.md enumerates the endpoints through which the UI may reach the
// backlog AND counts them in words. Both had gone stale: it said "twelve narrow
// server endpoints" while the router dispatched fourteen, described neither
// `/rework` (T-0329) nor `/resume` (T-0333), and called `GET /api/git/:id` "a
// thirteenth route". A missing endpoint there reads as an endpoint that does not
// exist, and a number written as prose is exactly what nobody rechecks — so it is
// counted here, from the map that dispatches, never from the sentence beside it.
describe('PROTOCOL.md writing rule 6 lists and counts the router (T-0331)', () => {
  const PROTOCOL = 'agents/PROTOCOL.md';

  // Writing rule 6 runs from its numbered heading to the next `## ` section, or
  // to the end of the file while it is the last rule there.
  function rule6() {
    const text = read(PROTOCOL);
    const start = text.indexOf('\n6. **The exceptions**');
    assert.notStrictEqual(start, -1, `${PROTOCOL} must keep writing rule 6, which is what this reads`);
    const rest = text.slice(start + 1);
    const end = rest.indexOf('\n## ');
    return end === -1 ? rest : rest.slice(0, end);
  }

  // The one board route that writes the backlog and is not a task action:
  // creation posts to `/api/task` itself. Asserted against the server rather
  // than assumed, because the two counts below are `actions + 1` and a rename
  // there would otherwise leave them quietly one short.
  function boardEndpoints() {
    assert.match(
      read(SERVER),
      /url\.pathname === '\/api\/task'/,
      `${SERVER} must still answer POST /api/task — the counts below are the task actions plus it`
    );
    return taskActions().length + 1;
  }

  // Spelled out, because that is how the document is written. A table rather
  // than a dependency, and one that fails with instructions rather than silently
  // if the router ever grows past its range.
  const CARDINAL = { 12: 'twelve', 13: 'thirteen', 14: 'fourteen', 15: 'fifteen', 16: 'sixteen', 17: 'seventeen' };
  const ORDINAL = { 13: 'thirteenth', 14: 'fourteenth', 15: 'fifteenth', 16: 'sixteenth', 17: 'seventeenth', 18: 'eighteenth' };

  // assert.ok rather than assert.match throughout: rule 6 is four screens of
  // prose, and a failure that prints all of it buries its own message.
  it('every action in TASK_ACTIONS is described in rule 6', () => {
    const rule = rule6();
    for (const action of taskActions()) {
      assert.ok(
        new RegExp(String.raw`/api/task/:id/${action}\b`).test(rule),
        `\`${action}\` is a route agents/PROTOCOL.md never describes`
      );
    }
  });

  it('rule 6 describes no task action the server does not dispatch', () => {
    const dispatched = taskActions();
    const listed = [...rule6().matchAll(/\/api\/task\/:id\/([\w-]+)/g)].map((m) => m[1]);
    assert.ok(listed.length, 'rule 6 must go on describing the task routes');
    for (const action of listed) {
      assert.ok(
        dispatched.includes(action),
        `rule 6 offers \`${action}\`, which TASK_ACTIONS does not dispatch`
      );
    }
  });

  it('the count in words is the number of endpoints the router really has', () => {
    const count = boardEndpoints();
    const word = CARDINAL[count];
    assert.ok(word, `extend CARDINAL: the router now has ${count} board endpoints`);
    const said = /through these ([a-z-]+) narrow server endpoints/.exec(rule6());
    assert.ok(said, 'rule 6 must open by counting the narrow server endpoints it then lists');
    assert.strictEqual(
      said[1],
      word,
      `rule 6 counts ${said[1]} narrow server endpoints; the router has ${count} (${word})`
    );
  });

  it('the read route GET /api/git is numbered one past them', () => {
    const nth = boardEndpoints() + 1;
    const word = ORDINAL[nth];
    assert.ok(word, `extend ORDINAL: GET /api/git/:id is now route ${nth}`);
    const said = /a ([a-z-]+) route, `GET \/api\/git\/:id`/.exec(rule6());
    assert.ok(said, 'rule 6 must go on numbering GET /api/git/:id against the writing routes');
    assert.strictEqual(
      said[1],
      word,
      `rule 6 calls GET /api/git/:id the ${said[1]} route; it is route ${nth} (${word})`
    );
  });
});

// T-0233: since T-0228 `BRIEFBOARD_WATCHDOG_MS` can only raise the floor — a
// value under it is raised, `0` included, and `off` is the only way to stop the
// board asking git. Three documents still described a setting that moves the
// floor either way, which is the kind of claim a reader acts on: they write `0`,
// believe the watchdog is off, and it is not.
//
// The strings asserted are not copies of the documents' sentences but the
// message `parseInterval` really prints, taken from it here. A sentence reworded
// in server/watchdog.js and nowhere else fails this, which is what keeps the
// quote in six documents honest — a fixture of our own could only prove itself.
describe('the watchdog floor is documented as a floor (T-0233)', () => {
  const { parseInterval, MIN_INTERVAL_MS } = require('../server/watchdog.js');

  const READMES = ['README.md', 'doc/locales/README.ru.md', 'doc/locales/README.ja.md'];
  const GUIDES = ['doc/guide/guide.en.md', 'doc/guide/guide.ru.md', 'doc/guide/guide.ja.md'];
  const DOCS = [...READMES, ...GUIDES];

  // A quote wraps across lines in prose and does not inside a fenced block; the
  // sentence a reader sees is the same one either way.
  const flat = (text) => text.replace(/\s+/g, ' ');

  const said = [];
  const chosen = parseInterval('0', { error: (m) => said.push(m) });
  const message = said.join(' ');
  const wayOut = message.slice(message.indexOf('Write "off"'));

  it('`0` is still raised to the floor and answered, not read as "off"', () => {
    assert.equal(chosen, MIN_INTERVAL_MS, '`0` must be raised to the floor, not disable the watchdog');
    assert.equal(said.length, 1, 'the board must say so once, on stderr');
    assert.equal(wayOut, 'Write "off" to stop the board asking git at all.');
  });

  for (const file of DOCS) {
    it(`${file}: quotes the way out the board itself names`, () => {
      assert.ok(
        flat(read(file)).includes(wayOut),
        `${file} must quote "${wayOut}" — it is what the board prints, and the only way to stop it`
      );
    });
  }

  for (const file of GUIDES) {
    it(`${file}: quotes the whole answer a below-floor value gets`, () => {
      assert.ok(
        flat(read(file)).includes(message),
        `${file} must show the message verbatim:\n${message}`
      );
    });
  }

  // The three literals the fix is about, in whatever prose the language uses:
  // the floor's value, the word that turns the watchdog off, and the value that
  // does not. Tokens rather than wording, so a translation cannot drift out of
  // the guard and no language needs an exemption of its own.
  for (const file of DOCS) {
    it(`${file}: names the floor, \`off\` and \`0\` where it introduces the setting`, () => {
      const text = flat(read(file));
      const at = text.indexOf('BRIEFBOARD_WATCHDOG_MS');
      assert.notStrictEqual(at, -1, `${file} must go on documenting BRIEFBOARD_WATCHDOG_MS`);
      const passage = text.slice(at, at + 500);
      assert.ok(
        passage.includes(String(MIN_INTERVAL_MS)),
        `${file} introduces the setting without naming ${MIN_INTERVAL_MS} as the floor`
      );
      assert.match(passage, /(`off`|"off")/, `${file} introduces the setting without naming \`off\``);
      assert.match(passage, /`0`/, `${file} must say what happens to \`0\`, which is what people write for "off"`);
    });
  }
});

// T-0232/T-0233/T-0234: the ready-to-copy session prompts are English in every
// document, translated or not. They are made of protocol tokens
// (`### Session questions`), variable names, paths and commands that are never
// translated anyway; a model follows an instruction more reliably in the
// language of those tokens; and two documents of one language disagreeing about
// what to copy is worse than either variant of it.
//
// tests/sessions.test.js already reads these same blocks, but only for their
// shape — the prompt before the flags, what `--allowedTools` grants, where the
// briefs are read from. Every one of those assertions passed on the Russian
// translations for as long as they existed, which is why the decision needs a
// guard of its own here.
describe('the shipped session prompts are the same English text everywhere (T-0234)', () => {
  const READMES = ['README.md', 'doc/locales/README.ru.md', 'doc/locales/README.ja.md'];
  const GUIDES = ['doc/guide/guide.en.md', 'doc/guide/guide.ru.md', 'doc/guide/guide.ja.md'];

  // The guides carry no ready-to-copy review command; the READMEs do. Naming the
  // documents each block belongs to is what makes a block that quietly went
  // missing fail here instead of passing by absence.
  // A block may be identified under a legacy name in some documents — T-0305
  // renamed the review command's variable in the English README while the
  // translations kept the old one until the release's translation pass
  // (CONTRIBUTING.md, T-0106), which T-0306 carried out. What is compared stays
  // what it always was: the prompt body, which the variable's name is not part of.
  const BLOCKS = [
    { name: 'BRIEFBOARD_SESSION_CMD', files: [...READMES, ...GUIDES] },
    { name: 'BRIEFBOARD_WORKER_CMD', files: [...READMES, ...GUIDES] },
    { name: 'BRIEFBOARD_REVIEW_CMD', files: READMES },
  ];

  const TAIL = "' \\\n  node server/server.js";

  const nameIn = (block, file) =>
    (block.legacyFiles || []).includes(file) ? block.legacyName : block.name;

  const promptBody = (block, file) => {
    const name = nameIn(block, file);
    const text = read(file);
    const start = text.indexOf(`${name}='`);
    assert.notStrictEqual(start, -1, `${file} must ship a ready-to-copy ${name}`);
    const end = text.indexOf(TAIL, start);
    assert.notStrictEqual(end, -1, `${name} in ${file} must end in the documented shape`);
    return text.slice(start + name.length + 2, end);
  };

  for (const block of BLOCKS) {
    const { name, files } = block;
    const [reference, ...rest] = files;
    for (const file of rest) {
      it(`${file}: ${nameIn(block, file)} is character-for-character ${reference}'s`, () => {
        assert.equal(
          promptBody(block, file),
          promptBody(block, reference),
          `${name} in ${file} must be the English text of ${reference}, byte for byte — ` +
            'the prose around the block is what carries the document\'s language'
        );
      });
    }

    // The comparison above only says the six agree; a prompt translated in the
    // English source too would keep them agreeing. Scripts no English prompt can
    // contain are what says which language they agree in.
    for (const file of files) {
      it(`${file}: ${nameIn(block, file)} carries no Cyrillic and no Japanese`, () => {
        const offenders = promptBody(block, file).match(/[Ѐ-ӿ぀-ヿ一-鿿]+/g);
        assert.equal(
          offenders,
          null,
          `${name} in ${file} has translated text in it: ${JSON.stringify(offenders)}`
        );
      });
    }
  }
});

// T-0254: `agentboard` is this project's earlier name. Left in the docs as a bare
// alias it stopped reading as history and became a claim about the present — the
// guides told a reader "the repository is also called `agentboard`" while it
// clones as `briefboard`, which is a plain untruth in the first paragraph a
// visitor reads. The old name may still be written down, and should be, so that
// whoever knew it finds the project; what it may not do is appear unmarked. So
// the assertion is on that shape and not on a list of allowed lines: a rewrap or
// a new sentence goes on passing, an unmarked alias does not, in any of the three
// languages.
describe('the old name appears only as a former name (T-0254)', () => {
  // T-0255: CONTRIBUTING.md was outside T-0254's list and kept the same unmarked
  // alias through that sweep, with nothing left watching it. The export carries
  // the file to GitHub, so it lives under the same rule as the six above.
  const PUBLIC_DOCS = [
    'README.md',
    'doc/locales/README.ru.md',
    'doc/locales/README.ja.md',
    'doc/guide/guide.en.md',
    'doc/guide/guide.ru.md',
    'doc/guide/guide.ja.md',
    'CONTRIBUTING.md',
  ];

  // Enough of each language to say "this used to be its name". A translation pass
  // that reaches for a word missing from here fails loudly and adds it, which is
  // the right way round: the alternative is a guard that cannot see the Japanese.
  const FORMER_NAME_MARKERS = [
    /formerly|earlier name|previously|used to be/i,
    // `\w` is ASCII-only in a JavaScript regexp, so the Cyrillic ranges are spelled out.
    /прежн[а-яё]+ (название|имя)|называл[а-яё]+ раньше|раньше/i,
    /旧名|旧称|以前/,
  ];

  // Paragraphs, not lines: the marker and the name land in one sentence, and a
  // later rewrap moves the line break without moving the sentence.
  const paragraphs = (text) => text.split(/\n\s*\n/);

  for (const file of PUBLIC_DOCS) {
    it(`${file}: every \`agentboard\` is marked as the name that used to be`, () => {
      // Case-sensitive on purpose. `AGENTBOARD_ROOT` is the live variable name,
      // documented in these same files and not renamed by this task (T-0249).
      const unmarked = paragraphs(read(file))
        .filter((paragraph) => paragraph.includes('agentboard'))
        .filter((paragraph) => !FORMER_NAME_MARKERS.some((marker) => marker.test(paragraph)));

      assert.deepEqual(
        unmarked,
        [],
        `${file} carries \`agentboard\` without saying it is the former name — ` +
          'either mark it as the old name or write `briefboard`'
      );
    });
  }
});

// T-0256: CONTRIBUTING.md said `test:verbose` passed `--test-timeout` itself,
// and that stopped being true an hour after it was written — T-0250 routed both
// scripts through `tools/test-run.mjs`, so the limit is now defined there once.
// A document's claim about an npm script is checkable against package.json, so
// it is checked here rather than reread: which scripts get the wrapper's
// protection, that none of them carries a limit of its own, and what the wrapper
// protects them from.
describe('CONTRIBUTING.md describes the test wrapper that exists (T-0256)', () => {
  const WRAPPER = 'tools/test-run.mjs';
  const running = () => section('CONTRIBUTING.md', /^## Running the tests/m);

  const wrappedScripts = () => {
    const pkg = JSON.parse(read('package.json'));
    const scripts = Object.entries(pkg.scripts).filter(([, command]) => command.includes(WRAPPER));
    assert.ok(scripts.length > 1, `package.json must keep more than one script on ${WRAPPER}`);
    return scripts;
  };

  it('every script that runs the suite is named where the wrapper is described', () => {
    const text = running();
    assert.ok(text.includes(WRAPPER), `the section must name ${WRAPPER} as what the scripts run`);
    for (const [name] of wrappedScripts()) {
      assert.ok(text.includes(name), `\`${name}\` runs the suite and the section never shows it`);
    }
  });

  // The sentence the section now rests on is "the limit is defined in one place":
  // a script that grew a copy of the flag would make it false again, in exactly
  // the way it was false before, and the doc alone cannot notice.
  it('no npm script carries a per-test limit of its own', () => {
    for (const [name, command] of wrappedScripts()) {
      assert.doesNotMatch(
        command,
        /--test-timeout/,
        `\`${name}\` sets its own limit — CONTRIBUTING.md says ${WRAPPER} defines it once`
      );
    }
    assert.match(read(WRAPPER), /--test-timeout=/, `${WRAPPER} is where the limit is set`);
  });

  it('names all three runs the wrapper refuses', () => {
    const text = running();

    assert.match(text, /git status --porcelain/, 'the working copy a run has to give back (T-0111)');
    // The kill reaches the grandchild running the test file, not just the runner
    // — the half that makes the guard work on Windows (T-0244).
    assert.match(text, /process \*{0,2}tree/, 'the silent run, and how far the kill reaches');
    assert.match(text, /executed nothing|executed no tests/, 'and the run that ran nothing (T-0250)');
  });

  // A fourth thing the wrapper measures and a third it refuses: what every test
  // FILE cost is printed and nothing more is done with it, because a file's wall
  // time is not a property of the file (T-0335). The section has to say both
  // halves. Saying only the first would read as a refusal the wrapper does not
  // make, and would send the next reader to add a kill that this suite measured
  // as worse than useless: splitting the one file CI cancelled took the count
  // over the bound from one to eight.
  it('says the per-file total is printed here and enforced on CI, not the other way round', () => {
    const text = running();

    assert.match(text, /every test FILE/, 'the file half of what the limit bounds');
    assert.match(text, /does\s+not fail the run for it/, 'and that the wrapper only reports it');
  });
});

// T-0254: this file is read once per release, by someone about to publish, and
// three of its facts had gone false. The npm token one cost a release attempt:
// RELEASING.md said a classic Automation token bypasses 2FA, and the registry
// answered `403 ... granular access token with bypass 2fa enabled is required`.
// A checklist is worth exactly what its statements are worth, so the corrections
// get a guard rather than a reader's memory.
describe('RELEASING.md tells the truth about publishing (T-0254)', () => {
  // Same reasoning as the translation-step check above: the export drops this
  // file, so the public tree has nothing to read (T-0252).
  const skip = skipOutsideExport('RELEASING.md');

  it('names the token type the registry actually accepts', { skip }, () => {
    const text = read('RELEASING.md');
    assert.match(text, /granular access token/i, 'the token type that publishes');
    assert.match(text, /bypass/i, 'and the option on it that has to be enabled explicitly');
    assert.match(text, /Read and write/i, 'and the permission it needs on the package');
  });

  it('leaves no Automation token standing as the way to publish', { skip }, () => {
    // The word itself may stay — a reader who set one up needs to be told it
    // stopped working — but only inside the paragraph that says so.
    const stale = read('RELEASING.md')
      .split(/\n\s*\n/)
      .filter((paragraph) => /Automation/.test(paragraph))
      .filter((paragraph) => !/no longer/i.test(paragraph));

    assert.deepEqual(stale, [], 'an Automation token is named without saying it no longer publishes');
  });

  it('warns that the token cannot be checked before the publish', { skip }, () => {
    const text = read('RELEASING.md');
    assert.match(text, /npm whoami/, 'the command that passes with a token that cannot publish');
    assert.match(text, /atomic/, 'and why a refusal at publish is survivable: the version stays free');
  });

  it('the Status section reads the version off the registry instead of naming it', { skip }, () => {
    const status = section('RELEASING.md', /^## Status/im);
    assert.match(status, /npm view briefboard versions?/, 'the command that cannot go stale');
    assert.doesNotMatch(
      status,
      /latest[^\n]*\d+\.\d+\.\d+/i,
      'a latest version written here is wrong one release later — this section named 0.1.1 while npm served 0.2.0'
    );
  });
});

// T-0336: v0.7.0 was tagged, and given a release page, on a commit whose CI run
// had ALREADY failed — `git push` returning was read as the end of the release.
// Four earlier releases were green, so nothing had ever made the omission
// visible. The tag and the page were themselves performed every release and
// written in no step, so there was nowhere for a check to be inserted: the fix
// had to make them steps first.
//
// What is asserted here is the ORDER of the procedure and the two commands that
// look interchangeable and are not — never the prose around them, which is free
// to be rewritten.
describe('RELEASING.md reads CI before it tags (T-0336)', () => {
  // Same reasoning as the two blocks above: the export drops this file, so the
  // public tree has nothing to read (T-0252).
  const skip = skipOutsideExport('RELEASING.md');

  // The numbered procedure only. `npm publish` appears again in the npm notes
  // below it, and an index taken over the whole file would compare a step
  // against a footnote.
  const procedure = () => section('RELEASING.md', /^## Publish an update/im);

  // Each act, identified by the command that performs it rather than by its
  // step number — renumbering the list is allowed, reordering it is the defect.
  const ACTS = [
    ['the push', /git -C \S*briefboard-public push\b/],
    ['the CI check', /gh run watch\b/],
    ['the tag', /git -C \S*briefboard-public tag -a\b/],
    ['the release page', /gh release create\b/],
    ['the npm publish hand-off', /^\s+npm publish\b/m],
  ];

  it('push, CI, tag, page, publish — in that order', { skip }, () => {
    const text = procedure();
    const at = ACTS.map(([name, pattern]) => {
      const found = text.search(pattern);
      assert.notStrictEqual(found, -1, `the procedure must carry ${name} (${pattern})`);
      return [name, found];
    });

    for (let i = 1; i < at.length; i += 1) {
      assert.ok(
        at[i - 1][1] < at[i][1],
        `${at[i - 1][0]} must come before ${at[i][0]} — v0.7.0 was tagged on a run that had already failed`
      );
    }
  });

  it('names the one command whose EXIT CODE carries the verdict', { skip }, () => {
    // `gh run watch --exit-status` returns non-zero for a failed run: measured
    // 2026-08-24 on 32666486468 (v0.7.0) -> exit 1, and 32713392381 (v0.7.1)
    // -> exit 0. Without the flag it reports the same thing and exits 0, which
    // is a step that gets read as done.
    assert.match(
      procedure(),
      /gh run watch[^\n]*--exit-status/,
      'the check must be the form that fails, not the form that prints'
    );
  });

  it('warns that `gh run view` exits 0 on a failed run', { skip }, () => {
    // The trap this card is about, wearing a different command. Measured on
    // 32666486468: `gh run view --json conclusion,status,displayTitle` answers
    // `"conclusion":"failure"` and exits **0**. Anything that read its exit
    // code would be a release gate that passes forever.
    const text = procedure();
    assert.match(text, /gh run view\b/, 'the readback is named');
    const warning = text
      .split(/\n\s*\n/)
      .filter((paragraph) => /gh run view|run view/.test(paragraph))
      .filter((paragraph) => /exits?\s+\*{0,2}0/.test(paragraph));
    assert.notDeepEqual(warning, [], '`gh run view` is named without saying its exit code is 0 on a red run');
  });

  it('warns that `--commit` needs the full sha', { skip }, () => {
    // Measured 2026-08-24: `gh run list --commit 18d56b2 ...` printed nothing
    // and exited 0, while the same command with the full 40-character sha
    // returned 32666486468 seconds later. A retry loop keyed on "no output
    // yet" would therefore wait forever on a run that had already finished.
    const text = procedure();
    assert.match(text, /gh run list[^\n]*--commit/, 'the command that finds the run');
    assert.match(text, /full 40-character sha/i, 'and the thing about it that silently returns nothing');
  });

  it('says the check exists only for the public repo, and why', { skip }, () => {
    // Not a caveat: it is the reason the step sits after the push instead of
    // beside the local suite. `gh` in the dev repo answers
    // `failed to determine base repo: no git remotes found`, exit 1.
    const text = procedure();
    // Deliberately NOT a bare /no git remote/: the step quotes gh's own
    // `failed to determine base repo: no git remotes found`, so that pattern
    // stays satisfied by the error message even with the explanation deleted.
    // Caught by mutation — the guard has to name the private repo.
    assert.match(
      text,
      /private dev repo has NO git remote/i,
      'the reason the check cannot happen earlier: there is no run to read until the push'
    );
    assert.match(text, /-R shinKatana0\/briefboard/, 'so every command names the repo explicitly');
  });

  it('a red run stops the release before all three of the things that are hard to withdraw', { skip }, () => {
    const text = procedure();
    const red = text.slice(text.search(/\*\*Red\*\*/));
    assert.notStrictEqual(red, '', 'the procedure must say what a red run does');
    assert.match(red, /no tag/i, 'no tag');
    assert.match(red, /release page/i, 'no release page');
    assert.match(red, /npm publish/, 'and no publish');
    // The recovery, without which "stops here" reads as "the release is lost".
    assert.match(red, /further commit/i, 'and how the release resumes: a further commit, tagged instead');
  });
});

// T-0336, the other half. The workflow pinned `node-version: '22'` and nothing
// else. That is not a detail of CI configuration: node applies `--test-timeout`
// to the per-FILE test on 22 and does not on 24 (T-0335), so the one version CI
// ran and the one version the maintainer runs disagree about what a green suite
// means — and the maintainer's box is the one that cannot see the failure.
//
// Both properties below are structural, and both are false of the file this
// card replaced: it had no matrix at all. Neither asserts a version number,
// because which versions belong there is a measurement that will move; what
// must not come back is a suite verified on exactly one runtime, or a matrix
// that stops reporting once any member fails.
describe('CI runs more than one Node, and says which one failed (T-0336)', () => {
  const WORKFLOW = '.github/workflows/test.yml';

  it('the suite runs on at least two Node versions', () => {
    const text = read(WORKFLOW);
    const matrix = /node-version:\s*\[([^\]]*)\]/.exec(text);
    assert.ok(matrix, `${WORKFLOW} must drive npm test from a node-version matrix`);
    const versions = matrix[1]
      .split(',')
      .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    assert.ok(
      versions.length >= 2,
      `${WORKFLOW} verifies the release on ${versions.length} Node version(s): ${versions.join(', ')} — ` +
        'a single pin is how v0.7.0 was tagged on a red run that a green local suite could not have caught'
    );
  });

  it('one red version does not cancel the others', () => {
    // Without this, the matrix answers "at least one version failed" instead of
    // naming which — and the release step that reads the run (RELEASING.md
    // step 6) has nothing to act on beyond "stop".
    assert.match(
      read(WORKFLOW),
      /fail-fast:\s*false/,
      `${WORKFLOW} must set fail-fast: false, or a matrix cannot say WHICH version failed`
    );
  });
});

// T-0482, the axis T-0336 left out. That matrix crossed Node versions and
// nothing else: every job pinned one runner, so the platform the maintainer
// actually works on — and the one every timing number in this repository was
// measured on — had no runner at all.
//
// Not symmetry for its own sake. Measured 2026-08-28 at 2f5cb27, one commit
// seen from both sides: T-0480 failed deterministically on Linux and was a
// load-dependent race on Windows, 0 fail on Windows 11 / node 24 against 1 fail
// on Linux. The reverse is just as available, because the suite is
// `spawnSync`-bound and CONTRIBUTING.md records it at 706.0s on Windows against
// 169s on CI Linux — a defect that only a slow spawn exposes has no runner that
// can see it.
//
// Structural, and naming no operating system, for the reason the T-0336 pair
// names no version: WHICH platforms belong there is a measurement that will
// move. What must not come back is a suite verified on exactly one of them, or
// verified on several under names that cannot tell them apart.
describe('CI runs the suite on more than one operating system (T-0482)', () => {
  const WORKFLOW = '.github/workflows/test.yml';
  const JOB = 'test';

  // The suite's own job, sliced from its key at two-space indent to the next
  // key at that indent. Same technique as the engines-floor block below, and
  // for the same reason: this repository has no YAML parser and will not grow
  // one for a test. It matters that the slice is the `test` job — `runs-on`
  // appears in every job, and the property here is about the one that runs
  // `npm test`.
  const job = () => {
    const text = read(WORKFLOW);
    const start = text.search(new RegExp(`^  ${JOB}:$`, 'm'));
    assert.notStrictEqual(start, -1, `${WORKFLOW} must carry a \`${JOB}\` job — it is what runs the suite`);
    const rest = text.slice(start);
    const end = rest.slice(1).search(/\n {2}[\w-]+:\n/);
    return end === -1 ? rest : rest.slice(0, end + 1);
  };

  // Every value the matrix gives a dimension, from both forms it can be written
  // in: the `key: [a, b]` list and the `- key: c` entry of an `include`.
  const dimensionValues = (text, dimension) => {
    const declarations = new RegExp(`^[ \t]*-?[ \t]*${dimension}:[ \t]*(\\S.*)$`, 'gm');
    const values = new Set();
    let found;
    while ((found = declarations.exec(text)) !== null) {
      const raw = found[1].trim().replace(/\s+#.*$/, '');
      const items = raw.startsWith('[') ? raw.replace(/^\[|\]$/g, '').split(',') : [raw];
      for (const item of items) {
        const value = item.trim().replace(/^['"]|['"]$/g, '');
        if (value) values.add(value);
      }
    }
    return [...values];
  };

  it('the suite runs on at least two operating systems, and each job names the one it ran on', () => {
    const text = job();

    // The runner has to come OUT of the matrix. A literal `runs-on` is how this
    // job looked before this card, and against one a platform dimension is
    // decoration: it would multiply the jobs and every one of them would still
    // run on the platform written here.
    const runsOn = /runs-on:\s*\$\{\{\s*matrix\.([\w-]+)\s*\}\}/.exec(text);
    assert.ok(
      runsOn,
      `${WORKFLOW} pins the \`${JOB}\` job's \`runs-on\` instead of taking it from the matrix — ` +
        'then every job runs on one platform whatever else the matrix says'
    );
    const dimension = runsOn[1];

    const platforms = dimensionValues(text, dimension);
    assert.ok(
      platforms.length >= 2,
      `${WORKFLOW} runs the suite on ${platforms.length} operating system(s): ${platforms.join(', ')} — ` +
        'one platform cannot see a defect the other manufactures, and T-0480 was both on the same commit'
    );

    // Two dimensions, so a job called `node 24` is now ambiguous: with both
    // platforms red the checks list would show two of them and a reader could
    // not tell which. This is T-0336's own lesson — a matrix exists to say
    // WHICH member failed — applied to the axis it did not have.
    const name = /^ {4}name:[ \t]*(.+)$/m.exec(text);
    assert.ok(name, `the \`${JOB}\` job must carry a \`name\`, or the checks list shows only the job id`);
    for (const key of [dimension, 'node-version']) {
      assert.match(
        name[1],
        new RegExp(`\\$\\{\\{\\s*matrix\\.${key}\\s*\\}\\}`),
        `the \`${JOB}\` job's name does not mention \`matrix.${key}\` — ` +
          'a name that omits a dimension gives two different jobs the same label'
      );
    }
  });
});

// T-0338: CONTRIBUTING.md's Requirements said `Node.js >= 21` and meant it for
// everyone. Measured on Linux, one file at a time, that is false for the SUITE:
// tests/test-run.test.js is 27 pass / 8 fail / 0 cancelled on node:21 and 35
// pass / 0 fail on 22 and 24, so a contributor who believed the document got
// eight failures it promised they would not.
//
// There are two floors, not one, and they belong to two different audiences —
// `engines.node` promises what USING briefboard needs, the suite is what THIS
// REPOSITORY needs, and the tarball carries no `tests/` and no
// tools/test-run.mjs. Neither number is written in this file. Both are read out
// of the tree — `engines.node` for one, the CI matrix for the other — because a
// literal here would go stale exactly the way the document did, and the test
// would then assert that two stale numbers agree.
describe('CONTRIBUTING.md states both Node floors, and neither can drift (T-0338)', () => {
  const WORKFLOW = '.github/workflows/test.yml';
  const requirements = () => section('CONTRIBUTING.md', /^## Requirements/m);

  const engineFloor = () => {
    const range = JSON.parse(read('package.json')).engines.node;
    const floor = /(\d+)/.exec(range);
    assert.ok(floor, `engines.node is ${JSON.stringify(range)} and names no version at all`);
    return floor[1];
  };

  // The lowest version the matrix runs `npm test` on IS the suite's floor: those
  // jobs are the only thing that decides whether the suite passes on a version.
  const matrixFloor = () => {
    const matrix = /node-version:\s*\[([^\]]*)\]/.exec(read(WORKFLOW));
    assert.ok(matrix, `${WORKFLOW} must drive npm test from a node-version matrix`);
    const versions = matrix[1]
      .split(',')
      .map((entry) => Number(entry.trim().replace(/^['"]|['"]$/g, '')))
      .filter((version) => Number.isFinite(version));
    assert.ok(versions.length > 0, `${WORKFLOW}'s matrix names no version`);
    return String(Math.min(...versions));
  };

  // Each bullet of the Requirements list, whole: the floors are one bullet each,
  // and asserting on the section as a whole would let the suite's number sit in
  // the paragraph about users and still pass.
  // Wrapping collapsed, so rewrapping a paragraph cannot fail a test and moving
  // a claim out of the section must. Same technique as the T-0217 block above.
  const flat = (text) => text.replace(/\s+/g, ' ');
  const bullets = () => requirements().split(/\n- /).slice(1);
  const bulletAbout = (re) => bullets().filter((bullet) => re.test(bullet));

  it("the user's floor is the one engines.node promises", () => {
    const using = bulletAbout(/engines\.node/);
    assert.notDeepEqual(using, [], 'no bullet ties a floor to `engines.node`');
    assert.ok(
      using.some((bullet) => bullet.includes(`>= ${engineFloor()}`)),
      `the bullet about engines.node must state >= ${engineFloor()}, the floor package.json actually promises`
    );
  });

  it("the suite's floor is the lowest version CI runs the suite on", () => {
    const suite = bulletAbout(/suite/i);
    assert.notDeepEqual(suite, [], "no bullet states what running this repository's suite needs");
    assert.ok(
      suite.some((bullet) => bullet.includes(`>= ${matrixFloor()}`)),
      `the bullet about the suite must state >= ${matrixFloor()}, the lowest version ${WORKFLOW} runs it on`
    );
  });

  // The assertion that fails if the document goes back to one number. Both cases
  // above would still pass with the matrix lowered to the engines floor and the
  // document following it down — this is what says the two are different things.
  it('they are two different numbers, and the suite needs the higher one', () => {
    const engines = Number(engineFloor());
    const suite = Number(matrixFloor());
    assert.ok(
      suite > engines,
      `the suite floor (${suite}) must be above the floor engines.node promises (${engines}) — ` +
        'one number for both audiences is the claim T-0338 was filed on'
    );
  });

  // Without this the two numbers read as a contradiction rather than as a split,
  // and the next reader closes the gap by raising `engines.node` — which would
  // make the package's promise smaller than the truth for no reason.
  it('says why the two can differ: the package does not carry the test tooling', () => {
    const text = flat(requirements());
    assert.match(text, /files.{0,40}package\.json|package\.json.{0,40}files/, 'the allowlist that separates them');
    assert.match(text, /tools\/test-run\.mjs/, 'named, because that is the file the suite needs and the tarball lacks');
  });

  // The suite floor is a measurement, and this document quotes its measurements
  // with the figure that makes them one. `cancelled 0` is that figure here:
  // without it the eight failures could be a loaded machine rather than node.
  it('the suite floor is quoted with the measurement behind it', () => {
    const text = flat(requirements());
    assert.match(text, /cancelled/i, 'the figure that makes it the node version and not the machine');
    assert.match(text, /T-0338/, 'and the card that measured it');
  });

  // The number is stated in two places and one of them is a code comment, which
  // is exactly where a corrected fact fails to reach.
  it('every Node version `npm test` claims in this document is the suite floor', () => {
    const running = section('CONTRIBUTING.md', /^## Running the tests/m);
    const claimed = [...running.matchAll(/Node(?:\.js)? >= (\d+)/g)].map((m) => m[1]);
    assert.notDeepEqual(claimed, [], 'the section that shows `npm test` must say what it needs');
    for (const version of claimed) {
      assert.strictEqual(
        version,
        matrixFloor(),
        `\`npm test\` is documented as needing Node >= ${version} where the suite's floor is ${matrixFloor()}`
      );
    }
  });
});

// T-0339: `engines.node` promised a floor that nothing checked. Every job in the
// matrix runs `npm test`, whose own floor is 22 (T-0338), so a `21` entry there
// would be permanently red for a reason no user of the package ever meets — and
// leaving it out meant the advertised floor was verified by nothing at all.
//
// The job that closes it runs the PRODUCT on that version instead: the packed
// tarball, installed into an empty project, then the CLI and the board. What
// makes it a check rather than a second declaration is that it never names a
// version — it reads one out of `engines.node`, so lowering the floor moves the
// job onto the version the package now claims.
describe('the floor engines.node claims is verified by something that can pass on it (T-0339)', () => {
  const WORKFLOW = '.github/workflows/test.yml';
  const JOB = 'engines-floor';

  // The job's own block: from its key at two-space indent to the next key at
  // that indent, or the end. Sliced rather than parsed because this repository
  // has no YAML parser and will not grow one for a test.
  const job = () => {
    const text = read(WORKFLOW);
    const start = text.search(new RegExp(`^  ${JOB}:$`, 'm'));
    assert.notStrictEqual(start, -1, `${WORKFLOW} must carry a \`${JOB}\` job — nothing else checks engines.node`);
    const rest = text.slice(start);
    const end = rest.slice(1).search(/\n {2}[\w-]+:\n/);
    return end === -1 ? rest : rest.slice(0, end + 1);
  };

  // The floor step alone, not the whole job. Caught by mutation: the step's
  // `set -euo pipefail` could be deleted and the case below still passed,
  // because the SMOKE step further down carries a line of its own that the
  // pattern was happy with.
  const floorStep = () => {
    const text = job();
    const start = text.search(/^ {6}- id: floor$/m);
    assert.notStrictEqual(start, -1, `${JOB} must compute the floor in a step of its own`);
    const rest = text.slice(start);
    const end = rest.slice(1).search(/\n {6}- /);
    return end === -1 ? rest : rest.slice(0, end + 1);
  };

  // The inline program the floor step runs, taken out of the workflow and run
  // here against fixtures. Asserting on its TEXT would say nothing about what it
  // does with an `engines.node` it cannot read, which is the case that went
  // wrong: piped into $GITHUB_OUTPUT it printed the error and exited 0.
  const floorProgram = () => {
    const program = /node -e '([\s\S]*?)'/.exec(floorStep());
    assert.ok(program, `the ${JOB} job must read the version with an inline node program`);
    return program[1];
  };

  const runFloorOn = (engines) => {
    const dir = tempDir('engines-floor-');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '0.0.0', engines: { node: engines } })
    );
    return spawnSync(process.execPath, ['-e', floorProgram()], { cwd: dir, encoding: 'utf8' });
  };

  it('the job runs the product, and never the suite', () => {
    const text = job();
    assert.doesNotMatch(
      text,
      /npm test\b/,
      `${JOB} must not run \`npm test\`: the suite's floor is above the one this job exists to check`
    );
    assert.match(text, /npm pack\b/, 'it packs the tarball');
    assert.match(text, /npm install\b/, 'and installs it, so what runs is what a user receives');
    assert.match(text, /"\$bb" init|briefboard init/, 'then drives the CLI');
    assert.match(text, /api\/board/, 'and asks the board for the task the CLI wrote');
  });

  // The load-bearing property. A pinned version here turns the check back into a
  // declaration that happens to be run: the floor could be lowered to anything
  // and this job would go on passing on the version somebody typed.
  it('the version it installs is read out of engines.node, never written here', () => {
    const text = job();
    assert.match(text, /engines\.node/, 'the floor comes from the package');
    assert.match(
      text,
      /node-version:\s*\$\{\{\s*steps\.\w+\.outputs\.\w+\s*\}\}/,
      `${JOB} must install the version it computed, not one written in the workflow`
    );
    assert.doesNotMatch(
      text,
      /node-version:\s*['"]?\d/,
      `${JOB} pins a Node version of its own — then lowering engines.node changes nothing here`
    );
  });

  it('reads the floor out of a range', () => {
    const found = runFloorOn('>=21');
    assert.strictEqual(found.status, 0, found.stderr);
    assert.strictEqual(found.stdout.trim(), '21', 'the floor of `>=21` is 21');
  });

  it('a lowered floor moves the job onto the version the package now claims', () => {
    const found = runFloorOn('>=14');
    assert.strictEqual(found.status, 0, found.stderr);
    assert.strictEqual(
      found.stdout.trim(),
      '14',
      'lowering engines.node must move this job, or the check verifies a number nobody promised'
    );
  });

  // Measured 2026-08-24: with the program piped into $GITHUB_OUTPUT the step
  // took `tee`'s status, so `">=lts"` printed the error and the job went green.
  // A check that exits 0 when it could not see is the failure this job exists to
  // prevent, wearing the job's own clothes.
  it('an engines.node it cannot read fails the job instead of passing it', () => {
    const found = runFloorOn('>=lts');
    assert.notStrictEqual(found.status, 0, 'a range with no version in it must fail the step, not skip the check');
    assert.match(found.stderr, /names no version/, 'and say what it could not read');
  });

  // The same trap one level up: the step around the program must not swallow a
  // non-zero status on its way to $GITHUB_OUTPUT.
  it('the step around it does not pipe that exit code away', () => {
    const text = floorStep();
    assert.match(text, /set -euo pipefail/, 'the floor step fails on the first command that fails');
    assert.doesNotMatch(
      text,
      /node -e '[\s\S]*?'\s*\|/,
      'the program is piped, so the step reports the last command in the pipeline instead of the program'
    );
  });
});

// T-0340: eight things were done at every release and written in no step —
// performed because the person performing them remembered, which is a step that
// stops happening the first time somebody else does the release. T-0336 fixed
// the same shape for the tag and the release page, made from no instruction
// across seven tags and nine pages.
//
// Two of the eight carry more than the rest and are asserted as such: reading
// the commit author OUT OF THE COMMIT, which is what keeps a personal address
// out of a public repository, and the `npm pack --dry-run` shasum against the
// registry's `dist.shasum`, which is the only thing connecting the tree that was
// audited to the tarball users install.
describe('RELEASING.md carries the checks that were only ever remembered (T-0340)', () => {
  // Same reasoning as the blocks above: the export drops this file, so the
  // public tree has nothing to read (T-0252).
  const skip = skipOutsideExport('RELEASING.md');

  // The numbered procedure only. `npm pack --dry-run` and `npm view` both appear
  // again in the npm notes and the Status section below it, and an index taken
  // over the whole file would compare a step against a footnote.
  const procedure = () => section('RELEASING.md', /^## Publish an update/im);
  const paragraphsAbout = (text, re) => text.split(/\n\s*\n/).filter((paragraph) => re.test(paragraph));

  it('the export audit is a step, and it is over before anything is pushed', { skip }, () => {
    const text = procedure();
    const audit = text.search(/_authToken/);
    const push = text.search(/git -C \S*briefboard-public push\b/);
    assert.notStrictEqual(audit, -1, 'the procedure must carry the audit for personal data');
    assert.ok(audit < push, 'an audit after the push is an audit of public history, which the Rules forbid rewriting');
    assert.match(text, /absolute path/i, 'absolute paths');
    assert.match(text, /test@briefboard\.invalid/, 'the only address that belongs in the tree');
    // Added 2026-08-24 after a day spent on a tester's cards: the one item on
    // the list nobody would think to grep for.
    assert.match(text, /project whose reports|tester/i, "and the name of somebody else's project");
    assert.match(text, /`?RELEASING\.md`? is absent/i, 'and that this file did not travel');
  });

  it('the commit author is read out of the commit, not out of the config', { skip }, () => {
    const text = procedure();
    assert.match(text, /log -1 --format/, 'the command that reads the author off the commit itself');
    assert.match(text, /users\.noreply\.github\.com/, 'and the identity it has to be');
    // The sentence that makes it a check rather than a habit. Without it the
    // step reads as "the config is set up right", which is what it is not:
    // `user.email` answers what the NEXT commit will use.
    const why = paragraphsAbout(text, /git config user\.email/);
    assert.notDeepEqual(why, [], 'the config is named nowhere as the thing this check deliberately does not trust');
  });

  it('what changed is counted, and a deletion is what it looks for', { skip }, () => {
    const text = procedure();
    assert.match(text, /show --stat/, 'the command that shows the size of the release commit');
    assert.match(text, /deleted/i, 'and the thing the count exists to catch');
  });

  it('the tagger identity is read out of the tag', { skip }, () => {
    // Not the commit author's check twice: an annotated tag carries an identity
    // of its own, so a correct commit says nothing about it.
    assert.match(
      procedure(),
      /taggeremail|taggername/,
      'the tag has an identity of its own, and nothing reads it back'
    );
  });

  it('the release page is checked for the three things that make it invisible', { skip }, () => {
    const text = procedure();
    assert.match(text, /gh release view\b/, 'the page is read back after it is created');
    assert.match(text, /isDraft/, 'a draft nobody but the author can see');
    assert.match(text, /isPrerelease/, 'a pre-release that is not offered as current');
    assert.match(text, /isLatest/, 'and that it is the one a visitor lands on');
  });

  it('the shasum is measured before the publish and compared with the registry after', { skip }, () => {
    const text = procedure();
    const pack = text.search(/npm pack --dry-run/);
    const publish = text.search(/^\s+npm publish\b/m);
    // Anchored to a line of its own: step 11 QUOTES `npm view briefboard
    // version` in its prose, and a loose pattern for one of these commands is
    // satisfied by a sentence about it with the step deleted (the mistake
    // T-0336's public-repo guard was caught making).
    const registry = text.search(/^\s+npm view briefboard dist\.shasum$/m);
    assert.notStrictEqual(pack, -1, 'the procedure must take the tarball shasum');
    assert.notStrictEqual(registry, -1, 'and read the registry back for it');
    assert.ok(pack < publish, 'measured before the publish, or it is not the tree that was audited');
    assert.ok(publish < registry, 'and read off the registry after, or there is nothing there yet');
    // The two numbers on their own are two numbers; the step has to say they
    // must be EQUAL, which is the whole content of the check.
    //
    // Deliberately NOT a bare /audited tree/i: step 10 quotes "the audited tree
    // is the shipped tree" as the phrase this proves, so that pattern stays
    // satisfied with the comparison itself deleted. Caught by mutation, the
    // same way T-0336's public-repo guard was.
    const compared = paragraphsAbout(text, /dist\.shasum/).filter((paragraph) =>
      /\bequal|identical|\bmatch/i.test(paragraph)
    );
    assert.notDeepEqual(compared, [], 'the registry shasum is named without saying it has to equal the packed one');
  });

  it('the publish is confirmed to have landed', { skip }, () => {
    assert.match(
      procedure(),
      /^\s+npm view briefboard version$/m,
      'until the registry answers the new version the release is not done, whatever the tag says'
    );
  });

  it('writing the release record is a step, not a convention', { skip }, () => {
    const text = procedure();
    assert.match(text, /### Release record/, 'the section it writes');
    assert.match(text, /task\.mjs note/, 'and the command that writes it');
  });

  // The order is the claim: each of these is performed where it can still change
  // the outcome. The audit before the push, the shasum before the publish, the
  // registry read after it. Renumbering the list is allowed; reordering it is
  // the defect, so every act is found by its command and never by its number.
  it('audit, push, CI, tag, page, pack, publish, registry, record — in that order', { skip }, () => {
    const text = procedure();
    const ACTS = [
      ['the export audit', /_authToken/],
      ['the push', /git -C \S*briefboard-public push\b/],
      ['the CI check', /gh run watch\b/],
      ['the tag', /git -C \S*briefboard-public tag -a\b/],
      ['the release page', /gh release create\b/],
      ['the tarball shasum', /npm pack --dry-run/],
      ['the npm publish hand-off', /^\s+npm publish\b/m],
      ['the registry read-back', /^\s+npm view briefboard dist\.shasum$/m],
      ['the release record', /### Release record/],
    ];
    const at = ACTS.map(([name, pattern]) => {
      const found = text.search(pattern);
      assert.notStrictEqual(found, -1, `the procedure must carry ${name} (${pattern})`);
      return [name, found];
    });
    for (let i = 1; i < at.length; i += 1) {
      assert.ok(at[i - 1][1] < at[i][1], `${at[i - 1][0]} must come before ${at[i][0]}`);
    }
  });
});

// T-0296: `update`'s category table is written five times — `CATEGORIES` in
// bin/briefboard-init.mjs, a table in each of the three guides, and a prose list
// in README.md — and until now nothing counted them against each other. T-0294
// added two categories at once and changed a third's behaviour; the review that
// caught the stale rows was a person reading five lists side by side, which is
// exactly the check that should not be a human's job.
//
// The names are read out of the code, never carried here as an array of our own:
// a copy would go stale the way the documents did and would then assert that two
// stale lists agree, which is worse than no test at all. Same reasoning, and the
// same technique, as the route list of T-0229 above.
describe('the documented update categories are the ones the code produces (T-0296)', () => {
  const INIT = 'bin/briefboard-init.mjs';
  const GUIDES = ['doc/guide/guide.en.md', 'doc/guide/guide.ru.md', 'doc/guide/guide.ja.md'];
  const README = 'README.md';

  // Parsed rather than imported. bin/briefboard-init.mjs is ESM against a CJS
  // suite, so `require` is out — but `await import()` is out too, and for a worse
  // reason than the module system: the file dispatches on `process.argv` at the
  // top level, so importing it under the test runner reads the runner's own argv,
  // falls through to `usageError` and takes the process down.
  function categories() {
    const source = read(INIT);
    const list = /const CATEGORIES = \[([^\]]*)\]/.exec(source);
    assert.ok(list, `${INIT} must keep CATEGORIES as a literal array — it is what this test reads`);

    const names = list[1]
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    assert.ok(names.length > 1, `only ${names.length} name(s) were read out of CATEGORIES in ${INIT}`);

    return names.map((name) => {
      // The name is spliced into a pattern below, so it has to be a plain
      // identifier — an entry this cannot resolve fails here rather than quietly
      // matching nothing.
      assert.match(name, /^[A-Za-z_$][\w$]*$/, `CATEGORIES holds \`${name}\`, which is not a constant this can resolve`);
      const assigned = new RegExp(String.raw`^const ${name} = '([^']*)';`, 'm').exec(source);
      assert.ok(assigned, `CATEGORIES names ${name}, and ${INIT} has no \`const ${name} = '...'\` to resolve it to`);
      return assigned[1];
    });
  }

  // The one table in a guide whose header row names `--apply`. That flag and the
  // category strings themselves are untranslated in all three files — which is
  // the only reason the Russian and Japanese tables can be counted at all.
  function tableRows(file) {
    const lines = read(file).split('\n');
    const headers = lines.map((line, i) => [line, i]).filter(([line]) => /^\|/.test(line) && /`--apply`/.test(line));
    assert.strictEqual(
      headers.length,
      1,
      `${file} must carry exactly one \`--apply\` category table, and ${headers.length} were found`
    );

    const rows = [];
    for (let i = headers[0][1] + 1; i < lines.length && lines[i].startsWith('|'); i++) {
      const first = lines[i].split('|')[1].trim();
      if (/^:?-+:?$/.test(first)) continue; // the header separator
      const name = /^`(.+)`$/.exec(first);
      assert.ok(
        name,
        `${file}: the category table row \`${lines[i].slice(0, 60)}\` has no backticked category in its first column`
      );
      rows.push(name[1]);
    }
    assert.ok(rows.length, `${file}: the \`--apply\` category table has no rows`);
    return rows;
  }

  // README's list is prose, not a table, so it is read as the backticked tokens
  // of the bullet that carries it, minus the three kinds of token that plainly
  // are not categories: a flag, a file name, and the command itself.
  function readmeNames() {
    const bullet = section(README, /^## Updating an installed project/im)
      .split(/\n- /)
      .find((item) => /The plan comes first/.test(item));
    assert.ok(bullet, `${README}: the update section must keep the bullet that lists the categories`);

    const tokens = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    return tokens.filter((t) => !t.startsWith('-') && !t.endsWith('.md') && !t.startsWith('briefboard '));
  }

  for (const file of GUIDES) {
    it(`${file}: every category the code produces has a row`, () => {
      const rows = tableRows(file);
      for (const category of categories()) {
        assert.ok(
          rows.includes(category),
          `${file}: \`${category}\` is a category \`update\` prints and the table has no row for it`
        );
      }
    });

    it(`${file}: every row names a category the code produces`, () => {
      const produced = categories();
      for (const row of tableRows(file)) {
        assert.ok(
          produced.includes(row),
          `${file}: the table has a row for \`${row}\`, which \`update\` does not print`
        );
      }
    });
  }

  // Order, not only membership: the three tables are read side by side whenever a
  // translation is checked, and a row that moved is the same drift as a row that
  // went missing — one document explaining the categories in another sequence.
  for (const file of GUIDES.slice(1)) {
    it(`${file}: the table carries the same rows in the same order as guide.en.md`, () => {
      const english = tableRows(GUIDES[0]);
      const rows = tableRows(file);
      for (let i = 0; i < Math.max(english.length, rows.length); i++) {
        assert.strictEqual(
          rows[i],
          english[i],
          `${file}: row ${i + 1} is \`${rows[i] ?? '(missing)'}\` where guide.en.md has \`${english[i] ?? '(missing)'}\``
        );
      }
    });
  }

  it(`${README}: the prose list names every category the code produces`, () => {
    const named = readmeNames();
    for (const category of categories()) {
      assert.ok(
        named.includes(category),
        `${README}: \`${category}\` is a category \`update\` prints and the prose list never names it`
      );
    }
  });

  it(`${README}: the prose list names no category the code does not produce`, () => {
    const produced = categories();
    for (const name of readmeNames()) {
      assert.ok(
        produced.includes(name),
        `${README}: the prose list names \`${name}\`, which \`update\` does not print`
      );
    }
  });
});

// T-0325: `in_progress` means an agent is on the task, and a dispatch that never
// reached a session puts the task back. A guarantee a reader cannot find is one
// nobody relies on — and this one changes what a status MEANS, which is the
// guide's own subject. Asserted against the section rather than the file: a
// sentence somewhere in three thousand lines is not the same as the promise
// standing where a reader meets the drop.
describe('the guide states what in_progress guarantees (T-0325)', () => {
  const GUIDE = 'doc/guide/guide.en.md';
  const workerSession = () => section(GUIDE, /^#{2,4} The worker session/im);

  it(`${GUIDE}: the worker-session section says a failed dispatch puts the task back`, () => {
    const text = workerSession();
    assert.match(text, /puts the task back/i, 'the guarantee itself');
    assert.match(text, /restores `ready`/, 'in the words of the status it restores');
    assert.match(
      text,
      /`in_progress`\s*\n?means an agent is on the task|`in_progress` means an agent is on the task/i,
      'and what the guarantee is about'
    );
  });

  it(`${GUIDE}: it names the two answers that keep the card, and the condition on the repair`, () => {
    const text = workerSession();
    assert.match(text, /`already-running`/, 'a live session for the task keeps it');
    assert.match(text, /`disabled`/, 'and so does a board with no worker command');
    assert.match(
      text,
      /moved in the meantime/i,
      'a repair that could overrule somebody else\'s decision would be worse than the state it fixes'
    );
  });
});

// T-0333: three commands now put a worker on a card, and they differ only in the
// status each begins from. Documented apart, they are exactly where a reader
// picks the wrong one - so the guide has to show them together, and this is what
// keeps a later edit from splitting them up again. The claim is checked against
// the SECTION, not the file: three names scattered over three thousand lines are
// not the same as three names in one place.
describe('the guide shows the three dispatches side by side (T-0333)', () => {
  const GUIDE = 'doc/guide/guide.en.md';
  const resuming = () => section(GUIDE, /^#{2,4} When the session dies/im);

  it(`${GUIDE}: one passage names all three, with the status each begins from`, () => {
    const text = resuming();
    for (const [command, from] of [['start', 'ready'], ['rework', 'review'], ['resume', 'in_progress']]) {
      const row = new RegExp('`' + command + '`[^\\n|]*\\|[^\\n|]*`' + from + '`');
      assert.match(text, row, `${command} must be shown together with the status it begins from`);
    }
  });

  it(`${GUIDE}: it says what makes this one different - it moves nothing`, () => {
    const text = resuming();
    assert.match(text, /writes no status|does not move/i, 'the card stays where it is');
    assert.match(text, /registry/i, 'a live session is read from the registry, not from the status');
    assert.match(text, /### Session questions/, 'and what this replaces is named, not hinted at');
  });
});

// T-0375. A mechanism nobody can see failing is not a fix, and neither is a rule
// nobody wrote down. The cleanup section is where a worktree is removed, so it is
// where the sentence about the board inside it has to be — together with the
// command that finds the board when somebody skips the sentence, which is the
// half the incident actually cost an afternoon for.
describe('the orchestrator stops a detached board before removing its worktree (T-0375)', () => {
  const ORCHESTRATOR = 'agents/ORCHESTRATOR.md';
  const prose = (text) => text.replace(/\s+/g, ' ');

  it(`${ORCHESTRATOR}: the rule is in the cleanup section, where the removal happens`, () => {
    const text = prose(section(ORCHESTRATOR, /^### 7\. Maintenance/m));

    assert.match(text, /Stop the worktree's detached boards before you remove it/i, 'the rule itself');
    assert.match(text, /briefboard stop --pid/, 'the command, not just the idea');
    // The reason, without which the rule reads as a tidiness preference and is the
    // first thing an editing pass drops.
    assert.match(text, /does not go down with that worktree/i, 'why the board is still there at all');
    assert.match(text, /agent sessions/i, 'and what an unwatched board is holding');
    assert.match(text, /seven/i, 'the measurement that paid for the rule');
  });

  it(`${ORCHESTRATOR}: and how the board is found when the rule is skipped`, () => {
    const text = prose(section(ORCHESTRATOR, /^### 7\. Maintenance/m));

    // The whole point of the mechanism: the rule can be skipped, and when it is,
    // the failure has to be visible to a command rather than to `netstat`.
    assert.match(text, /briefboard status --all-projects/, 'the listing that survives the project');
    assert.match(text, /briefboard stop --pid \d+ --all-projects/, 'and the command that stops such a board');
    assert.match(text, /netstat/, 'against what it replaces, so the cost is on the page');
    assert.match(text, /refuses to guess|refuses/i, 'and that stop still will not act on a pid it was not given');
  });
});

// T-0374. The other half of that rule, on the side that actually leaked: the
// seven boards were a WORKER's own probes, and nothing mechanical reaches a
// process started by hand outside the suite and outside the board. So the
// instrument is a written rule — and a written rule holds only while the
// sentence is on the page, which is what this asserts.
//
// It has to say three things, and each of them is a separate way the rule fails:
// stop what you started (or nothing does), check before you report (or nobody
// learns you did not), and do NOT stop somebody else's (or a worker ends a
// session that is still running, which is the opposite mistake).
describe('the worker stops the boards it started, and reports the sweep (T-0374)', () => {
  const prose = (text) => text.replace(/\s+/g, ' ');
  const RULE = /^#### You stop every board you start/m;

  for (const file of ['agents/WORKER.md', '.claude/agents/worker.md']) {
    it(`${file}: the rule is in step 2, where a worker starts a board`, () => {
      const text = prose(section(file, RULE));

      assert.match(text, /Stop the boards you started before you report/i, 'the rule itself');
      assert.match(text, /briefboard stop --pid \d+/, 'the command, not just the idea');
      // The same reason ORCHESTRATOR.md §7 gives, in the same words: without it
      // the rule reads as a tidiness preference and is the first thing an
      // editing pass drops.
      assert.match(text, /does not go down with that worktree/i, 'why the board is still there at all');
      assert.match(text, /agent sessions/i, 'and what an unwatched board is holding');
      assert.match(text, /seven/i, 'the measurement that paid for the rule');
    });

    it(`${file}: the check happens before the report, and the report carries it`, () => {
      const rule = prose(section(file, RULE));
      assert.match(rule, /briefboard status --all-projects/, 'the listing that survives the project');
      // The instruction, not the comment in the code block: a `# before you
      // report` beside the command satisfies any assertion about when it runs
      // while saying nothing about the report, which is where the answer has to
      // end up.
      assert.match(rule, /say in your report what it printed/i, 'and that what it printed is reported');

      // A check nobody reads is not a check: the reviewer sees the report, not
      // the worker's terminal, so the listing has to reach step 3.
      const submit = prose(section(file, /^### 3\. Submit for review/m));
      assert.match(submit, /briefboard status --all-projects/, 'step 3 asks for what the listing printed');
    });

    it(`${file}: and it does not turn the worker into a sweeper of everyone's boards`, () => {
      const text = prose(section(file, RULE));

      // `--all-projects` lists the whole machine. A worker that acts on all of it
      // ends a session that is still running — which is why the seven were left
      // standing when they were found, and why the sweep stayed with the
      // orchestrator (ORCHESTRATOR.md §7).
      assert.match(text, /not yours to end/i, "somebody else's board is not the worker's to stop");
      assert.match(text, /report the rest/i, 'what it does with them instead');
      assert.match(text, /ORCHESTRATOR\.md/, 'and whose the sweep is');
    });
  }
});

// T-0422. T-0384 built the review record and documented its FORMAT; nothing told
// the one agent that would ever write a row that it exists. A shelf with no user
// stays empty, and every card goes on being accepted by a prose verdict alone —
// which is the state the record was filed against. So the instrument is again a
// written rule, in the section where the review actually happens, and a written
// rule holds only while the sentence is on the page.
//
// Three things have to be there, and each is a separate way the rule fails:
// read it before accepting (or the absence is never seen), write rows with the
// verdicts and the typed evidence (or the reviewer does not know what a row can
// say), and write NOTHING when no per-criterion work was done (or a record of
// `insufficient-evidence` everywhere makes the absence unmeasurable, and T-0420
// is left arguing from noise).
describe('the reviewer is told the review record exists, and what not to do with it (T-0422)', () => {
  const ORCHESTRATOR = 'agents/ORCHESTRATOR.md';
  const prose = (text) => text.replace(/\s+/g, ' ');
  const review = () => prose(section(ORCHESTRATOR, /^### 5\. Review/m));

  it(`${ORCHESTRATOR}: the record is read before the card is accepted`, () => {
    const text = review();

    assert.match(text, /Read the record before you accept/i, 'the rule itself');
    assert.match(text, /node tools\/task\.mjs review-record T-0007/, 'the command, not just the idea');
    // What the read is FOR. Without these the instruction reads as a formality,
    // and a formality is skipped: the point is that the absence is what shows.
    assert.match(text, /criteria with no row/i, 'the criteria nobody reviewed');
    assert.match(text, /no evidence at all/i, 'and the verdicts resting on nothing');
    assert.match(text, /stale/i, 'and the rows a later brief edit invalidated');
  });

  it(`${ORCHESTRATOR}: a row's verdict and its typed evidence are both on the page`, () => {
    const text = review();

    // The write, with its flags — the same reason the §7 rule carries `stop --pid`.
    assert.match(text, /review-record T-0007 --criterion 3 --verdict/, 'the write command');
    // All three verdicts. The backticks keep `satisfied` from matching inside
    // `not-satisfied`, which would let two thirds of the set go missing unnoticed.
    assert.match(text, /`satisfied`/, 'satisfied');
    assert.match(text, /`not-satisfied`/, 'not-satisfied');
    assert.match(text, /`insufficient-evidence`/, 'insufficient-evidence, the one prose could never express');

    // The property the whole record rests on: a reviewer types a TYPE, never a
    // class, so "the worker says so" cannot be filed as "I saw it". If this
    // sentence goes, the format still refuses the promotion — but the reviewer
    // meeting the command here no longer knows that is why the field is missing.
    assert.match(text, /class comes with the type/i, 'the class is a property of the type');
    assert.match(text, /REPORTED/, 'and the classes are named');
    assert.match(text, /OBSERVED/, 'so the difference the record exists to keep is visible');
    assert.match(text, /AI_INFERRED/, 'including the one no model may write a verdict from');
    assert.match(text, /agents\/PROTOCOL\.md/, 'the format the practice defers to');
    assert.match(text, /format wins/i, 'and which of the two is wrong when they disagree');
  });

  it(`${ORCHESTRATOR}: an empty record is the right answer, and done is not gated on one`, () => {
    const text = review();

    assert.match(text, /writes nothing/i, 'what a reviewer with no per-criterion work does');
    assert.match(text, /NO review record/, 'and what the read then says, which is true');
    assert.match(text, /unmeasurable/i, 'why a row of insufficient-evidence everywhere is worse than none');

    // The constraint this section was written inside: T-0420 decides from data
    // whether `done` should be gated. A rule here that required a record would
    // be that gate in prose, decided before the numbers — so the sentence saying
    // it is not required is load-bearing, not a hedge, and is asserted as such.
    // No negative assertion is attempted against a future gating phrasing: it
    // would match wordings, not meanings, and this positive sentence is what an
    // editing pass would have to delete to introduce the gate.
    assert.match(text, /offered, not required/i, 'the record is offered');
    assert.match(text, /`done` is not gated on it/i, 'and accepting a card does not wait on one');
  });
});

// T-0423. Two documents described a /rework the code had stopped performing, and
// they were wrong for different reasons — which is why both halves are asserted
// here rather than one standing in for the other.
//
// The first half is new (T-0390): a live session no longer means "refused before
// anything is written". That holds only for a session of THIS board's; one on a
// second board on the same project is invisible to the guard, so the transition
// and the round are written, the registry file refuses the dispatch, and both are
// given back — a 200 with `rolledBack: true` and `status: review`, not a 409. A
// machine caller reads §3.6 and acts on the status code, so the distinction
// belongs to the contract and not to a reader's goodwill.
//
// The second half was false from the day T-0348 shipped: the guide went on
// calling the round derived and stored nowhere while `- reworked:` was being
// written on every exit from review. It survived because the sentence was true
// when it was written, which is the failure mode a doc test is for.
describe('the documents describe the rework the code performs (T-0423)', () => {
  const PROTOCOL = 'agents/PROTOCOL.md';
  const GUIDE = 'doc/guide/guide.en.md';
  const prose = (text) => text.replace(/\s+/g, ' ');

  // The one bullet, not the file: §3.6 documents a dozen endpoints, and every
  // token below appears somewhere among the others. A claim checked against three
  // thousand lines is not checked at all.
  const reworkEndpoint = () => {
    const text = read(PROTOCOL);
    const start = text.indexOf('- `POST /api/task/:id/rework`');
    assert.notStrictEqual(start, -1, `${PROTOCOL} must document POST /api/task/:id/rework`);
    const rest = text.slice(start + 1);
    const end = rest.indexOf('\n   - `POST ');
    return prose(end === -1 ? rest : rest.slice(0, end));
  };

  const reworkSection = () => prose(section(GUIDE, /^#{3,4} Sending it back: a rework round/im));

  it(`${PROTOCOL}: the rework endpoint gives both outcomes of a live session, and names rolledBack`, () => {
    const text = reworkEndpoint();

    assert.match(text, /`already-running`/, 'the class both refusals carry');
    // The refusal that still happens before any write, and the one that no
    // longer does. Both status codes must be on the page: a contract that names
    // only one of them is what sent the caller looking for a 409 it will not get.
    assert.match(text, /409/, 'this board\'s own session is refused before the write');
    assert.match(text, /\*\*200\*\*|\b200\b/, 'and another board\'s is answered 200 after it');
    assert.match(text, /second board on the same project|another board|other board/i,
      'whose session makes the difference');
    assert.match(text, /`rolledBack: true`|`rolledBack`/,
      'the field that says which of the two happened');
    assert.match(text, /`status: review`|status.{0,12}`review`/,
      'and the status that answer carries');
  });

  it(`${PROTOCOL}: the two are not offered as two refusal classes`, () => {
    const text = reworkEndpoint();
    // The trap this bullet was rewritten around: `already-running` is one class
    // and could not be anything else, so a reader must be told to key on
    // `rolledBack` rather than on a reason string — which is exactly what the
    // server does at that call site.
    assert.match(text, /class in both|same class|either way/i, 'the class does not distinguish them');
    assert.match(text, /tells them apart|says which/i, 'and what does');
  });

  it(`${GUIDE}: the rework section says a live session can be refused after the write`, () => {
    const text = reworkSection();

    assert.match(text, /second board on the same project/i, 'the case the guard cannot see');
    assert.match(text, /`rolledBack`/, 'what the answer carries');
    assert.match(text, /`review` again|back to \*\*`review`\*\*/i, 'and where the card ends up');
  });

  it('no English document calls the rework round derived and stored nowhere', () => {
    for (const file of ['README.md', PROTOCOL, GUIDE]) {
      const text = read(file);
      // The three spellings the claim was actually written in. T-0348 added
      // `- reworked:` and left every one of them standing.
      //
      // Tied to the word `round`, and not left as a bare phrase: `stored
      // nowhere` is a TRUE sentence a few lines further down README's CLI
      // reference, where it says `acceptance-review`'s AI result is printed and
      // written to no card. A negative assertion broad enough to catch this
      // claim anywhere would forbid that one too — which is how a doc test
      // starts deleting correct sentences.
      assert.doesNotMatch(
        text,
        /\bround\b[\s\S]{0,120}stored nowhere/i,
        `${file} still says the rework round is stored nowhere`
      );
      assert.doesNotMatch(text, /derived,? never stored/i, `${file} still calls the round never stored`);
      assert.doesNotMatch(
        text,
        /no field is added to the backlog/i,
        `${file} still says the backlog gains no field for the round`
      );
    }
  });

  it(`${GUIDE}: it says where the round is written instead, and that the count is the fallback`, () => {
    const text = reworkSection();

    assert.match(text, /`- reworked:`/, 'the field the transition writes');
    assert.match(text, /fallback/i, 'the heading count survives, as the fallback it now is');
    // The half a reader acts on: a round given back is not a round, and the
    // record goes back with the status. Without this the field reads as a
    // counter that only ever grows.
    assert.match(text, /takes the record back out|puts the recorded count back/i,
      'a dispatch that started nothing un-writes it');
  });

  it(`${GUIDE}: the --json reference no longer derives the round as its first answer`, () => {
    const cli = prose(section(GUIDE, /^#{3,4} `rework` — send a card in `review` back/im));
    assert.match(cli, /`- reworked:`/, 'the recorded count is what `round` is read from');
    assert.match(cli, /fallback/i, 'and the derivation is named as the fallback');
  });
});

// T-0433. T-0428 replaced racing with a queue in tools/test-run.mjs, and the
// mechanism is invisible from the outside: what an agent meets is a notice it has
// never been told about. Two things then go wrong on their own — a wait that
// prints gets read as a hang and killed, and a `Starting ANYWAY` run gets read as
// a clean measurement. Neither is recoverable later: the reviewer sees the report,
// not the log.
//
// So each document has to carry three claims, and each is a distinct failure:
// there is nothing to check first (or the old convention comes back as a
// courtesy), the waiting notice is the queue (or it is killed), and `Starting
// ANYWAY` costs a failure its credibility (or a manufactured red is filed as a
// regression).
describe('the role documents describe the test queue, not a check before it (T-0433)', () => {
  const prose = (text) => text.replace(/\s+/g, ' ');
  const WORKER_RULE = /^#### The full suite queues itself/m;
  const REVIEW = /^### 5\. Review/m;

  const passages = [
    ['agents/WORKER.md', WORKER_RULE],
    ['.claude/agents/worker.md', WORKER_RULE],
    ['agents/ORCHESTRATOR.md', REVIEW],
  ];

  for (const [file, heading] of passages) {
    it(`${file}: a full run takes the machine's turn, so nothing is checked first`, () => {
      const text = prose(section(file, heading));

      assert.match(text, /takes the machine's turn/i, 'what the run does by itself');
      assert.match(text, /T-0428/, 'the card that made it true, so the claim can be checked');
      assert.match(text, /second run waits/i, 'and what the other run does instead of racing');
    });

    it(`${file}: the waiting notice is named as the queue rather than a hang`, () => {
      const text = prose(section(file, heading));

      // The literal line, not a paraphrase: an agent matches what it sees on
      // screen against what it was told, and `waiting for the full test run` is
      // what tools/test-run.mjs actually prints.
      assert.match(text, /waiting for the full test run already in flight/, 'the notice as it is printed');
      assert.match(text, /pid/i, 'which names the pid it waits for');
      assert.match(text, /not a hang/i, 'and the reading that would otherwise kill it');
    });

    it(`${file}: \`Starting ANYWAY\` is what costs a failure its credibility`, () => {
      const text = prose(section(file, heading));

      assert.match(text, /Starting ANYWAY/, 'the line that appears in the log');
      // The consequence, which is the whole reason the line is documented: after
      // it the run was not alone, and a red in an untouched file is what two
      // suites at once manufacture.
      assert.match(text, /not evidence/i, 'what such a failure is worth');
      assert.match(text, /re-run/i, 'and what is done about it before it is believed');
      assert.match(text, /does not touch/i, 'in a file the branch never touched');
    });

    it(`${file}: no sentence sends an agent to look for a running suite first`, () => {
      const text = read(file);
      // A flat `doesNotMatch` on `Get-Process` would forbid the passage itself,
      // which names the old convention in order to bury it (T-0348 is the same
      // shape: a negative assertion broad enough to catch the claim anywhere
      // deletes the correct sentence too). So every mention is required to sit
      // inside a sentence that forbids it — reintroduced as a plain directive,
      // it has none of these words around it.
      const forbids = /Do not look for|Do not put the old convention|used to stand|wrong\s+in both directions|not merely made redundant/i;
      let from = 0;
      for (;;) {
        const at = text.indexOf('Get-Process', from);
        if (at === -1) break;
        const window = text.slice(Math.max(0, at - 400), at + 400);
        assert.match(window, forbids,
          `${file} mentions Get-Process at offset ${at} without forbidding the check`);
        from = at + 'Get-Process'.length;
      }
    });
  }

  it('agents/ORCHESTRATOR.md: the orchestrator runs in the same queue as its workers', () => {
    // The half that is only true for this document: §5 verification and a wave's
    // workers serialise against each other, so the wall clock of a wave is not
    // the sum a reader would predict from the cards alone.
    const text = prose(section('agents/ORCHESTRATOR.md', REVIEW));
    assert.match(text, /same queue|in that queue/i, 'that its own runs queue with theirs');
    assert.match(text, /wave/i, 'and where the cost lands');
  });
});

// T-0437. T-0428 made a full run take the machine's turn and print what it is
// waiting for; T-0433 put those lines into the role documents *quoted*, because an
// agent matches what it meets on screen against what it was told and a paraphrase
// does not survive that match. The block above holds the quotes to the documents.
// Nothing held them to the code: reword `holderLine()` or `GAVE_UP_LINES` in
// tools/test-run.mjs and every test stayed green while three documents described a
// notice that is no longer printed — one more instance of two copies of one notion
// drifting apart, which this repository caught five times in a single day.
//
// The literals are read out of the source and never carried here as strings of our
// own: a copy in this file would go stale exactly as a document can, and would then
// assert that two stale copies agree. Parsed rather than imported, for a harder
// reason than T-0296's module system: tools/test-run.mjs spawns the suite at the
// top level and ends in `process.exit()`, so importing it under the runner would
// start a second suite and take this one down with it.
//
// Deliberately NOT compared: the interpolated values — the pid, the seconds, the
// cwd, the number of runs ahead — the line wrapping (every comparison below is on
// whitespace-collapsed text), and the sentences of the give-up block that no
// document quotes. What is compared is what a reader acts on: the two lines by
// which each notice is recognised on screen, that the wait names the pid it waits
// for, and that the give-up block says such a failure is to be re-run rather than
// believed.
describe('the queue notice the documents quote is the one the run prints (T-0437)', () => {
  const TEST_RUN = 'tools/test-run.mjs';
  const prose = (text) => text.replace(/\s+/g, ' ').trim();
  const WORKER_RULE = /^#### The full suite queues itself/m;
  const REVIEW = /^### 5\. Review/m;

  const passages = [
    ['agents/WORKER.md', WORKER_RULE],
    ['.claude/agents/worker.md', WORKER_RULE],
    ['agents/ORCHESTRATOR.md', REVIEW],
  ];

  // `holderLine()` in full, from its `const` to the `;` that ends the arrow body —
  // there is no other `;` inside it. Everything below is read out of this.
  function holderSource() {
    const declaration = /const holderLine = [\s\S]*?;\n/.exec(read(TEST_RUN));
    assert.ok(declaration, `${TEST_RUN} must keep \`holderLine\` as one \`const\` — it is what this test reads`);
    return declaration[0];
  }

  // The waiting notice's first template chunk: the prose before the first
  // interpolated value. The character class stops at a `${`, so a chunk that begins
  // interpolating fails here rather than quietly matching a shorter string.
  function waitingNotice() {
    const chunk = /const holderLine = [^\n]*\n\s*`([^`$]+)`/.exec(holderSource());
    assert.ok(
      chunk,
      `${TEST_RUN} must open \`holderLine\` with a plain template chunk — that opening prose is what the role documents quote`
    );
    const notice = prose(chunk[1]);
    assert.ok(notice.length > 30, `only ${notice.length} characters were read as the waiting notice out of ${TEST_RUN}`);
    return notice;
  }

  // The give-up block, as the lines of its literal array.
  function gaveUpLines() {
    const block = /const GAVE_UP_LINES = \[([\s\S]*?)\]/.exec(read(TEST_RUN));
    assert.ok(block, `${TEST_RUN} must keep \`GAVE_UP_LINES\` as a literal array — it is what this test reads`);
    const lines = [...block[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
    assert.ok(lines.length > 1, `only ${lines.length} line(s) were read out of GAVE_UP_LINES in ${TEST_RUN}`);
    return lines;
  }

  // What a reader recognises the give-up run by: the block's opening sentence,
  // which is the only part of it every document carries.
  const gaveUpMarker = () => gaveUpLines()[0].split('.')[0].trim();

  for (const [file, heading] of passages) {
    it(`${file}: the waiting notice it quotes is the line the run prints`, () => {
      const notice = waitingNotice();
      assert.ok(
        prose(section(file, heading)).includes(notice),
        `${file} quotes a waiting notice that ${TEST_RUN} no longer prints — it now prints "${notice}"`
      );
    });

    it(`${file}: the give-up line it names is the one the run prints`, () => {
      const marker = gaveUpMarker();
      assert.ok(
        prose(section(file, heading)).includes(marker),
        `${file} names a give-up line that ${TEST_RUN} no longer prints — it now prints "${marker}"`
      );
    });
  }

  it('every give-up line a document quotes is a line the run still prints', () => {
    const marker = gaveUpMarker();
    const printed = prose(gaveUpLines().join('\n'));
    let checked = 0;

    for (const [file, heading] of passages) {
      // A fenced block carrying the marker is a copy of what the run prints. Its
      // first line is the interpolated `gave up after ...s waiting for pid ...`
      // and cannot be matched literally; every line below it is static, and a
      // document is held only to the lines it chose to quote.
      for (const fence of section(file, heading).match(/```\n[\s\S]*?```/g) || []) {
        if (!fence.includes(marker)) continue;
        for (const line of fence.split('\n').slice(1, -1)) {
          if (/^briefboard:/.test(line)) continue;
          const quoted = prose(line);
          if (!quoted) continue;
          checked += 1;
          assert.ok(
            printed.includes(quoted),
            `${file} quotes "${quoted}", and ${TEST_RUN} no longer prints it`
          );
        }
      }
    }

    // Without this the loop would pass on documents that quote nothing at all,
    // which is one of the states it exists to catch.
    assert.ok(checked >= 3, `only ${checked} quoted give-up line(s) were found across the role documents`);
  });

  // The two claims the documents make about the notices, checked where they are
  // printed. A reword may say either differently and stay green; a reword that
  // drops the claim leaves every document above promising something the run no
  // longer does, which is why the message names them.
  it('the waiting notice still names the pid it waits for', () => {
    assert.match(
      holderSource(),
      /pid \$\{[^}]*\bpid\b/,
      `the role documents say the notice names the pid it waits for, and \`holderLine\` in ${TEST_RUN} no longer interpolates one`
    );
  });

  it('the give-up block still says such a failure is re-run rather than believed', () => {
    const printed = prose(gaveUpLines().join('\n'));
    assert.match(
      printed,
      /re-run/i,
      `the role documents tell an agent to re-run such a failure alone, and ${TEST_RUN} no longer says so`
    );
    assert.match(
      printed,
      /does not touch/i,
      `the role documents scope that to a file the branch does not touch, and ${TEST_RUN} no longer says so`
    );
  });
});

// T-0441: the `validate` section of each guide lists what the validator checks,
// and that list went stale three rules over — labels (T-0279), the dates
// (T-0170) and the `depends`/`briefs` spelling (T-0392) were all in
// server/validate.js while the guides still described the validator of before
// them. The English half of that gap outlived the correction of the other two,
// which is the state this card was filed for.
//
// What is asserted here is only what the CODE can be asked for, which is less
// than the whole list and deliberately so: the reasons a rule exists are prose
// and are derivable from nothing, so a test carrying its own copy of them would
// assert that two copies agree rather than that the document is true. Three
// things are derivable, and each is a way this list has actually gone wrong:
// the field names the validator singles out (the labels rule was missing from
// the English section until this card), the two label caps — numbers the guides
// quote outright, which would silently lie the day either changes — and the
// statuses that carry a closing date.
describe('the guides describe the validator the code implements (T-0441)', () => {
  const GUIDES = ['doc/guide/guide.en.md', 'doc/guide/guide.ru.md', 'doc/guide/guide.ja.md'];
  const VALIDATE = 'server/validate.js';
  // The heading is translated, the subcommand in it is not — which is the only
  // reason one pattern finds the section in all three files.
  const HEADING = /^### `validate`/m;

  const { MAX_LABEL_LEN, MAX_LABELS, CLOSED_STATUSES } = require('../server/parser.js');

  // The `- key:` fields validateFile() has a rule of its own about: the raw
  // status/type check, the labels check, and the two FILTERED_FIELDS entries.
  // Read out of the source rather than listed here, for T-0296's reason — a copy
  // goes stale exactly the way the documents did.
  function checkedFields() {
    const source = read(VALIDATE);
    const names = new Set();
    for (const [, key] of source.matchAll(/key === '([a-z]+)'/g)) names.add(key);

    const filtered = /const FILTERED_FIELDS = \{([\s\S]*?)\n\};/.exec(source);
    assert.ok(filtered, `${VALIDATE} must keep FILTERED_FIELDS as a literal object — it is what this test reads`);
    for (const [, key] of filtered[1].matchAll(/^ {2}([a-z]+):/gm)) names.add(key);

    assert.ok(names.size >= 4, `only ${names.size} checked field name(s) were read out of ${VALIDATE}`);
    return [...names].sort();
  }

  // The caps are numbers in prose, so each language needs its own frame around
  // the number — the number on its own would match a coincidence.
  const CAP_PHRASES = {
    'doc/guide/guide.en.md': (len, max) => [
      new RegExp(String.raw`longer than ${len} characters`),
      new RegExp(String.raw`more than ${max} labels`),
    ],
    'doc/guide/guide.ru.md': (len, max) => [
      new RegExp(String.raw`длиннее ${len} символов`),
      new RegExp(String.raw`больше чем ${max} меток`),
    ],
    'doc/guide/guide.ja.md': (len, max) => [
      new RegExp(String.raw`${len}文字を超える`),
      new RegExp(String.raw`${max}個を超えるラベル`),
    ],
  };

  for (const file of GUIDES) {
    it(`${file}: the validate section names every field the validator singles out`, () => {
      const text = section(file, HEADING);
      for (const field of checkedFields()) {
        assert.match(
          text,
          new RegExp(String.raw`\`-? ?${field}:?\``),
          `${VALIDATE} has a rule of its own about \`${field}\`, and the validate section of ${file} never mentions it`
        );
      }
    });

    it(`${file}: the validate section quotes the label caps the code enforces`, () => {
      const text = section(file, HEADING);
      for (const cap of CAP_PHRASES[file](MAX_LABEL_LEN, MAX_LABELS)) {
        assert.match(text, cap, `${file} no longer quotes the label cap server/parser.js enforces`);
      }
    });

    it(`${file}: the validate section names the statuses that carry a closing date`, () => {
      const text = section(file, HEADING);
      for (const status of CLOSED_STATUSES) {
        assert.match(
          text,
          new RegExp(String.raw`\`${status}\``),
          `${status} carries a closing date, and the validate section of ${file} never names it`
        );
      }
    });
  }
});

// T-0431: what a worker in THIS checkout has to know and the shipped documents
// cannot say. `agents/*.md` show `briefboard status --all-projects`, which is
// right for their reader — someone who ran `npm i briefboard` — and wrong here,
// where the name is on nobody's PATH; every worker dispatched over two days
// worked that out for itself, and one of them reached for `bin/briefboard.mjs`,
// which has never existed.
//
// So the checkout form is a PATH written in prose, and a path in prose is the
// thing that goes stale without anyone noticing. It is read back here against
// package.json and the file system rather than against a second copy of the
// string. The `agents/*.md` half is asserted too, for the same reason the
// section states it: a reader who takes the short form for a typo will "fix" a
// shipped file, and this test then says why it is not one.
describe('CONTRIBUTING.md carries what this checkout is not (T-0431)', () => {
  const FILE = 'CONTRIBUTING.md';
  const HEADING = /^## What this checkout is not/m;
  const prose = (text) => text.replace(/\s+/g, ' ');
  const pkg = () => JSON.parse(read('package.json'));
  const entryPoint = () => {
    const entry = pkg().bin && pkg().bin.briefboard;
    assert.ok(entry, 'package.json must bind `briefboard` to a file — that binding is what this section documents');
    return entry;
  };

  it('every command it gives runs the file package.json binds `briefboard` to', () => {
    const entry = entryPoint();
    // Every one of them, not "the section mentions the right path somewhere":
    // the first draft of this test matched anywhere in the section and stayed
    // green while one of the two example commands named `bin/briefboard.mjs`,
    // the file that has never existed.
    const named = [...section(FILE, HEADING).matchAll(/\bnode (bin\/[\w.-]+)/g)].map((m) => m[1]);
    assert.ok(named.length >= 1, `${FILE} must show the command that works in a checkout, and it shows none`);
    for (const shown of named) {
      assert.strictEqual(
        shown,
        entry,
        `package.json binds \`briefboard\` to ${entry}, and ${FILE} tells a contributor to run ${shown}`
      );
    }
  });

  it('that file exists, and the one the section says does not, does not', () => {
    const entry = entryPoint();
    assert.ok(fs.existsSync(path.join(ROOT, entry)), `package.json binds \`briefboard\` to ${entry}, which is not in the tree`);
    // The negative half is a claim about the tree, so it is checked against the
    // tree: adding this file would make the section's "there is no
    // bin/briefboard.mjs at all" false, and nothing else would notice.
    assert.ok(
      !fs.existsSync(path.join(ROOT, 'bin', 'briefboard.mjs')),
      `${FILE} says bin/briefboard.mjs does not exist, and now it does — say what it is instead`
    );
  });

  it('the role documents really do show the other form, and really do ship', () => {
    const short = 'briefboard status --all-projects';
    for (const doc of ['agents/WORKER.md', 'agents/ORCHESTRATOR.md']) {
      assert.ok(
        read(doc).includes(short),
        `${FILE} explains why ${doc} shows \`${short}\`, and ${doc} no longer does — the explanation now has no subject`
      );
    }
    assert.ok(
      (pkg().files || []).includes('agents'),
      `${FILE} says agents/*.md are wrong to "correct" because they ship, and package.json no longer ships them`
    );
  });

  it('the decision not to wrap it in an npm script is the one package.json makes', () => {
    const entry = entryPoint();
    const wrappers = Object.entries(pkg().scripts || {}).filter(([, cmd]) => cmd.includes(entry));
    assert.deepEqual(
      wrappers.map(([name]) => name),
      [],
      `${FILE} records a decision NOT to wrap the board CLI in an npm script — a script that exists while that ` +
        'paragraph stands is the third spelling the paragraph argues against'
    );
    assert.match(prose(section(FILE, HEADING)), /no `npm run` script/, `${FILE} must keep the decision, not just the outcome`);
  });

  // The second fact is the agent harness's and this repository holds no copy of
  // it, so there is nothing to read it back against: this is a presence check on
  // a section that would otherwise be deleted as noise by someone whose tool
  // does not have the guard. What it holds is the three things that make the
  // fact actionable — the paths it bites on, what to reach for instead, and the
  // card that owns it.
  it('the isolation guard is written down with what to do instead', () => {
    const text = prose(section(FILE, HEADING));
    assert.match(text, /doc\/eval\//, 'the paths the guard bites on');
    assert.match(text, /PowerShell/, 'the tool that has no such guard');
    assert.match(text, /T-0444/, 'the card that owns it upstream');
    assert.match(text, /external/, 'and that it is not ours to fix');
  });
});

// The two English documents already describe D.15 — that the tab's count and the
// section's can differ — and T-0524 was the card filed because they did not.
// D.16 puts the difference on the heading itself, so the same two documents now
// have to say the heading carries it; a heading no shipped document describes is
// the T-0524 defect one release later.
describe('the shipped documents describe the heading that reconciles (T-0542, D.16)', () => {
  const ENGLISH = ['README.md', 'doc/guide/guide.en.md'];

  for (const file of ENGLISH) {
    it(`${file}: says the heading carries both numbers where they differ, and one where they agree`, () => {
      const text = read(file);
      // The example is what makes it checkable by a reader: the two numbers and
      // the word that names the gap, in the order the heading draws them.
      assert.match(text, /NEEDS DECISION 20 · 3 undecided/, 'no example of the heading as it now reads');
      assert.match(text, /NEEDS DECISION 20`/, 'the case where the second number is absent is not shown');
      // Whitespace-tolerant: these are wrapped documents, and the phrase falls
      // across a line break in one of them.
      assert.match(text, /still\s+need\s+(a person|you)/, 'it does not say what the second number counts');
      // D.15 is not withdrawn by D.16, and the sentence T-0524 shipped stays.
      assert.match(text, /already answered/, 'the sentence describing the difference itself is gone');
    });
  }

  it('the four translated documents say nothing about it, which is the rule (T-0106)', () => {
    // Translations are written once per release, not in every task. If one of
    // them grew this paragraph, this branch broke that rule rather than kept it.
    for (const file of ['doc/locales/README.ru.md', 'doc/locales/README.ja.md', 'doc/guide/guide.ru.md', 'doc/guide/guide.ja.md']) {
      assert.ok(
        !read(file).includes('undecided'),
        `${file} was translated inside a task, which T-0106 puts in the release step`
      );
    }
  });
});

// T-0546: §7 gave two conditions for removing a worker's worktree and presented
// them as the test. They are necessary and not sufficient, and the case that
// breaks them is the ordinary one: a worker dispatched a minute ago has a branch
// still pointing at `main`, so it is "fully merged", and has written nothing, so
// it is "clean". Measured on 2026-09-07, a sweep run under that section removed
// 28 stale worktrees and attempted a 29th — a live one — and only the `locked`
// flag refused. The condition that was missing was stated in the section, as
// prose, a paragraph away from the list a reader uses as a checklist. So what is
// asserted here is that it is in the LIST, and that the two words the fix turns
// on survive a later pass for tone.
describe('the worktree test carries liveness, in the numbered list (T-0546)', () => {
  const FILE = 'agents/ORCHESTRATOR.md';
  const HEADING = /^### 7\. Maintenance: worker worktrees/m;
  const flat = (text) => text.replace(/\s+/g, ' ');

  // The numbered list only: from "1." to the fenced block under it. Asserting
  // against the whole section would pass on a third condition written anywhere
  // in it, which is the defect this test exists for.
  const conditions = () => {
    const text = section(FILE, HEADING);
    const start = text.search(/^1\. /m);
    assert.notStrictEqual(start, -1, `${FILE} §7 must give the conditions as a numbered list`);
    const rest = text.slice(start);
    const end = rest.indexOf('```');
    assert.notStrictEqual(end, -1, `${FILE} §7 must keep the runnable block under the list`);
    return flat(rest.slice(0, end));
  };

  it('there is a third condition, and it is about whether anything is working there', () => {
    const list = conditions();
    const third = list.search(/(^|\s)3\. /);
    assert.notStrictEqual(
      third,
      -1,
      `${FILE} §7 is back to two conditions — both of which a worker that has not committed yet satisfies`
    );
    const text = list.slice(third);
    assert.match(text, /locked/, 'the third condition must name the flag that refused the 29th removal');
    assert.match(
      text,
      /tools\/task\.mjs sessions/,
      'the third condition must name a command the repository has, or it is a thing to remember rather than check'
    );
  });

  it('it says the conditions are necessary, and that `locked` is a backstop', () => {
    // Two words, because the card is about the two ideas they carry: that the
    // list is necessary rather than sufficient, and that the lock is what
    // catches the mistake rather than what proves the removal safe. A rewrite
    // that drops either one puts the section back where it started.
    const text = flat(section(FILE, HEADING));
    assert.match(text, /necessary/, '§7 must say the conditions are necessary — the conflation with sufficient is the defect');
    assert.match(text, /backstop/, '§7 must keep `locked` a backstop rather than the test');
  });
});

// T-0546: three shipped documents now tell a reader that a project installed by
// `briefboard init` has the `briefboard` name and no `bin/` directory, which is
// why the checkout spelling is not simply the better one. That is a claim about
// COPY_ENTRIES, so it is read back against COPY_ENTRIES: adding `bin` to it, or
// renaming any of the directories, makes three documents false at once and
// nothing else in the suite would notice.
describe('what `init` copies is what the documents say it copies (T-0546)', () => {
  const DOCS = ['agents/ORCHESTRATOR.md', 'agents/WORKER.md', 'doc/guide/guide.en.md'];
  const flat = (text) => text.replace(/\s+/g, ' ');

  // Read as text, not imported: bin/briefboard-init.mjs is a CLI with a shebang
  // and importing it runs it.
  const copied = () => {
    const src = read('bin/briefboard-init.mjs');
    const line = /const COPY_ENTRIES = \[([^\]]*)\]/.exec(src);
    assert.ok(line, 'bin/briefboard-init.mjs must declare COPY_ENTRIES — the documents describe it');
    return [...line[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  };

  it('`init` still does not copy bin/, which is what makes the short form the installed reader\'s', () => {
    assert.ok(
      !copied().includes('bin'),
      'COPY_ENTRIES now copies bin/, so an installed project has both spellings and ' +
        `${DOCS.join(', ')} say it has one`
    );
  });

  for (const file of DOCS) {
    it(`${file}: the directories it lists are the ones COPY_ENTRIES names`, () => {
      const named = /`init` copies (.+?),? and not that one/.exec(flat(read(file)));
      assert.ok(named, `${file} must say what \`init\` copies, and no longer does`);
      const shown = [...named[1].matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\/$/, ''));
      // The two merged files are left out of the sentence on purpose: it is
      // about directories, and AGENTS.md / CLAUDE.md are merged rather than
      // copied whole.
      assert.deepEqual(
        shown,
        copied().filter((entry) => !entry.endsWith('.md')),
        `${file} lists directories \`init\` no longer copies, or misses one it does`
      );
    });
  }
});
