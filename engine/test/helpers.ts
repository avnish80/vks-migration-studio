import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { loadCore } from '../src/core.js';
import { openDatabase, migrate } from '../src/db/index.js';
import { JobRunner } from '../src/jobs.js';
import { collectHandler } from '../src/collect.js';
import { copyHandler } from '../src/copy.js';
import { groupFinalHandler } from '../src/groupCopies.js';
import { groupVeleroHandler } from '../src/groupVelero.js';
import { groupCutoverHandler } from '../src/groupCutover.js';
import { groupRehearsalHandler } from '../src/rehearsal.js';
import { pilotHandler } from '../src/pilot.js';

export const TOKEN = 't'.repeat(43);
export const auth = { authorization: `Bearer ${TOKEN}`, host: '127.0.0.1:8080' };

export async function makeApp(options: { uiDir?: string; allowedHosts?: string } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
  const config = { ...loadConfig({ ...process.env, STUDIO_TOKEN: undefined, STUDIO_DATA_DIR: dataDir, STUDIO_ALLOWED_HOSTS: options.allowedHosts }), uiDir: options.uiDir ?? path.join(dataDir, 'no-ui') };
  const db = openDatabase(':memory:');
  await migrate(db);
  const core = loadCore(config.coreDir);
  const jobs = new JobRunner(db, { collect: collectHandler(db, core, config), pilot: pilotHandler(db, config, { cleanupPollMs: 10, cleanupWaitMs: 400 }) }, 60_000);
  const copyJobs = new JobRunner(db, { copy: copyHandler(db, config), 'group-velero': groupVeleroHandler(db, core, config) }, 60_000, 2);
  const groupJobs = new JobRunner(db, { 'group-final': groupFinalHandler(db, core, config, () => copyJobs), 'group-cutover': groupCutoverHandler(db, core, config), 'group-rehearsal': groupRehearsalHandler(db, config, { readySeconds: 5 }) }, 60_000, 2);
  const app = await buildApp({ config, db, core, token: TOKEN, jobs, copyJobs, groupJobs });
  return { app, db, dataDir, jobs, copyJobs, groupJobs, config, core };
}
