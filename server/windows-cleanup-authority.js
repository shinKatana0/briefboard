'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SYSTEM = 'C:\\Windows';
const SHELL = path.win32.join(SYSTEM, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
function Refuse($reason, $scope) {
  [Console]::Out.WriteLine("REFUSE $reason $scope")
  exit 1
}
$raw = [Console]::In.ReadToEnd()
if ($raw.Length -gt 16000) { Refuse 'input-bound' 'request' }
$names = @(ConvertFrom-Json -InputObject $raw)
if ($names.Count -lt 1 -or $names.Count -gt 16) { Refuse 'input-bound' 'request' }
$sidType = [System.Security.Principal.SecurityIdentifier]
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($me, 'S-1-5-18', 'S-1-5-32-544')
$creatorOwner = 'S-1-3-0'
$driveLetter = [IO.Path]::GetPathRoot($names[0])
$drive = [IO.DriveInfo]::new($driveLetter)
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { Refuse 'fixed-ntfs-unverified' 'volume' }
$seen = @{}
foreach ($name in $names) {
  if ([IO.Path]::GetPathRoot($name) -ine $driveLetter) { Refuse 'different-volume' 'request' }
  $seen[$name] = $true
  $parent = [IO.Path]::GetDirectoryName($name)
  while ($parent -and -not $seen.ContainsKey($parent)) {
    $seen[$parent] = $false
    $parent = [IO.Path]::GetDirectoryName($parent)
  }
}
foreach ($entry in $seen.GetEnumerator()) {
  $name = $entry.Key
  $scope = if ($entry.Value) { 'target' } else { 'ancestor' }
  $attributes = [IO.File]::GetAttributes($name)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { Refuse 'reparse-point' $scope }
  if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
    $acl = [IO.Directory]::GetAccessControl($name)
  } else {
    $acl = [IO.File]::GetAccessControl($name)
  }
  if ($acl.GetOwner($sidType).Value -notin $trusted) { Refuse 'untrusted-owner' $scope }
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if (($descriptor.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent) -eq 0 -or
      $null -eq $descriptor.DiscretionaryAcl -or $descriptor.DiscretionaryAcl.Count -eq 0) {
    Refuse 'dacl-unverified' $scope
  }
  $mask = if ($entry.Value) { 0x500d0156 } else { 0x500d0150 }
  foreach ($rule in $descriptor.DiscretionaryAcl) {
    if ($rule -isnot [Security.AccessControl.CommonAce] -or $rule.IsCallback -or
        $rule.AceType -notin @('AccessAllowed', 'AccessDenied')) { Refuse 'unsupported-ace' $scope }
    if ($rule.AceType -eq 'AccessAllowed' -and
        $rule.SecurityIdentifier.Value -notin ($trusted + $creatorOwner) -and
        ([long]$rule.AccessMask -band $mask)) { Refuse 'unauthorized-write-ace' $scope }
  }
}
[Console]::Out.WriteLine('OK')
`;
const COMMAND = Buffer.from(SCRIPT, 'utf16le').toString('base64');
const DEADLINE_MS = 2500;

async function inspectWindowsCleanupAuthority(names) {
  if (process.platform !== 'win32' || !Array.isArray(names) || !names.length || names.length > 16 ||
      names.some(name => typeof name !== 'string' || name.length > 1000 || !/^[a-z]:\\[^\\]/i.test(name) ||
        path.win32.normalize(name) !== name)) return { ok: false, reason: 'unadmitted-request' };
  const input = JSON.stringify(names);
  if (Buffer.byteLength(input, 'utf8') > 16000) return { ok: false, reason: 'input-bound' };
  try {
    const { SystemRoot } = process.env;
    if ((SystemRoot || '').toLowerCase() !== SYSTEM.toLowerCase() ||
        (await fs.realpath(SYSTEM)).toLowerCase() !== SYSTEM.toLowerCase() ||
        (await fs.realpath(SHELL)).toLowerCase() !== SHELL.toLowerCase() ||
        !(await fs.lstat(SHELL)).isFile()) return { ok: false, reason: 'system-executable-unverified' };
  } catch {
    return { ok: false, reason: 'system-executable-unverified' };
  }
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(SHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', COMMAND], {
        cwd: SYSTEM, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: SYSTEM, WINDIR: SYSTEM, PSModulePath: path.win32.join(path.win32.dirname(SHELL), 'Modules') },
      });
    } catch {
      resolve({ ok: false, reason: 'helper-unavailable' });
      return;
    }
    let output = '';
    let refused = false;
    const timer = setTimeout(() => {
      refused = true;
      child.kill();
      resolve({ ok: false, reason: 'helper-timeout' });
    }, DEADLINE_MS);
    child.stdout.on('data', chunk => {
      if (refused) return;
      if (output.length + chunk.length > 128) {
        refused = true;
        child.kill();
      } else output += chunk;
    });
    child.stdin.on('error', () => { refused = true; });
    child.on('error', () => { refused = true; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = output.trim();
      if (!refused && !signal && code === 0 && line === 'OK') resolve({ ok: true });
      else {
        const detail = !refused && !signal && code === 1 && /^REFUSE ([a-z-]+) ([a-z]+)$/.exec(line);
        resolve({ ok: false, reason: detail ? detail[1] : 'metadata-unavailable', scope: detail?.[2] });
      }
    });
    child.stdin.end(input, 'utf8');
  });
}

async function windowsCleanupAuthority(names) {
  return (await inspectWindowsCleanupAuthority(names)).ok;
}

module.exports = { windowsCleanupAuthority, inspectWindowsCleanupAuthority };
