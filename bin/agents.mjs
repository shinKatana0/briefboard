import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import trace from '../server/trace.js';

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
  worker: 'Work on {id} as WORKER in the isolated worktree already prepared for you. Read agents/WORKER.md and the brief under AGENTBOARD_ROOT. Keep all existing permission controls. Report any blocked steps.',
  reviewer: 'Review {id} against the shared brief and the task branch diff. Report findings and missing evidence only. Do not edit files, merge or change status.',
};
const syntax = 'npx briefboard agents [--worker TOOL] [--reviewer TOOL] [--save [--replace]]';
const choices = 'Use codex, claude or kimi. Optional backend labels include :openai, :anthropic, :moonshot, :openai-compatible, :local and :custom.';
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
      if (real.startsWith(project + path.sep) || path.resolve(dir) === project ||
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

function parse(args) {
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error(syntax);
    seen.add(flag);
    if (flag === '--save' || flag === '--replace') continue;
    const role = flag.slice(2);
    if (!flag.startsWith('--') || !roles.has(role) || !args[i + 1]) throw new Error(syntax);
    entries.push({ role, choice: args[++i] });
  }
  const save = seen.has('--save');
  const replace = seen.has('--replace');
  if ((replace && !save) || (save && !entries.length)) throw new Error(syntax);
  return { entries, save, replace };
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
    if (!/^(codex|claude|kimi)(:(openai|anthropic|moonshot|openai-compatible|local|custom))?$/.test(choice)) {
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

export function configuredAgents(root) {
  const project = fs.realpathSync(root);
  if (customConfiguration()) throw new Error('Existing agent environment found. Use plain "npx briefboard serve" to keep it.');
  const saved = read(location(project));
  if (!saved) throw new Error('No saved roles here. Run "npx briefboard agents" first.');
  if (!locate('git', project) || !fs.existsSync(path.join(project, '.git'))) {
    throw new Error('Install Git and run from the root of your Git project with a first commit.');
  }
  const { env, checked } = compile(project, saved);
  console.log('Managed agents enabled for ' + trace.termSafe(project) + '. Dispatch can incur provider charges.');
  for (const row of checked) console.log(row.role + ' ' + row.choice + ' ' + trace.termSafe(row.file));
  return env;
}

function printAgentHelp() {
  console.log(syntax);
  console.log(choices);
  console.log('Example: npx briefboard agents --worker codex --reviewer claude --save');
  console.log('Use --save --replace to replace all saved roles. Backend labels do not change provider settings.');
}

export function agentsCommand(root, args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    printAgentHelp();
    console.log('Omit --save to preview. Sign in with each CLI separately.');
    console.log('Run npx briefboard serve --agents to use saved roles. Dispatch may incur provider charges.');
    return;
  }
  const project = fs.realpathSync(root);
  const file = location(project);
  const { entries, save, replace } = parse(args);
  console.log('Project ' + trace.termSafe(project));
  for (const tool of ['git', ...tools.keys()]) {
    const found = locate(tool, project);
    console.log(tool + '  ' + (found ? 'detected ' + trace.termSafe(found) : 'not found on PATH' + (windows ? ' (.exe required)' : '')));
  }
  if (!fs.existsSync(path.join(project, '.git'))) console.log('Open the root of a Git project before dispatch.');
  console.log('Authentication, version compatibility and permissions are unverified. No agent started.');
  console.log('Codex observation separately requires Insights enrollment and approved hooks.');
  if (customConfiguration()) console.log('Existing agent environment detected. Use plain "npx briefboard serve" to keep it.');
  const saved = read(file);
  if (saved) {
    console.log('Saved roles in ' + trace.termSafe(file));
    for (const row of saved) console.log(row.role + ' ' + trace.termSafe(row.choice));
  }
  if (!entries.length) {
    printAgentHelp();
  } else {
    const { checked } = compile(project, entries);
    for (const row of checked) console.log('Selected ' + row.role + ' ' + row.choice);
    if (!save) return console.log('Preview only. Add --save to store these roles.');
    if (saved && !replace) throw new Error('Already configured. Use --save --replace to replace all saved roles.');
    const data = JSON.stringify({ version: 1, entries: checked }) + '\n';
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (fs.lstatSync(path.dirname(file)).isSymbolicLink()) throw new Error('Agent directory must not be a link.');
    const dest = replace ? file + '.' + randomUUID() : file;
    fs.writeFileSync(dest, data, { mode: 0o600, flag: 'wx' });
    if (replace) fs.renameSync(dest, file);
    console.log('Saved roles in ' + trace.termSafe(file));
  }
  console.log('Commit board files before starting workers. Run npx briefboard serve --agents in a trusted project.');
  console.log('Only dispatch when ready to send work to a provider. Charges may apply.');
}
