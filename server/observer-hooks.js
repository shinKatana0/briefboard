'use strict';

// Explicit command only. Neither registration nor normal board requests call this module.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');

const locations = {
  codex: ['.codex', 'hooks.json'],
  claude: ['.claude', 'settings.json'],
  kimi: ['.kimi-code', 'config.toml'],
};
const usage = 'briefboard insights hooks status|install|remove codex|claude|kimi [--replace-legacy]';
const limit = 64 * 1024;
const windows = process.platform === 'win32';
const lifecycles = ['SessionStart', 'SessionEnd'];
const portable = 'Use a persistent npm installation outside the npx cache and development worktrees.';
const unsafe = 'Check the standard configuration file for links, unsupported settings or concurrent changes.';
const manual = 'An existing BriefBoard observer differs. Review the hook settings before changing them.';
const migration = 'Old Codex hooks found. Check the original entries, then use hooks install codex --replace-legacy.';
const nodeLocation = 'Windows Codex hooks need the default Node.js installation and an installation path without spaces.';
const problems = new Set([portable, unsafe, manual, migration, nodeLocation]);
function check(ok, message = unsafe) {
  if (!ok) throw new Error(message);
}

function handlers(tool, installation) {
  const script = path.join(installation, 'bin', 'briefboard-init.mjs');
  const node = process.execPath;
  if (tool === 'claude') {
    check(!/[\p{Cc}{}$]/u.test(script + node), portable);
    // Exec form bypasses the configured shell, including Git Bash on Windows.
    return { type: 'command', command: node, args: [script, 'insights', 'claude-hook'], timeout: 3 };
  }
  for (const arg of [node, script]) {
    check(/^[\p{L}\p{N}\p{M} ._:/\\()-]+$/u.test(arg), portable);
  }
  if (tool === 'codex' && windows) {
    // Both cmd and PowerShell can invoke the shipped shim as one plain token.
    const shim = path.join(installation, 'bin', 'insights-codex-hook.cmd');
    check(!/[\s()]/.test(shim) && node.toLowerCase() === 'c:\\program files\\nodejs\\node.exe', nodeLocation);
    return { type: 'command', command: shim, commandWindows: shim, timeout: 3 };
  }
  const command = '"' + node + '" "' + script + '" insights ' + tool + '-hook';
  return { type: 'command', command, timeout: 3 };
}

