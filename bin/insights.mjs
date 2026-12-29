import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const USAGE = 'briefboard insights <enroll|disable|status|import|prune|alias|codex-hook>';
const OPTIONS = {
  enroll: ['--project', '--project-id'],
  disable: ['--project'],
  status: ['--project'],
  import: ['--project', '--utc-offset', '--apply'],
  prune: [],
  alias: ['--name'],
  'codex-hook': ['--alias'],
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
  const { command, options } = parseInsightsArgs(args);
  const {
    enrollInsights, disableInsights, getEnrollment, listInsightsProjects, readInsights, pruneInsights, bindInsightsAlias,
  } = require('../server/insights');
  const { briefboardHome } = require('../server/trace');
  const home = briefboardHome();
  const project = path.resolve(options.get('--project') || process.cwd());
  let result;

  switch (command) {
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
      result = { projectEnrollment, projects, health, localDirectory: path.join(home, 'insights-v1') };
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
    case 'codex-hook': {
      const { observeCodexHook } = require('../server/insights-observer');
      await observeCodexHook(project, { home, alias: options.get('--alias'), input: process.stdin });
      return;
    }
  }

  console.log(JSON.stringify(result, null, 2));
  if (result?.ingestion?.dropped) process.exitCode = 2;
}
