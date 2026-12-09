import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  evaluateHealthResponse,
  loadConfig,
  rewriteServiceConfig,
  runCli,
} from '../bin/release-local.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_PATH = join(REPO_ROOT, 'bin/release-local.mjs');

function execFileAsync(file, args, options = {}) {
  return new Promise((resolveExec, rejectExec) => {
    execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        rejectExec(error);
        return;
      }
      resolveExec({ stdout, stderr });
    });
  });
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Release Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.local',
      GIT_COMMITTER_NAME: 'Release Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.local',
    },
  }).trim();
}

function createSyntheticRepo(baseDir) {
  const repoDir = join(baseDir, 'repo');
  mkdirSync(join(repoDir, 'server'), { recursive: true });
  mkdirSync(join(repoDir, 'node_modules/sample-pkg'), { recursive: true });
  writeFileSync(join(repoDir, 'node_modules/sample-pkg/index.js'), 'export const ok = true;\n');

  git(repoDir, ['init', '-b', 'main']);

  writeFileSync(
    join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: 'synthetic-pocket',
        version: '0.0.1',
        type: 'module',
        scripts: {
          build: 'node build.mjs',
          'privacy:check': 'node privacy-check.mjs',
        },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(repoDir, 'build.mjs'),
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const tag = readFileSync('version.txt', 'utf8').trim();
mkdirSync('dist', { recursive: true });
writeFileSync('dist/pocket-version.json', JSON.stringify({ id: 'build-' + tag, assets: ['/assets/app.js'] }) + '\\n');
`,
  );
  writeFileSync(
    join(repoDir, 'privacy-check.mjs'),
    `console.log(JSON.stringify({ ok: true }));\n`,
  );
  writeFileSync(join(repoDir, 'server/index.mjs'), `export const version = 'v1';\n`);
  writeFileSync(join(repoDir, 'version.txt'), 'v1\n');
  writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\ndist/\n');

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'Initial synthetic release v1']);
  const commitV1 = git(repoDir, ['rev-parse', 'HEAD']);

  writeFileSync(join(repoDir, 'server/index.mjs'), `export const version = 'v2';\n`);
  writeFileSync(join(repoDir, 'version.txt'), 'v2\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'Synthetic release v2']);
  const commitV2 = git(repoDir, ['rev-parse', 'HEAD']);

  return { repoDir, commitV1, commitV2 };
}

function createSqliteFixture(dataDir, markerValue) {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'navigator.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE threads (id INTEGER PRIMARY KEY, label TEXT NOT NULL);');
    const insert = db.prepare('INSERT INTO threads (id, label) VALUES (?, ?)');
    insert.run(1, markerValue);
  } finally {
    db.close();
  }
  return dbPath;
}

function createRestartHelper(baseDir) {
  const helperPath = join(baseDir, 'restart-helper.mjs');
  const logPath = join(baseDir, 'restart-log.jsonl');
  const statePath = join(baseDir, 'service-state.json');

  writeFileSync(
    helperPath,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const values = {};
for (let i = 0; i < args.length; i += 2) {
  values[args[i].replace(/^--/, '')] = args[i + 1];
}
const descriptor = JSON.parse(readFileSync(values.config, 'utf8'));
appendFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({
    serviceId: values.service,
    serviceName: values.name,
    releaseArg: values.release,
    configPath: values.config,
    workingDirectory: descriptor.working_directory,
    command: descriptor.command,
  }) + '\\n',
);
const state = existsSync(${JSON.stringify(statePath)})
  ? JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'))
  : {};
if (state.failRestartOnRelease && descriptor.working_directory.endsWith(state.failRestartOnRelease)) {
  console.error('Simulated restart failure for ' + values.service);
  process.exit(1);
}
state.activeByService = state.activeByService || {};
state.activeByService[values.service] = descriptor.working_directory;
writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(state, null, 2) + '\\n');
console.log('restarted ' + values.service);
`,
  );

  return { helperPath, logPath, statePath };
}

