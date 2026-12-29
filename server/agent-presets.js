'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const trace = require('./trace');

const tools = new Map([
  ['codex', { harness: 'codex', args: 'exec' }],
  ['claude', { harness: 'claude-code', args: '-p' }],
  ['kimi', { harness: 'kimi-cli', args: '-p' }],
]);
const roles = new Map([
  ['worker', 'BRIEFBOARD_WORKER_CMD'],
  ['reviewer', 'BRIEFBOARD_REVIEW_CMD'],
]);
const prompts = {
  worker: 'Work on {id} as WORKER in the isolated worktree already prepared for you. Read agents/WORKER.md and the linked brief from the shared project at AGENTBOARD_ROOT. If tools/task.mjs is missing in this worktree, use the shared copy under AGENTBOARD_ROOT for task updates. Keep all existing permission controls. Report any blocked steps.',
  reviewer: 'Review {id} against the shared brief and the task branch diff. Report findings and missing evidence only. Do not edit files, merge or change status.',
};
const syntax = 'npx briefboard agents [--worker TOOL] [--reviewer TOOL] [--save [--replace]]';
const choices = 'Use codex, claude or kimi. Optional backend labels include :openai, :anthropic, :moonshot, :openai-compatible, :local and :custom.';
const validChoice = /^(codex|claude|kimi)(:(openai|anthropic|moonshot|openai-compatible|local|custom))?$/;
const windows = process.platform === 'win32';

// Discovery never starts an executable. Ignore implicit working-directory
// searches, project binaries injected by npx, and paths that could introduce
// substitutions into the session runner's quoted argv template.
function locate(name, project) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || /["{}\p{Cc}\p{Cf}]/u.test(dir)) continue;
    const file = path.join(dir, name + (windows ? '.exe' : ''));
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      const real = fs.realpathSync(file);
      if (inside(project, real) || inside(project, file) ||
          file.includes(path.sep + 'node_modules' + path.sep + '.bin' + path.sep)) continue;
      return file;
    } catch { /* Continue with the next absolute PATH directory. */ }
  }
  return null;
}

function location(project) {
  const key = createHash('sha256').update(project).digest('hex');
  return path.join(trace.briefboardHome(), 'agents', key + '.json');
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid local agent preset.');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved?.version === 1 && Array.isArray(saved.entries) && saved.entries.length > 0 &&
        saved.entries.length <= roles.size && saved.entries.every(e => roles.has(e?.role) &&
          typeof e.choice === 'string' && typeof e.file === 'string') &&
        new Set(saved.entries.map(e => e.role)).size === saved.entries.length) return saved.entries;
  } catch { /* Do not echo local file contents. */ }
  throw new Error('Unreadable local agent preset. Check ' + file);
}

function customConfiguration() {
  return [...roles.values(), 'BRIEFBOARD_ORCHESTRATOR_CMD', 'BRIEFBOARD_PROFILES',
    'BRIEFBOARD_INSIGHTS_ATTRIBUTION', 'BRIEFBOARD_SESSION_CMD'].some(key => process.env[key]?.trim());
}

// Generate templates from fixed literals only. An edited settings file cannot
// supply a command, extra arguments, a model flag or a new executable path.
function compile(project, entries) {
  const env = {};
  const attribution = [];
  const checked = [];
  for (const { role, choice, file } of entries) {
    if (!roles.has(role) || typeof choice !== 'string' || !validChoice.test(choice)) {
      throw new Error(choices);
    }
    const [tool, provider] = choice.split(':');
    const executable = locate(tool, project);
    if (!executable) throw new Error('Install ' + tool + (windows ? '.exe' : '') + ' on PATH outside this project, then retry.');
    if (file !== undefined && file !== executable) {
      throw new Error('Agent location changed. Check "npx briefboard agents" and save again with --save --replace.');
    }
    const { harness, args } = tools.get(tool);
    env[roles.get(role)] = '"' + executable + '" ' + args + ' "' + prompts[role] + '"';
    attribution.push({ profile: '', role, harness, provider: provider || null });
    checked.push({ role, choice, file: executable });
  }
  env.BRIEFBOARD_INSIGHTS_ATTRIBUTION = JSON.stringify(attribution);
  return { env, checked };
}

