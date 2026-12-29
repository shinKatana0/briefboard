'use strict';

const assert = require('node:assert/strict');

// npm 11 returns one array element. npm 12 keys the report by package.
// Check the identity first so another workspace cannot satisfy either test.
module.exports = function packedFiles(stdout, pkg) {
  const parsed = JSON.parse(stdout);
  const array = Array.isArray(parsed);
  assert.deepStrictEqual(Object.keys(parsed), [array ? '0' : pkg.name]);
  const report = array ? parsed[0] : parsed[pkg.name];
  assert.strictEqual(report.name, pkg.name);
  assert.strictEqual(report.version, pkg.version);
  assert.ok(Array.isArray(report.files), 'npm pack --json must report the packed files');
  return report.files.map((file) => file.path);
};