function legacy(group, event) {
  if (!windows || !lifecycles.includes(event)) return false;
  const entry = group?.hooks?.[0];
  return typeof entry?.commandWindows === 'string' &&
    /^[a-z]:\\[^"&|<>\r\n]+\\bin\\insights-codex-hook\.cmd$/i.test(entry.commandWindows) &&
    same(group, { matcher: event === 'SessionStart' ? 'startup' : 'other',
      hooks: [{ type: 'command', command: '/opt/briefboard/bin/briefboard insights codex-hook',
        commandWindows: entry.commandWindows, timeout: 3 }] });
}

// Locate object members and array entries in the validated JSON. Keep unrelated
// values verbatim, including numeric settings beyond JavaScript's safe precision.
function jsonTree(text) {
  JSON.parse(text);
  const lex = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
  function token() { return lex.exec(text)[0]; }
  function parse(depth) {
    check(depth < 100);
    const first = token();
    const result = { start: lex.lastIndex - first.length };
    if (first === '{' || first === '[') {
      const object = first === '{';
      result.items = object ? Object.create(null) : [];
      const next = lex.lastIndex;
      if (token() !== (object ? '}' : ']')) {
        lex.lastIndex = next;
        do {
          if (object) {
            const key = JSON.parse(token());
            check(!Object.hasOwn(result.items, key));
            token();
            result.items[key] = parse(depth + 1);
          } else result.items.push(parse(depth + 1));
        } while (token() === ',');
      }
    }
    result.end = lex.lastIndex;
    return result;
  }
  return parse(0);
}

function jsonHooks(text, tool, action, handler, replace) {
  const original = text;
  if (!text) text = '{}';
  const root = jsonTree(text);
  const table = root.items?.hooks;
  check(root.items && !Array.isArray(root.items) && (!table || table.items && !Array.isArray(table.items)));
  const desired = tool === 'codex' ? [...lifecycles, 'PostModelRequest'] : lifecycles;
  const insert = {};
  const edits = [];
  let found = 0;
  let previous = false;
  for (const event of desired) {
    const group = { hooks: [handler] };
    if (tool === 'codex' && event !== 'PostModelRequest') {
      group.matcher = event === 'SessionStart' ? 'startup|resume|clear|fork' : 'other';
    }
    const list = table?.items[event];
    check(!list || Array.isArray(list.items));
    const keep = [];
    let matches = 0;
    for (const item of list?.items || []) {
      const raw = text.slice(item.start, item.end);
      const entry = JSON.parse(raw);
      if (same(entry, group)) { matches++; continue; }
      if (tool === 'codex' && legacy(entry, event)) {
        previous = true;
        if (replace) continue;
        if (action !== 'status') throw new Error(migration);
      } else if (JSON.stringify(entry).includes('insights-codex-hook.cmd') ||
          JSON.stringify(entry).includes('briefboard-init.mjs') ||
          JSON.stringify(entry).includes('briefboard insights codex-hook')) {
        throw new Error(manual);
      }
      keep.push(raw);
    }
    if (matches === 1) found++;
    if (action === 'status') continue;
    if (action === 'install') {
      if (matches === 1 && list.items.length === keep.length + 1) continue;
      keep.push(JSON.stringify(group));
    } else if (!matches) continue;
    if (list) edits.push([list.start, list.end, '[' + keep.join(',') + ']']);
    else insert[event] = [group];
  }
  if (Object.keys(insert).length) {
    const target = table || root;
    const prefix = Object.keys(target.items).length ? ',' : '';
    edits.push([target.end - 1, target.end - 1,
      prefix + JSON.stringify(table ? insert : { hooks: insert }).slice(1, -1)]);
  }
  const state = previous ? 'legacy' : found === desired.length ? 'configured' : found ? 'partial' : 'missing';
  for (const [start, end, value] of edits.sort((a, b) => b[0] - a[0])) {
    text = text.slice(0, start) + value + text.slice(end);
  }
  return { text: edits.length ? text : original, state };
}

function kimiHooks(text, action, handler) {
  // Avoid guessing the boundaries of multiline strings or inline hook arrays.
  check(!/"""|'''|^\s*(?:hooks|"hooks"|'hooks')\s*[.=]/m.test(text));
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const begin = '# BriefBoard observer begin';
  const end = '# BriefBoard observer end';
  const block = [begin, ...lifecycles.flatMap(event => [
    '[[hooks]]', 'event = "' + event + '"', 'command = ' + JSON.stringify(handler.command), 'timeout = 3',
  ]), end, ''].join(eol);
  const first = text.indexOf(begin);
  const present = first !== -1;
  if (present) {
    check((!first || text[first - 1] === '\n') && text.startsWith(block, first), manual);
  }
  if (present) {
    // Additional fields at the end of our last table could move to a
    // different owner on removal. Refuse rather than reinterpret them.
    const next = text.slice(first + block.length).split(/\r?\n/).map(x => x.trim())
      .find(line => line && !line.startsWith('#'));
    check(!next || next.startsWith('['), manual);
  }
  // The separating newline belongs to us even if the original file already
  // ended with one. Restore files without a final newline byte for byte.
  const trim = present && text.length === first + block.length ? eol.length : 0;
  const remainder = present ? text.slice(0, Math.max(0, first - trim)) + text.slice(first + block.length) : text;
  check(!remainder.includes(begin) && !remainder.includes(end) && !remainder.includes('insights kimi-hook'), manual);
  if (action === 'install' && !present) text += (text ? eol : '') + block;
  if (action === 'remove') text = remainder;
  return { text, state: present ? 'configured' : 'missing' };
}

function inspect(file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    check(stat.isFile() && stat.nlink === 1 && stat.size <= limit && fs.realpathSync(file) === file);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const current = fs.fstatSync(fd);
      check(current.isFile() && current.nlink === 1 && current.ino === stat.ino && current.dev === stat.dev);
      const buffer = Buffer.alloc(limit + 1);
      const size = fs.readSync(fd, buffer);
      check(size === stat.size && size < buffer.length);
      const content = buffer.toString('utf8', 0, size);
      check(Buffer.from(content).equals(buffer.subarray(0, size)) && !content.includes('\0'));
      return { content, ino: current.ino, dev: current.dev, mode: current.mode };
    } finally { fs.closeSync(fd); }
  } catch { throw new Error(unsafe); }
}

function update(file, previous, content) {
  check(Buffer.byteLength(content) <= limit);
  const draft = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(draft, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    check(same(previous, inspect(file)));
    if (previous) fs.renameSync(draft, file);
    else fs.linkSync(draft, file);
  } finally { fs.rmSync(draft, { force: true }); }
}

function configure(home, installation, tool, action, replace = false) {
  check(path.isAbsolute(home) && !/^[/\\]{2}/.test(home) && fs.realpathSync(home) === home);
  if (action === 'install') {
    check(path.basename(installation) === 'briefboard' &&
      path.basename(path.dirname(installation)) === 'node_modules' &&
      !installation.split(path.sep).some(name => /^(_npx|worktrees)$/i.test(name)), portable);
    for (const leaf of ['briefboard-init.mjs', ...(windows && tool === 'codex' ? ['insights-codex-hook.cmd'] : [])]) {
      const script = path.join(installation, 'bin', leaf);
      check(fs.realpathSync(script) === script && fs.statSync(script).isFile(), portable);
    }
  }
  const handler = handlers(tool, installation);
  const file = path.join(home, ...locations[tool]);
  const dir = path.dirname(file);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    if (action !== 'install') return { tool, state: 'missing', changed: false };
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  check(fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir);
  const lock = file + '.briefboard-lock';
  const handle = action === 'status' ? null : fs.openSync(lock, 'wx', 0o600);
  try {
    const previous = inspect(file);
    const content = previous?.content ?? '';
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
    const raw = content.slice(bom.length);
    check(!previous || tool === 'kimi' || raw.length);
    const edit = (value, operation) => tool === 'kimi' ? kimiHooks(value, operation, handler) :
      jsonHooks(value, tool, operation, handler, replace);
    const result = edit(raw, action);
    const changed = result.text !== raw;
    const state = changed ? edit(result.text, 'status').state : result.state;
    if (changed) {
      check(state === (action === 'install' ? 'configured' : 'missing'));
      update(file, previous, bom + result.text);
    }
    return { tool, state, changed };
  } finally {
    if (handle !== null) {
      fs.closeSync(handle);
      fs.unlinkSync(lock);
    }
  }
}

function hooksCommand(args) {
  const [action, tool, flag] = args;
  if (!['install', 'status', 'remove'].includes(action) || !Object.hasOwn(locations, tool) ||
      !(args.length === 2 || args.length === 3 && tool === 'codex' && action === 'install' && flag === '--replace-legacy')) {
    throw new Error(usage);
  }
  try {
    const result = configure(os.homedir(), path.resolve(__dirname, '..'), tool, action, Boolean(flag));
    console.log(JSON.stringify({ ...result, permission: 'separate project consent', delivery: 'unverified' }, null, 2));
  } catch (error) {
    throw new Error(problems.has(error.message) ? error.message : unsafe);
  }
}

module.exports = { hooksCommand, configure };
