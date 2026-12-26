import path from 'node:path';
import { loadConfig } from './config.js';
import { openDatabase, migrate } from './db/index.js';
import { loadCore } from './core.js';
import { loadOrCreateToken } from './token.js';
import { buildApp } from './app.js';
import { VERSION } from './version.js';
import { JobRunner } from './jobs.js';
import { collectHandler } from './collect.js';
import { pilotHandler, recoverRuns } from './pilot.js';
import { copyHandler, recoverCopies } from './copy.js';
import { groupFinalHandler, recoverGroupActions } from './groupCopies.js';
import { groupVeleroHandler } from './groupVelero.js';
import { groupCutoverHandler } from './groupCutover.js';
import { groupRehearsalHandler } from './rehearsal.js';
import { startSyncLoop } from './sync.js';

async function main(): Promise<void> {
  // Everything the engine writes (database, token) is private to its user.
  process.umask(0o077);
  const config = loadConfig();
  const db = openDatabase(path.join(config.dataDir, 'studio.db'));
  const applied = await migrate(db);
  const core = loadCore(config.coreDir);
  const { token, created } = loadOrCreateToken(config.dataDir, config.token);
  const jobs = new JobRunner(db, { collect: collectHandler(db, core, config), pilot: pilotHandler(db, config) });
  const copyJobs = new JobRunner(db, { copy: copyHandler(db, config), 'group-velero': groupVeleroHandler(db, core, config) }, 500, config.copyParallel);
  const groupJobs = new JobRunner(db, { 'group-final': groupFinalHandler(db, core, config, () => copyJobs), 'group-cutover': groupCutoverHandler(db, core, config), 'group-rehearsal': groupRehearsalHandler(db, config) }, 500, 4);
  await recoverGroupActions(db);
  const interrupted = await recoverCopies(db, config);
  if (interrupted) process.stdout.write(`${interrupted} volume copy(ies) were interrupted by a restart and are marked failed.\n`);
  const recovered = await recoverRuns(db, config);
  if (recovered) process.stdout.write(`${recovered} pilot run(s) were interrupted by a restart and now need an inspection.\n`);
  const app = await buildApp({ config, db, core, token, jobs, copyJobs, groupJobs, logger: true });
  await app.listen({ host: config.host, port: config.port });
  jobs.start();
  copyJobs.start();
  groupJobs.start();
  const stopSync = startSyncLoop(db, config, copyJobs);
  const shown = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const base = config.publicUrl ?? `http://${shown}:${config.port}`;
  process.stdout.write(`\nVKS Migration Studio ${VERSION}\n` +
    (applied.length ? `Database migrations applied: ${applied.join(', ')}\n` : '') +
    (created ? `\nOpen this link to sign in (shown once; the token is stored in ${path.join(config.dataDir, 'token')}):\n  ${base}/?token=${token}\n\n`
             : config.token ? `\nOpen ${base}/ and sign in with the token set in STUDIO_TOKEN.\n\n`
             : `\nOpen ${base}/ and sign in with the token stored in ${path.join(config.dataDir, 'token')}.\n\n`));
  const stop = async () => { await stopSync(); await Promise.all([jobs.stop(), copyJobs.stop(), groupJobs.stop()]); await app.close(); await db.destroy(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(error => { process.stderr.write(`Failed to start: ${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); });