function persist(file, checked, replace) {
  const data = JSON.stringify({ version: 1, entries: checked }) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw new Error('Agent directory must not be a link.');
  const dest = replace ? file + '.' + randomUUID() : file;
  fs.writeFileSync(dest, data, { mode: 0o600, flag: 'wx' });
  if (replace) fs.renameSync(dest, file);
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

// Browser requests select only the same fixed tool names and backend labels as
// the CLI. Keep filesystem paths, argument templates and user settings private.
function createAgentCenter(root, runner, optIn) {
  const editable = optIn && !customConfiguration() && !process.env.BRIEFBOARD_SETUP_CMD;
  const nonce = randomUUID();
  let active = {};
  let epoch = 0;
  function snapshot() {
    const project = fs.realpathSync(root);
    const file = location(project);
    const paths = Object.fromEntries([...tools.keys()].map(tool => [tool, locate(tool, project)]));
    const detected = Object.keys(paths).filter(key => paths[key]);
    const git = locate('git', project);
    const repository = !!git && fs.existsSync(path.join(project, '.git'));
    const saved = {};
    let previous;
    let invalid = false;
    let moved = false;
    try {
      if (fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error();
      previous = read(file);
      for (const row of previous || []) {
        if (!validChoice.test(row.choice)) throw new Error();
        saved[row.role] = row.choice;
        if (row.file !== paths[row.choice.split(':')[0]]) moved = true;
      }
    } catch { invalid = true; }
    // An explicit serve --agents uses the saved presets. Only describe its
    // running roles as those tools when every compiled command matches.
    let enabled = active;
    if (!editable && previous && !invalid && !moved) {
      const { env } = compile(project, previous);
      if ([...roles.values(), 'BRIEFBOARD_INSIGHTS_ATTRIBUTION'].every(name => env[name] === process.env[name])) {
        enabled = saved;
      }
    }
    const revision = createHash('sha256').update(JSON.stringify([nonce, epoch, previous, paths, git])).digest('hex');
    const view = {
      revision, detected, repository, invalid, moved, saved, active: enabled, canDisable: editable && !!Object.keys(active).length,
      editable: editable && !invalid, windows,
      worker: runner.workerEnabled, reviewer: runner.orchestratorEnabled,
    };
    return { view, file, project, git, previous };
  }

  async function update(body) {
    if (!editable) return 'readOnly';
    if (body.confirm !== true || Object.keys(body).some(k => !['confirm', 'revision', 'worker', 'reviewer', 'disable'].includes(k))) {
      return 'invalid';
    }
    const disabling = body.disable === true;
    const entries = [];
    for (const role of roles.keys()) {
      if (!Object.hasOwn(body, role)) continue;
      if (typeof body[role] !== 'string' || !validChoice.test(body[role])) return 'invalid';
      entries.push({ role, choice: body[role] });
    }
    if (disabling ? entries.length : (!entries.length || Object.hasOwn(body, 'disable'))) return 'invalid';
    const before = snapshot();
    if (body.revision !== before.view.revision) return 'stale';
    if (!disabling) {
      if (!before.view.editable) return 'readOnly';
      if (!before.view.repository) return 'git';
      const head = await require('./git').runGit(before.git, ['rev-parse', '--verify', 'HEAD^{commit}'], before.project);
      if (!head.ok) return 'git';
    }
    // Recheck after the asynchronous Git read. From here through publication
    // this process cannot interleave another HTTP write or a new dispatch.
    const { view, file, project, previous } = snapshot();
    if (body.revision !== view.revision) return 'stale';
    if (!disabling && !view.editable) return 'readOnly';
    let selected;
    try { selected = compile(project, entries); } catch { return 'missing'; }
    const { env, checked } = selected;
    const result = runner.applyAgentPresets(env, () => {
      if (!disabling && JSON.stringify(previous) !== JSON.stringify(checked)) persist(file, checked, !!previous);
    });
    if (result) return result;
    active = Object.fromEntries(checked.map(row => [row.role, row.choice]));
    epoch++;
    return null;
  }

  return { snapshot: () => snapshot().view, update };
}

module.exports = {
  createAgentCenter,
  locate, location, read, compile, persist, customConfiguration,
  roles, tools, syntax, choices, windows,
};