async function startMockHealthServer(handler) {
  const server = http.createServer((req, res) => {
    const response = handler(req);
    const status = response.status ?? 200;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response.body));
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  return {
    port: address.port,
    close: () => new Promise(resolveClose => server.close(resolveClose)),
  };
}

function readJsonLines(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

test('example config validates and helper functions handle rewrite and health rules', () => {
  const loaded = loadConfig(join(REPO_ROOT, 'config/local-release.example.json'));
  assert.equal(loaded.config.schemaVersion, 1);
  assert.equal(loaded.config.keepReleases, 6);
  assert.equal(loaded.config.services.length, 2);

  // Prefix rewrite
  const rawWithPrefix = JSON.stringify({
    working_directory: '/srv/releases/oldsha',
    command: ['node', '/srv/releases/oldsha/server/index.mjs', '--port', '4397'],
    env: { NODE_ENV: 'production' },
  });
  const rewrittenPrefix = rewriteServiceConfig(rawWithPrefix, '/srv/releases/newsha');
  assert.equal(rewrittenPrefix.previousReleaseDir, '/srv/releases/oldsha');
  assert.equal(rewrittenPrefix.updatedObject.working_directory, '/srv/releases/newsha');
  assert.deepEqual(rewrittenPrefix.updatedObject.command, [
    'node',
    '/srv/releases/newsha/server/index.mjs',
    '--port',
    '4397',
  ]);
  assert.deepEqual(rewrittenPrefix.updatedObject.env, { NODE_ENV: 'production' });

  // Fallback rewrite when command does not share working_directory prefix
  const rawFallback = JSON.stringify({
    working_directory: '/srv/other-dir',
    command: ['node', '/different/root/server/index.mjs'],
  });
  const rewrittenFallback = rewriteServiceConfig(rawFallback, '/srv/releases/newsha');
  assert.deepEqual(rewrittenFallback.updatedObject.command, [
    'node',
    '/srv/releases/newsha/server/index.mjs',
  ]);

  // Health evaluation rules (Codex may omit provider; Claude must match "claude")
  const codexSvc = { expectedMachineId: 'my-mac', expectedProvider: 'codex' };
  const claudeSvc = { expectedMachineId: 'my-mac', expectedProvider: 'claude' };

  assert.equal(evaluateHealthResponse(codexSvc, 200, { ok: true, machineId: 'my-mac' }).healthy, true);
  assert.equal(
    evaluateHealthResponse(codexSvc, 200, { ok: true, machineId: 'my-mac', provider: 'codex' }).healthy,
    true,
  );
  assert.equal(
    evaluateHealthResponse(codexSvc, 200, { ok: true, machineId: 'my-mac', provider: 'claude' }).healthy,
    false,
  );
  assert.equal(evaluateHealthResponse(claudeSvc, 200, { ok: true, machineId: 'my-mac' }).healthy, false);
  assert.equal(
    evaluateHealthResponse(claudeSvc, 200, { ok: true, machineId: 'my-mac', provider: 'claude' }).healthy,
    true,
  );
  assert.equal(
    evaluateHealthResponse(claudeSvc, 200, { ok: true, machineId: 'wrong-mac', provider: 'claude' }).healthy,
    false,
  );
});

test('full deploy happy path across codex and claude services with SQLite backup, reuse, rollback, status, and CLI', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'pocket-release-happy-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const { repoDir, commitV1, commitV2 } = createSyntheticRepo(workDir);
  const { helperPath, logPath } = createRestartHelper(workDir);

  const codexServer = await startMockHealthServer(() => ({
    status: 200,
    // Codex omits provider field on /api/health
    body: { ok: true, app: 'codex-navigator', machineId: 'test-mac' },
  }));
  const claudeServer = await startMockHealthServer(() => ({
    status: 200,
    body: { ok: true, app: 'codex-navigator', machineId: 'test-mac', provider: 'claude' },
  }));
  t.after(async () => {
    await codexServer.close();
    await claudeServer.close();
  });

  const releasesDir = join(workDir, 'releases');
  const backupsDir = join(workDir, 'backups');
  const codexDataDir = join(workDir, 'data-codex');
  const claudeDataDir = join(workDir, 'data-claude');
  createSqliteFixture(codexDataDir, 'codex-thread-row');
  createSqliteFixture(claudeDataDir, 'claude-thread-row');

  const codexSvcConfigPath = join(workDir, 'service-codex.json');
  const claudeSvcConfigPath = join(workDir, 'service-claude.json');
  writeFileSync(
    codexSvcConfigPath,
    JSON.stringify(
      {
        working_directory: repoDir,
        command: [process.execPath, join(repoDir, 'server/index.mjs'), '--port', String(codexServer.port)],
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
  chmodSync(codexSvcConfigPath, 0o600);

  writeFileSync(
    claudeSvcConfigPath,
    JSON.stringify(
      {
        working_directory: repoDir,
        command: [process.execPath, join(repoDir, 'server/index.mjs'), '--port', String(claudeServer.port)],
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
  chmodSync(claudeSvcConfigPath, 0o600);

  const releaseConfigPath = join(workDir, 'release-config.json');
  writeFileSync(
    releaseConfigPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        releasesDir,
        backupsDir,
        keepReleases: 4,
        services: [
          {
            id: 'codex',
            name: 'pocket-codex',
            serviceConfigPath: codexSvcConfigPath,
            port: codexServer.port,
            healthTimeoutMs: 5000,
            dataDir: codexDataDir,
            expectedMachineId: 'test-mac',
            expectedProvider: 'codex',
            restartCommand: [
              process.execPath,
              helperPath,
              '--config',
              '{serviceConfigPath}',
              '--release',
              '{releaseDir}',
              '--service',
              '{serviceId}',
              '--name',
              '{serviceName}',
            ],
          },
          {
            id: 'claude',
            name: 'pocket-claude',
            serviceConfigPath: claudeSvcConfigPath,
            port: claudeServer.port,
            healthTimeoutMs: 5000,
            dataDir: claudeDataDir,
            expectedMachineId: 'test-mac',
            expectedProvider: 'claude',
            restartCommand: [
              process.execPath,
              helperPath,
              '--config',
              '{serviceConfigPath}',
              '--release',
              '{releaseDir}',
              '--service',
              '{serviceId}',
              '--name',
              '{serviceName}',
            ],
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );

  // 1. Dry-run does not mutate anything
  const dryRunResult = await runCli([
    'deploy',
    '--config',
    releaseConfigPath,
    '--commit',
    commitV1,
    '--repo',
    repoDir,
    '--dry-run',
  ]);
  assert.equal(dryRunResult.ok, true);
  assert.equal(dryRunResult.dryRun, true);
  assert.equal(dryRunResult.commitSha, commitV1);
  assert.equal(dryRunResult.releaseExists, false);
  assert.equal(existsSync(join(releasesDir, commitV1)), false);
  assert.equal(readJsonLines(logPath).length, 0);

  // 2. Real deploy of commitV1 with receipt
  const receiptV1Path = join(workDir, 'receipts/deploy-v1.json');
  const deployV1 = await runCli([
    'deploy',
    '--config',
    releaseConfigPath,
    '--commit',
    commitV1,
    '--repo',
    repoDir,
    '--receipt',
    receiptV1Path,
  ]);
  assert.equal(deployV1.ok, true);
  assert.equal(deployV1.commitSha, commitV1);
  assert.equal(deployV1.buildId, 'build-v1');
  assert.equal(deployV1.reusedRelease, false);
  assert.equal(deployV1.services.length, 2);

  // Verify immutable release dir and symlinked node_modules
  const releaseV1Dir = join(releasesDir, commitV1);
  assert.equal(existsSync(join(releaseV1Dir, 'server/index.mjs')), true);
  assert.equal(existsSync(join(releaseV1Dir, 'dist/pocket-version.json')), true);
  assert.equal(lstatSync(join(releaseV1Dir, 'node_modules')).isSymbolicLink(), true);

  // Verify SQLite backups exist, have mode 0600, pass quick_check, and contain original rows
  for (const svcResult of deployV1.services) {
    assert.equal(svcResult.ok, true);
    assert.equal(svcResult.status, 'deployed');
    assert.equal(svcResult.backup.skipped, false);
    assert.equal(svcResult.backup.quickCheck, 'ok');
    assert.equal(existsSync(svcResult.backup.backupPath), true);
    assert.equal(statSync(svcResult.backup.backupPath).mode & 0o777, 0o600);

    const db = new DatabaseSync(svcResult.backup.backupPath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT label FROM threads WHERE id = 1').all();
      assert.equal(rows[0].label, `${svcResult.id}-thread-row`);
    } finally {
      db.close();
    }
  }

  // Verify service descriptor files updated and kept 0600 mode
  const updatedCodex = JSON.parse(readFileSync(codexSvcConfigPath, 'utf8'));
  const updatedClaude = JSON.parse(readFileSync(claudeSvcConfigPath, 'utf8'));
  assert.equal(updatedCodex.working_directory, releaseV1Dir);
  assert.equal(updatedCodex.command[1], join(releaseV1Dir, 'server/index.mjs'));
  assert.equal(updatedClaude.working_directory, releaseV1Dir);
  assert.equal(updatedClaude.command[1], join(releaseV1Dir, 'server/index.mjs'));
  assert.equal(statSync(codexSvcConfigPath).mode & 0o777, 0o600);
  assert.equal(statSync(claudeSvcConfigPath).mode & 0o777, 0o600);

  // Verify restart helper calls
  const restartLogAfterV1 = readJsonLines(logPath);
  assert.equal(restartLogAfterV1.length, 2);
  assert.equal(restartLogAfterV1[0].serviceId, 'codex');
  assert.equal(restartLogAfterV1[0].workingDirectory, releaseV1Dir);
  assert.equal(restartLogAfterV1[1].serviceId, 'claude');
  assert.equal(restartLogAfterV1[1].workingDirectory, releaseV1Dir);

  // Verify receipt file written
  assert.equal(existsSync(receiptV1Path), true);
  assert.equal(statSync(receiptV1Path).mode & 0o777, 0o600);
  const receiptData = JSON.parse(readFileSync(receiptV1Path, 'utf8'));
  assert.equal(receiptData.commitSha, commitV1);
  assert.equal(receiptData.ok, true);

  // 3. Deploy commitV2 using --reuse-dist
  const prebuiltDist = join(workDir, 'prebuilt-dist');
  mkdirSync(prebuiltDist, { recursive: true });
  writeFileSync(
    join(prebuiltDist, 'pocket-version.json'),
    JSON.stringify({ id: 'reused-build-v2', assets: ['/assets/reused.js'] }) + '\n',
  );
  const deployV2 = await runCli([
    'deploy',
    '--config',
    releaseConfigPath,
    '--commit',
    commitV2,
    '--repo',
    repoDir,
    '--reuse-dist',
    prebuiltDist,
  ]);
  assert.equal(deployV2.ok, true);
  assert.equal(deployV2.commitSha, commitV2);
  assert.equal(deployV2.buildId, 'reused-build-v2');
  assert.equal(deployV2.distReused, true);

  // 4. Status command via actual subprocess reports live health & release SHAs
  const { stdout: statusStdout } = await execFileAsync(process.execPath, [
    CLI_PATH,
    'status',
    '--config',
    releaseConfigPath,
  ]);
  const statusJson = JSON.parse(statusStdout);
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.command, 'status');
  assert.equal(statusJson.releases.length, 2);
  assert.equal(statusJson.services.length, 2);
  for (const svc of statusJson.services) {
    assert.equal(svc.currentCommit, commitV2);
    assert.equal(svc.buildId, 'reused-build-v2');
    assert.equal(svc.health.healthy, true);
  }

  // 5. Rollback command switches both services back to commitV1 (and test short SHA prefix on single service)
  const rollbackReceiptPath = join(workDir, 'receipts/rollback-v1.json');
  const rollbackRes = await runCli([
    'rollback',
    '--config',
    releaseConfigPath,
    '--to',
    commitV1,
    '--receipt',
    rollbackReceiptPath,
  ]);
  assert.equal(rollbackRes.ok, true);
  assert.equal(rollbackRes.targetCommit, commitV1);
  assert.equal(rollbackRes.services.length, 2);
  assert.equal(JSON.parse(readFileSync(codexSvcConfigPath, 'utf8')).working_directory, releaseV1Dir);
  assert.equal(JSON.parse(readFileSync(claudeSvcConfigPath, 'utf8')).working_directory, releaseV1Dir);
  assert.equal(existsSync(rollbackReceiptPath), true);

  // Rollback single service by short SHA prefix back to commitV2
  const shortRollback = await runCli([
    'rollback',
    '--config',
    releaseConfigPath,
    '--to',
    commitV2.slice(0, 10),
    '--services',
    'claude',
  ]);
  assert.equal(shortRollback.ok, true);
  assert.equal(shortRollback.targetCommit, commitV2);
  assert.equal(JSON.parse(readFileSync(codexSvcConfigPath, 'utf8')).working_directory, releaseV1Dir);
  assert.equal(
    JSON.parse(readFileSync(claudeSvcConfigPath, 'utf8')).working_directory,
    join(releasesDir, commitV2),
  );
});

test('deploy automatically rolls back service config and restarts previous version on health mismatch or restart failure', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'pocket-release-rollback-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const { repoDir, commitV1, commitV2 } = createSyntheticRepo(workDir);
  const { helperPath, logPath, statePath } = createRestartHelper(workDir);
  const releasesDir = join(workDir, 'releases');

  // Dynamic mock server: returns wrong provider when active release is commitV2, valid provider on commitV1
  const claudeServer = await startMockHealthServer(() => {
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
    const activeDir = state.activeByService?.claude || '';
    if (activeDir.endsWith(commitV2)) {
      return {
        status: 200,
        body: { ok: true, app: 'codex-navigator', machineId: 'test-mac', provider: 'codex' },
      };
    }
    return {
      status: 200,
      body: { ok: true, app: 'codex-navigator', machineId: 'test-mac', provider: 'claude' },
    };
  });
  const secondServer = await startMockHealthServer(() => ({
    status: 200,
    body: { ok: true, app: 'codex-navigator', machineId: 'test-mac' },
  }));
  t.after(async () => {
    await claudeServer.close();
    await secondServer.close();
  });

  const claudeSvcPath = join(workDir, 'service-claude.json');
  const codexSvcPath = join(workDir, 'service-codex.json');

  // Seed initial config pointing to commitV1 release dir
  const initialV1Dir = join(releasesDir, commitV1);
  mkdirSync(join(initialV1Dir, 'server'), { recursive: true });
  mkdirSync(join(initialV1Dir, 'dist'), { recursive: true });
  writeFileSync(join(initialV1Dir, 'server/index.mjs'), 'export const v = 1;\n');
  writeFileSync(join(initialV1Dir, 'dist/pocket-version.json'), JSON.stringify({ id: 'build-v1', assets: [] }));

  const originalClaudeText =
    JSON.stringify(
      {
        working_directory: initialV1Dir,
        command: [process.execPath, join(initialV1Dir, 'server/index.mjs')],
        custom_preserved_note: 'keep-exact-bytes',
      },
      null,
      2,
    ) + '\n';
  writeFileSync(claudeSvcPath, originalClaudeText, { mode: 0o600 });

  const originalCodexText =
    JSON.stringify(
      {
        working_directory: initialV1Dir,
        command: [process.execPath, join(initialV1Dir, 'server/index.mjs')],
      },
      null,
      2,
    ) + '\n';
  writeFileSync(codexSvcPath, originalCodexText, { mode: 0o600 });

  const releaseConfigPath = join(workDir, 'release-config.json');
  writeFileSync(
    releaseConfigPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        releasesDir,
        services: [
          {
            id: 'claude',
            name: 'pocket-claude',
            serviceConfigPath: claudeSvcPath,
            port: claudeServer.port,
            healthTimeoutMs: 400,
            expectedMachineId: 'test-mac',
            expectedProvider: 'claude',
            restartCommand: [
              process.execPath,
              helperPath,
              '--config',
              '{serviceConfigPath}',
              '--release',
              '{releaseDir}',
              '--service',
              '{serviceId}',
            ],
          },
          {
            id: 'codex',
            name: 'pocket-codex',
            serviceConfigPath: codexSvcPath,
            port: secondServer.port,
            healthTimeoutMs: 400,
            expectedMachineId: 'test-mac',
            expectedProvider: 'codex',
            restartCommand: [
              process.execPath,
              helperPath,
              '--config',
              '{serviceConfigPath}',
              '--release',
              '{releaseDir}',
              '--service',
              '{serviceId}',
            ],
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );

  // Case A: Health verification failure (provider mismatch) triggers automatic rollback
  const failureReceiptPath = join(workDir, 'receipts/failed-health.json');
  const healthFailRes = await runCli([
    'deploy',
    '--config',
    releaseConfigPath,
    '--commit',
    commitV2,
    '--repo',
    repoDir,
    '--receipt',
    failureReceiptPath,
  ]);
  assert.equal(healthFailRes.ok, false);
  assert.equal(healthFailRes.failedServiceId, 'claude');
  assert.equal(healthFailRes.services[0].status, 'rolled_back');
  assert.equal(healthFailRes.services[0].rollback.configRestored, true);
  assert.equal(healthFailRes.services[0].rollback.restartOk, true);
  assert.equal(healthFailRes.services[0].rollback.ok, true);
  assert.equal(healthFailRes.services[1].status, 'skipped');

  // Original JSON bytes restored verbatim, and second service never touched
  assert.equal(readFileSync(claudeSvcPath, 'utf8'), originalClaudeText);
  assert.equal(readFileSync(codexSvcPath, 'utf8'), originalCodexText);

  const callsA = readJsonLines(logPath);
  assert.equal(callsA.length, 2);
  assert.equal(callsA[0].workingDirectory, join(releasesDir, commitV2));
  assert.equal(callsA[1].workingDirectory, initialV1Dir);
  assert.equal(existsSync(failureReceiptPath), true);

  // Case B: Restart command non-zero exit triggers automatic rollback
  writeFileSync(
    statePath,
    JSON.stringify({ failRestartOnRelease: commitV2, activeByService: { claude: initialV1Dir } }),
  );
  const restartFailRes = await runCli([
    'deploy',
    '--config',
    releaseConfigPath,
    '--commit',
    commitV2,
    '--repo',
    repoDir,
    '--services',
    'claude',
  ]);
  assert.equal(restartFailRes.ok, false);
  assert.equal(restartFailRes.services[0].status, 'rolled_back');
  assert.equal(restartFailRes.services[0].rollback.configRestored, true);
  assert.equal(restartFailRes.services[0].rollback.restartOk, true);
  assert.equal(restartFailRes.services[0].rollback.ok, true);
  assert.equal(readFileSync(claudeSvcPath, 'utf8'), originalClaudeText);
});

test('prune protects active service releases, newest keep releases, and --protect entries without following symlinks', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'pocket-release-prune-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const releasesDir = join(workDir, 'releases');
  mkdirSync(releasesDir, { recursive: true });

  const externalTargetDir = join(workDir, 'shared-node-modules');
  mkdirSync(externalTargetDir, { recursive: true });
  writeFileSync(join(externalTargetDir, 'keep-me.txt'), 'must survive prune\n');

  const shas = [
    '1111111111111111111111111111111111111111', // oldest, active by codex
    '2222222222222222222222222222222222222222', // 2nd oldest, --protect
    '3333333333333333333333333333333333333333', // 3rd oldest, stale candidate (with symlink)
    '4444444444444444444444444444444444444444', // 4th oldest, stale candidate
    '5555555555555555555555555555555555555555', // 2nd newest, kept by keep=2
    '6666666666666666666666666666666666666666', // newest, kept by keep=2
  ];

  const baseTimeSec = Math.floor(Date.now() / 1000) - 600;
  shas.forEach((sha, index) => {
    const dir = join(releasesDir, sha);
    mkdirSync(join(dir, 'server'), { recursive: true });
    writeFileSync(join(dir, 'server/index.mjs'), `export const idx = ${index};\n`);
    writeFileSync(join(dir, 'payload.txt'), 'x'.repeat(2048));
    if (index === 2) {
      symlinkSync(externalTargetDir, join(dir, 'node_modules'), 'dir');
    }
    const ts = baseTimeSec + index * 60;
    utimesSync(dir, ts, ts);
  });

  const svcConfigPath = join(workDir, 'service-codex.json');
  writeFileSync(
    svcConfigPath,
    JSON.stringify({
      working_directory: join(releasesDir, shas[0]),
      command: ['node', join(releasesDir, shas[0], 'server/index.mjs')],
    }) + '\n',
  );

  const releaseConfigPath = join(workDir, 'release-config.json');
  writeFileSync(
    releaseConfigPath,
    JSON.stringify({
      schemaVersion: 1,
      releasesDir,
      keepReleases: 2,
      services: [
        {
          id: 'codex',
          name: 'pocket-codex',
          serviceConfigPath: svcConfigPath,
          port: 4397,
          restartCommand: ['true'],
        },
      ],
    }),
  );

  // Dry run
  const dryPrune = await runCli([
    'prune',
    '--config',
    releaseConfigPath,
    '--keep',
    '2',
    '--protect',
    shas[1],
  ]);
  assert.equal(dryPrune.ok, true);
  assert.equal(dryPrune.applied, false);
  assert.deepEqual(
    dryPrune.kept.map(item => item.name).sort(),
    [shas[0], shas[1], shas[4], shas[5]].sort(),
  );
  assert.deepEqual(
    dryPrune.candidates.map(item => item.name).sort(),
    [shas[2], shas[3]].sort(),
  );
  assert.ok(dryPrune.reclaimedBytes >= 4096);
  // Nothing removed during dry run
  assert.equal(existsSync(join(releasesDir, shas[2])), true);
  assert.equal(existsSync(join(releasesDir, shas[3])), true);

  // Apply
  const applyPrune = await runCli([
    'prune',
    '--config',
    releaseConfigPath,
    '--keep',
    '2',
    '--protect',
    shas[1],
    '--apply',
  ]);
  assert.equal(applyPrune.ok, true);
  assert.equal(applyPrune.applied, true);
  assert.deepEqual(
    applyPrune.removed.map(item => item.name).sort(),
    [shas[2], shas[3]].sort(),
  );

  // Protected & active & newest dirs still exist
  assert.equal(existsSync(join(releasesDir, shas[0])), true);
  assert.equal(existsSync(join(releasesDir, shas[1])), true);
  assert.equal(existsSync(join(releasesDir, shas[4])), true);
  assert.equal(existsSync(join(releasesDir, shas[5])), true);

  // Stale dirs removed
  assert.equal(existsSync(join(releasesDir, shas[2])), false);
  assert.equal(existsSync(join(releasesDir, shas[3])), false);

  // Symlink target outside releasesDir remained untouched
  assert.equal(readFileSync(join(externalTargetDir, 'keep-me.txt'), 'utf8'), 'must survive prune\n');
});
