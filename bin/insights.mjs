import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const USAGE = `briefboard insights <enroll|disable|status|consent|hooks|import|prune|retention|delete|alias|codex-hook|claude-hook|kimi-hook>
  consent [--project PATH] [--enable SOURCE | --disable SOURCE]
    Enable only the requested source for this project. Choices: managed, codex, claude, kimi.
    This does not install hooks. Use a stable CLI installation for observer setup.
  hooks status|install|remove codex|claude|kimi
    Manage standard per-user hooks separately from project consent. Installation requires a
    persistent npm package. Review changes in the agent and grant trust there if required.
    To replace the original Windows example use hooks install codex --replace-legacy.
  enroll [--project PATH]   Register a project for managed activity.
  disable [--project PATH]  Stop all sources at this location, keeping history.
  retention --days N        Keep 1 to 3650 days across projects. Run prune separately.
  delete --confirm PROJECT_ID [--project PATH]
    Disable all locations sharing the ID first. This permanently deletes their analytics.`;
const OPTIONS = {
  enroll: ['--project', '--project-id'],
  disable: ['--project'],
  status: ['--project'],
  consent: ['--project', '--enable', '--disable'],
  retention: ['--days'],
  delete: ['--project', '--confirm'],
  import: ['--project', '--utc-offset', '--apply'],
  prune: [],
  alias: ['--name'],
  'codex-hook': ['--alias'],
  'claude-hook': ['--alias'],
  'kimi-hook': ['--alias'],
};

function parseInsightsArgs([command, ...args]) {
  if (!Object.hasOwn(OPTIONS, command)) throw new Error(USAGE);
  const options = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!OPTIONS[command].includes(flag) || options.has(flag)) throw new Error(USAGE);
    if (flag === '--apply') {
      options.set(flag, true);
    } else {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(USAGE);
      options.set(flag, value);
    }
  }
  return { command, options };
}

export async function insightsCommand(args) {
  if (args[0] === '--help') return console.log(USAGE);
  if (args[0] === 'hooks') return require('../server/observer-hooks').hooksCommand(args.slice(1));
  const { command, options } = parseInsightsArgs(args);
  const { consentStatus, consentView, setSource } = require('../server/insights-consent');
  const {
    enrollInsights, disableInsights, getEnrollment, listInsightsProjects, readInsights, pruneInsights, bindInsightsAlias,
  } = require('../server/insights');
  const { briefboardHome } = require('../server/trace');
  const home = briefboardHome();
  const project = path.resolve(options.get('--project') || process.cwd());
  let result;

  switch (command) {
    case 'consent': {
      if (options.has('--enable') && options.has('--disable')) throw new Error(USAGE);
      const source = options.get('--enable') ?? options.get('--disable');
      result = source ? await setSource(project, source, options.has('--enable'), { home }) :
        await consentView(project, { home });
      break;
    }
    case 'retention': {
      const days = options.get('--days');
      if (!/^\d{1,4}$/.test(days)) throw new Error(USAGE);
      result = await require('../server/insights').setRetention(Number(days), { home });
      break;
    }
    case 'delete':
      result = await require('../server/insights').deleteInsights(project, options.get('--confirm'), { home });
      break;
    case 'enroll':
      result = await enrollInsights(project, { home, projectId: options.get('--project-id') });
      break;
    case 'disable':
      result = await disableInsights(project, { home });
      result = { disabled: Boolean(result) };
      break;
    case 'status': {
      const projectEnrollment = await getEnrollment(project, { home });
      const [{ health }, projects] = await Promise.all([
        readInsights({ home, limit: 5000 }), listInsightsProjects({ home }),
      ]);
      const sources = await consentStatus(project, { home });
      result = { projectEnrollment, projects, sources, health, localDirectory: path.join(home, 'insights-v1') };
      break;
    }
    case 'import': {
      const { importInsightsHistory } = require('../server/insights-history');
      result = await importInsightsHistory(project, {
        home, dryRun: !options.has('--apply'), utcOffset: options.get('--utc-offset'),
      });
      break;
    }
    case 'prune':
      result = await pruneInsights({ home });
      break;
    case 'alias':
      result = await bindInsightsAlias(project, options.get('--name'), { home });
      break;
    case 'claude-hook':
    case 'kimi-hook':
    case 'codex-hook': {
      const { observeCodexHook, observeClaudeHook, observeKimiHook } = require('../server/insights-observer');
      const observe = { 'codex-hook': observeCodexHook, 'claude-hook': observeClaudeHook, 'kimi-hook': observeKimiHook }[command];
      await observe(project, { home, alias: options.get('--alias'), input: process.stdin });
      return;
    }
  }

  console.log(JSON.stringify(result, null, 2));
  if (result?.ingestion?.dropped) process.exitCode = 2;
}
