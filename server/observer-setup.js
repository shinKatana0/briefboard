'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Check only for the documented hook entries. Never resolve a command,
// execute it, or send file contents, paths or parse errors to the browser.
function observerSetup(home, platform = process.platform) {
  const file = path.join(home, '.codex', 'hooks.json');
  const limit = 64 * 1024;
  if (!path.isAbsolute(home) || /^[/\\]{2}/.test(home)) return 'unknown';
  try {
    if (fs.realpathSync(home) !== home) return 'unknown';
    for (const target of [path.dirname(file), file]) {
      const info = fs.lstatSync(target);
      if (info.isSymbolicLink() || fs.realpathSync(target) !== target) return 'unknown';
      if (target === file && (!info.isFile() || info.nlink !== 1 || info.size > limit)) return 'unknown';
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const buffer = Buffer.alloc(limit + 1);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit ||
          fs.readSync(fd, buffer) !== stat.size) return 'unknown';
      const hooks = JSON.parse(buffer.toString('utf8', 0, stat.size).replace(/^\uFEFF/, '')).hooks;
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return 'unknown';
      function present(event, matcher) {
        return (hooks[event] ?? []).some(group => (group?.matcher === matcher || matcher === 'startup' && group?.matcher === 'startup|resume|clear|fork') &&
          group.hooks.some(entry => {
            if (entry?.type !== 'command') return false;
            const cmd = platform === 'win32' ? entry.commandWindows : entry.command;
            return typeof cmd === 'string' && (platform === 'win32'
              ? /^[a-z]:\\[^"&|<>\r\n]*\\insights-codex-hook\.cmd$/i
              : /^(?:\/[^"';&|<>\r\n]*\/briefboard|"\/[\p{L}\p{N}\p{M} ._:/()-]+" "\/[\p{L}\p{N}\p{M} ._:/()-]+\/bin\/briefboard-init\.mjs") insights codex-hook$/u).test(cmd);
          }));
      }
      const start = present('SessionStart', 'startup');
      const end = present('SessionEnd', 'other');
      return start && end ? 'both' : start || end ? 'partial' : 'missing';
    } finally { fs.closeSync(fd); }
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'unknown';
  }
}

module.exports = { observerSetup };
