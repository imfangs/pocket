import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSshArgs,
  getStatus,
  normalizeDeployConfig,
  prepareRelease,
  publishRelease,
  readDeployConfig,
  renderHelperScript,
  rollbackRelease,
} from '../bin/deploy-relay.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEPLOY_CLI = fileURLToPath(new URL('../bin/deploy-relay.mjs', import.meta.url));
const EXAMPLE_CONFIG_PATH = fileURLToPath(new URL('../config/relay-deploy.example.json', import.meta.url));
const HEADERS_CONTENT = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
const EXPECTED_CSP = HEADERS_CONTENT.match(/Content-Security-Policy: (.+)/)[1];

function makeSyntheticDist(t, { idChar = 'a', assetTag = '11111111', title = 'Pocket Synthetic' } = {}) {
  const dist = mkdtempSync(join(tmpdir(), 'pocket-deploy-dist-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  const buildId = idChar.repeat(64);
  const assetName = `app-${assetTag}.js`;
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(
    join(dist, 'index.html'),
    `<!doctype html><meta name="pocket-build" content="${buildId}"><h1>${title}</h1>`,
  );
  writeFileSync(
    join(dist, 'pocket-version.json'),
    JSON.stringify({ id: buildId, assets: [`/assets/${assetName}`] }),
  );
  writeFileSync(join(dist, '_headers'), HEADERS_CONTENT);
  writeFileSync(join(dist, 'assets', assetName), `export const buildId = "${buildId}";\n`);
  writeFileSync(join(dist, 'sw.js'), `// service worker ${assetTag}\n`);
  writeFileSync(join(dist, 'manifest.webmanifest'), JSON.stringify({ display: 'standalone', name: 'Pocket' }));
  writeFileSync(join(dist, 'html-preview-shell.html'), '<!doctype html><title>Preview</title>');
  return { dist, buildId, assetName };
}

async function startPublicMockServer(t, initialState) {
  const state = {
    buildId: initialState.buildId,
    htmlBuildId: initialState.htmlBuildId ?? initialState.buildId,
    csp: initialState.csp ?? EXPECTED_CSP,
    machines: {
      primary: {
        healthStatus: 200,
        healthBody: { ok: true, app: 'codex-navigator', machineId: 'primary' },
        catalogStatus: 401,
      },
      secondary: {
        healthStatus: 503,
        healthBody: { error: 'unavailable' },
        catalogStatus: 503,
      },
      ...(initialState.machines || {}),
    },
    requests: [],
  };

  const server = http.createServer((req, res) => {
    state.requests.push({ method: req.method, url: req.url });
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': state.csp,
      });
      res.end(`<!doctype html><meta name="pocket-build" content="${state.htmlBuildId}"><h1>Pocket</h1>`);
      return;
    }
    if (req.url === '/pocket-version.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ id: state.buildId, assets: ['/assets/app-11111111.js'] }));
      return;
    }
    if (req.url === '/manifest.webmanifest') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
      res.end(JSON.stringify({ display: 'standalone', name: 'Pocket' }));
      return;
    }
    if (req.url === '/client-config.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(
        'globalThis.POCKET_CLIENT_CONFIG = {"schemaVersion":1,"defaultMachine":"primary","machines":[{"id":"primary","label":"Primary"},{"id":"secondary","label":"Secondary"}],"publicOrigin":"https://pocket.example.com"};\n',
      );
      return;
    }
    if (req.url === '/api/catalog' || req.url === '/api/export') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"authentication required"}');
      return;
    }
    const machineMatch = /^\/api\/machines\/([A-Za-z0-9._-]+)\/(health|catalog)$/.exec(req.url);
    if (machineMatch) {
      const [, id, endpoint] = machineMatch;
      const entry = state.machines[id];
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"unknown machine"}');
        return;
      }
      if (endpoint === 'health') {
        res.writeHead(entry.healthStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(entry.healthBody));
        return;
      }
      res.writeHead(entry.catalogStatus, { 'Content-Type': 'application/json' });
      res.end(entry.catalogStatus === 401 ? '{"error":"authentication required"}' : '{"error":"unavailable"}');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
  };
}

function createTarGzFromDir(dir, archivePath) {
  const metadataFlags = process.platform === 'darwin'
    ? ['--no-xattrs', '--no-acls', '--no-fflags']
    : ['--no-xattrs', '--no-acls'];
  execFileSync('tar', ['--format=ustar', ...metadataFlags, '-czf', archivePath, '-C', dir, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  return createHash('sha256').update(readFileSync(archivePath)).digest('hex');
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('example config parses cleanly and SSH argument builder enforces strict flags', () => {
  const cfg = readDeployConfig(EXAMPLE_CONFIG_PATH);
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.publicOrigin, 'https://pocket.example.com');
  assert.equal(cfg.remote.baseDir, '/opt/pocket-relay');
  assert.equal(cfg.remote.mode, 'direct');
  assert.equal(cfg.transport.type, 'ssh');
  assert.equal(cfg.verify.requireMachines.length, 1);
  assert.equal(cfg.verify.requireMachines[0].id, 'primary');
  assert.equal(cfg.verify.requireMachines[0].provider, 'codex');
  assert.equal(cfg.verify.optionalMachines[0].id, 'secondary');

  const darwinAskpass = buildSshArgs(cfg.transport, 'true', { platform: 'darwin' });
  assert.ok(darwinAskpass.args.includes('StrictHostKeyChecking=yes'));
  assert.ok(darwinAskpass.args.includes('PasswordAuthentication=no'));
  assert.ok(darwinAskpass.args.includes('KbdInteractiveAuthentication=no'));
  assert.ok(darwinAskpass.args.includes('PreferredAuthentications=publickey'));
  assert.ok(darwinAskpass.args.includes('IdentitiesOnly=yes'));
  assert.ok(darwinAskpass.args.includes('ConnectTimeout=10'));
  assert.ok(darwinAskpass.args.includes('BatchMode=no'));
  assert.equal(darwinAskpass.envOverrides.SSH_ASKPASS, '/absolute/path/to/askpass.py');
  assert.equal(darwinAskpass.envOverrides.SSH_ASKPASS_REQUIRE, 'force');
  assert.equal(darwinAskpass.envOverrides.DISPLAY, 'pocket-deploy-keychain');

  const linuxBatch = buildSshArgs(cfg.transport, 'true', { platform: 'linux' });
  assert.ok(linuxBatch.args.includes('BatchMode=yes'));
  assert.equal(linuxBatch.envOverrides.SSH_ASKPASS, undefined);
});

test('prepare builds a verified relay package, tar.gz archive, and per-file SHA256 manifest while rejecting dirty dist', t => {
  const { dist, buildId } = makeSyntheticDist(t, { idChar: 'a', assetTag: '11111111' });
  const outDir = mkdtempSync(join(tmpdir(), 'pocket-prepare-out-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const prepared = prepareRelease({ dist, outDir });
  assert.equal(prepared.buildId, buildId);
  assert.match(prepared.archiveSha256, /^[a-f0-9]{64}$/);
  assert.equal(sha256File(prepared.archivePath), prepared.archiveSha256);
  assert.equal(Object.keys(prepared.files).length, prepared.fileCount);
  assert.ok(existsSync(prepared.releaseJsonPath));
  assert.ok(prepared.files['bin/pocket-relay.mjs']);
  assert.ok(prepared.files['relay/server.mjs']);
  assert.ok(prepared.files['public/pocket-version.json']);

  for (const [rel, expectedHash] of Object.entries(prepared.files)) {
    assert.equal(sha256File(join(prepared.packageDir, rel)), expectedHash);
  }

  // Dirty / private files in dist must be rejected cleanly
  for (const dirtyFile of ['private.json', '.env', 'secret.key']) {
    writeFileSync(join(dist, dirtyFile), 'PRIVATE_DATA');
    assert.throws(() => prepareRelease({ dist }), /private or unsupported/i);
    unlinkSync(join(dist, dirtyFile));
  }
  symlinkSync(join(dist, 'index.html'), join(dist, 'bad-link.html'));
  assert.throws(() => prepareRelease({ dist }), /private or unsupported/i);
});

test('render-helper emits valid Python 3 syntax via both API and CLI', t => {
  const workDir = mkdtempSync(join(tmpdir(), 'pocket-render-helper-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const scriptFromApi = renderHelperScript(readDeployConfig(EXAMPLE_CONFIG_PATH));
  assert.match(scriptFromApi, /^#!\/usr\/bin\/env python3/);
  const apiPath = join(workDir, 'helper-api.py');
  writeFileSync(apiPath, scriptFromApi);
  execFileSync('python3', ['-m', 'py_compile', apiPath]);

  const scriptFromCli = execFileSync(
    process.execPath,
    [DEPLOY_CLI, 'render-helper', '--config', EXAMPLE_CONFIG_PATH],
    { encoding: 'utf8' },
  );
  assert.equal(scriptFromCli, scriptFromApi);
  const cliPath = join(workDir, 'helper-cli.py');
  writeFileSync(cliPath, scriptFromCli);
  execFileSync('python3', ['-m', 'py_compile', cliPath]);
});

test('publish verifies public origin & machines, allows unavailable optional machines, fails on bad required machine or build, and dry-run skips transport', async t => {
  const { dist, buildId } = makeSyntheticDist(t, { idChar: 'b', assetTag: '22222222' });
  const mock = await startPublicMockServer(t, { buildId });
  const receiptDir = mkdtempSync(join(tmpdir(), 'pocket-receipt-'));
  t.after(() => rmSync(receiptDir, { recursive: true, force: true }));

  const makeConfig = (mode = 'direct') =>
    normalizeDeployConfig({
      schemaVersion: 1,
      publicOrigin: mock.origin,
      remote: {
        baseDir: '/opt/pocket-relay',
        serviceName: 'pocket-relay.service',
        serviceUser: 'pocket-relay',
        nodeBinary: '/opt/pocket-relay/runtime/node-v26/bin/node',
        loopbackPort: 8086,
        keepReleases: 5,
        mode,
        helperCommand: ['sudo', '-n', '/opt/pocket-relay/bin/pocket-relay-deploy'],
      },
      transport: {
        type: 'ssh',
        host: 'relay.example.com',
        port: 22,
        user: 'deploy-user',
      },
      verify: {
        requireMachines: [{ id: 'primary', provider: 'codex' }],
        optionalMachines: ['secondary'],
      },
    });

  // 1. --dry-run invokes zero transport calls and zero HTTP requests
  let dryCalls = 0;
  const plan = await publishRelease(makeConfig('direct'), {
    dist,
    dryRun: true,
    execTransport: async () => {
      dryCalls++;
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.buildId, buildId);
  assert.equal(dryCalls, 0);
  assert.equal(mock.state.requests.length, 0);

  // 2. Direct mode publish succeeds when primary passes (codex implied by omitted provider) and secondary returns 503
  const directCalls = [];
  const receiptPath = join(receiptDir, 'publish-direct.json');
  const directReceipt = await publishRelease(makeConfig('direct'), {
    dist,
    receiptPath,
    execTransport: async call => {
      directCalls.push(call);
      if (directCalls.length === 1) {
        assert.match(call.command, /mkdir -p .* && cat >/);
        assert.ok(Buffer.isBuffer(call.stdin));
        return { code: 0, stdout: '', stderr: '' };
      }
      assert.equal(call.command, 'python3 -');
      return {
        code: 0,
        stdout: JSON.stringify({
          applied: true,
          current: plan.archiveSha256,
          build: buildId,
          rollback: null,
          reloadMode: 'restart',
          codeChanged: true,
          filesVerified: plan.fileCount,
          pruned: [],
        }) + '\n',
        stderr: '',
      };
    },
  });
  assert.equal(directCalls.length, 2, 'single-stream upload + python3 apply');
  assert.equal(directReceipt.ok, true);
  assert.equal(directReceipt.publicVerify.ok, true);
  assert.equal(directReceipt.publicVerify.requireMachines[0].observedProvider, 'codex');
  assert.equal(directReceipt.publicVerify.optionalMachines[0].healthStatus, 503);
  assert.equal(directReceipt.publicVerify.optionalMachines[0].available, false);
  assert.equal(JSON.parse(readFileSync(receiptPath, 'utf8')).buildId, buildId);

  // 3. Helper mode publish sends single framed stdin stream to whitelisted helperCommand
  const helperCalls = [];
  const helperReceipt = await publishRelease(makeConfig('helper'), {
    dist,
    execTransport: async call => {
      helperCalls.push(call);
      assert.deepEqual(call.argv.slice(0, 4), ['sudo', '-n', '/opt/pocket-relay/bin/pocket-relay-deploy', 'apply']);
      assert.ok(Array.isArray(call.stdin) && call.stdin.length === 2);
      const header = JSON.parse(call.stdin[0].toString('utf8'));
      const streamedSha = createHash('sha256').update(call.stdin[1]).digest('hex');
      assert.equal(header.sha256, streamedSha);
      assert.equal(header.buildId, buildId);
      assert.equal(Object.keys(header.files).length, plan.fileCount);
      return {
        code: 0,
        stdout: JSON.stringify({
          applied: true,
          current: header.sha256,
          build: buildId,
          rollback: null,
          reloadMode: 'sighup',
          codeChanged: false,
          filesVerified: plan.fileCount,
          pruned: [],
        }) + '\n',
        stderr: '',
      };
    },
  });
  assert.equal(helperCalls.length, 1);
  assert.equal(helperReceipt.ok, true);

  const okTransport = async call => ({
    code: 0,
    stdout: call.command === 'python3 -'
      ? JSON.stringify({ applied: true, current: plan.archiveSha256, build: buildId, rollback: null, reloadMode: 'restart', codeChanged: true, filesVerified: plan.fileCount, pruned: [] })
      : '',
    stderr: '',
  });

  // 4. Fails when required machine returns 503
  mock.state.machines.primary.healthStatus = 503;
  await assert.rejects(
    () => publishRelease(makeConfig('direct'), { dist, execTransport: okTransport }),
    /Required machine "primary" health returned HTTP 503/,
  );
  mock.state.machines.primary.healthStatus = 200;

  // 5. Fails when required machine reports wrong provider
  mock.state.machines.primary.healthBody = { ok: true, machineId: 'primary', provider: 'claude' };
  await assert.rejects(
    () => publishRelease(makeConfig('direct'), { dist, execTransport: okTransport }),
    /provider mismatch: expected codex, got claude/,
  );
  mock.state.machines.primary.healthBody = { ok: true, app: 'codex-navigator', machineId: 'primary' };

  // 6. Fails when required machine catalog is not 401
  mock.state.machines.primary.catalogStatus = 200;
  await assert.rejects(
    () => publishRelease(makeConfig('direct'), { dist, execTransport: okTransport }),
    /catalog must return HTTP 401, got 200/,
  );
  mock.state.machines.primary.catalogStatus = 401;

  // 7. Fails when public /pocket-version.json returns wrong buildId
  mock.state.buildId = 'f'.repeat(64);
  await assert.rejects(
    () => publishRelease(makeConfig('direct'), { dist, execTransport: okTransport }),
    /Public build mismatch/,
  );
  mock.state.buildId = buildId;

  // 8. Fails when public index.html meta pocket-build does not match
  mock.state.htmlBuildId = 'e'.repeat(64);
  await assert.rejects(
    () => publishRelease(makeConfig('direct'), { dist, execTransport: okTransport }),
    /pocket-build meta mismatch/,
  );
});

test('rendered Python helper executes real apply, SIGHUP vs restart detection, auto-rollback, pruning with protection, security rejection, and rollback locally', async t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'pocket-helper-e2e-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const baseDir = join(sandbox, 'opt-pocket-relay');
  const configDir = join(baseDir, 'config');
  const stubBinDir = join(sandbox, 'stub-bin');
  const stateFile = join(sandbox, 'service-state.json');
  const logFile = join(sandbox, 'systemctl.log');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stubBinDir, { recursive: true });

  // Ephemeral loopback server simulating pocket-relay.service reading active build from stateFile
  let servedBuildId = null;
  let forceFailBuildId = null;
  let ignoreSighup = false;
  const loopbackServer = http.createServer((req, res) => {
    if (req.headers.host !== 'pocket.example.com' || req.headers['x-forwarded-proto'] !== 'https') {
      res.writeHead(403);
      res.end('{"error":"forbidden"}');
      return;
    }
    if (req.url === '/pocket-version.json' && servedBuildId) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: servedBuildId, assets: ['/assets/app-11111111.js'] }));
      return;
    }
    res.writeHead(503);
    res.end('{"error":"starting"}');
  });
  loopbackServer.listen(0, '127.0.0.1');
  await once(loopbackServer, 'listening');
  const loopbackPort = loopbackServer.address().port;
  t.after(async () => {
    loopbackServer.closeAllConnections();
    await new Promise(resolve => loopbackServer.close(resolve));
  });

  // Control endpoint so stubbed systemctl triggers simulated HUP/restart in our test server
  const controlServer = http.createServer((req, res) => {
    const action = req.url.slice(1);
    try {
      const currentVersionPath = join(baseDir, 'current', 'public', 'pocket-version.json');
      const nextId = JSON.parse(readFileSync(currentVersionPath, 'utf8')).id;
      if (forceFailBuildId && nextId === forceFailBuildId) {
        // Simulate a broken release whose build never appears on loopback
        res.writeHead(200);
        res.end(`ignored:${action}`);
        return;
      }
      if (ignoreSighup && action === 'sighup') {
        // Simulate an older relay that ignores SIGHUP so helper must fall back to restart
        res.writeHead(200);
        res.end('ignored:sighup');
        return;
      }
      servedBuildId = nextId;
      writeFileSync(stateFile, JSON.stringify({ action, buildId: servedBuildId }));
      res.writeHead(200);
      res.end(`ok:${action}`);
    } catch (err) {
      res.writeHead(500);
      res.end(err.message);
    }
  });
  controlServer.listen(0, '127.0.0.1');
  await once(controlServer, 'listening');
  const controlPort = controlServer.address().port;
  t.after(async () => {
    controlServer.closeAllConnections();
    await new Promise(resolve => controlServer.close(resolve));
  });

  // Write remote gateway.json pointing dist through <baseDir>/current/public
  writeFileSync(
    join(configDir, 'gateway.json'),
    JSON.stringify({
      schemaVersion: 1,
      port: loopbackPort,
      dist: join(baseDir, 'current', 'public'),
      client: {
        schemaVersion: 1,
        defaultMachine: 'primary',
        machines: [{ id: 'primary', label: 'Primary' }],
        publicOrigin: 'https://pocket.example.com',
      },
      upstreams: { primary: 'http://127.0.0.1:24001' },
    }),
  );

  // Stub `runuser`: verify flags and run the real Node validator command
  const runuserStub = join(stubBinDir, 'runuser');
  writeFileSync(
    runuserStub,
    `#!/bin/sh
set -eu
if [ "$1" != "-u" ]; then echo "expected -u" >&2; exit 2; fi
shift 2
if [ "$1" = "--" ]; then shift; fi
exec "$@"
`,
  );
  chmodSync(runuserStub, 0o755);

  // Stub `systemctl`: log every call and notify controlServer
  const systemctlStub = join(stubBinDir, 'systemctl');
  writeFileSync(
    systemctlStub,
    `#!/bin/sh
set -eu
echo "$*" >> ${JSON.stringify(logFile)}
if [ "$1" = "kill" ] && [ "$2" = "-s" ] && [ "$3" = "HUP" ]; then
  ${JSON.stringify(process.execPath)} -e "fetch('http://127.0.0.1:${controlPort}/sighup').then(r => process.exit(r.ok ? 0 : 1))"
  exit $?
fi
if [ "$1" = "restart" ]; then
  ${JSON.stringify(process.execPath)} -e "fetch('http://127.0.0.1:${controlPort}/restart').then(r => process.exit(r.ok ? 0 : 1))"
  exit $?
fi
echo "unexpected systemctl args: $*" >&2
exit 2
`,
  );
  chmodSync(systemctlStub, 0o755);

  const helperPath = join(sandbox, 'pocket-relay-deploy');
  const deployConfig = normalizeDeployConfig({
    schemaVersion: 1,
    publicOrigin: 'https://pocket.example.com',
    remote: {
      baseDir,
      serviceName: 'pocket-relay.service',
      serviceUser: 'pocket-relay',
      nodeBinary: process.execPath,
      loopbackPort,
      keepReleases: 2,
      mode: 'helper',
      helperCommand: ['python3', helperPath],
    },
    transport: {
      type: 'local',
      env: {
        PATH: `${stubBinDir}:${process.env.PATH}`,
        POCKET_DEPLOY_SIGHUP_TIMEOUT: '0.5',
        POCKET_DEPLOY_RESTART_TIMEOUT: '0.8',
      },
    },
    verify: {
      requireMachines: [],
      optionalMachines: [],
    },
  });

  writeFileSync(helperPath, renderHelperScript(deployConfig));
  chmodSync(helperPath, 0o755);

  const runHelper = (args, stdinBuf = null) =>
    new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('python3', [helperPath, ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH}`,
          POCKET_DEPLOY_SIGHUP_TIMEOUT: '0.5',
          POCKET_DEPLOY_RESTART_TIMEOUT: '0.8',
        },
      });
      const out = [];
      const err = [];
      child.stdout.on('data', chunk => out.push(chunk));
      child.stderr.on('data', chunk => err.push(chunk));
      child.stdin.on('error', () => {});
      child.on('error', rejectPromise);
      child.on('close', status =>
        resolvePromise({
          status,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        }),
      );
      if (stdinBuf !== null && stdinBuf !== undefined) {
        child.stdin.end(stdinBuf);
      } else {
        child.stdin.end();
      }
    });

  // Helper to build framed stdin buffer from prepared release
  const buildFramedInput = (prepared, { keepReleases = 2, forceRestart = false } = {}) => {
    const header = Buffer.from(
      JSON.stringify({
        sha256: prepared.archiveSha256,
        buildId: prepared.buildId,
        files: prepared.files,
        keepReleases,
        forceRestart,
      }) + '\n',
      'utf8',
    );
    return Buffer.concat([header, readFileSync(prepared.archivePath)]);
  };

  // (a) Initial deploy v1: no prior release => codeChanged=true, reloadMode="restart"
  const d1 = makeSyntheticDist(t, { idChar: '1', assetTag: '11111111', title: 'Build v1' });
  const r1 = await publishRelease(deployConfig, {
    dist: d1.dist,
    skipPublicVerify: true,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.remote.applied, true);
  assert.equal(r1.remote.codeChanged, true);
  assert.equal(r1.remote.reloadMode, 'restart');
  assert.equal(r1.remote.rollback, null);
  assert.equal(readlinkSync(join(baseDir, 'current')), join(baseDir, 'releases', r1.archiveSha256));
  // Verify permissions: 0755 dir, 0644 file
  assert.equal(statSync(join(baseDir, 'releases', r1.archiveSha256, 'public')).mode & 0o777, 0o755);
  assert.equal(statSync(join(baseDir, 'releases', r1.archiveSha256, 'public', 'index.html')).mode & 0o777, 0o644);

  // (b) Pure frontend deploy v2: only public/ changed => codeChanged=false, reloadMode="sighup"
  const d2 = makeSyntheticDist(t, { idChar: '2', assetTag: '22222222', title: 'Build v2' });
  const r2 = await publishRelease(deployConfig, {
    dist: d2.dist,
    skipPublicVerify: true,
  });
  assert.equal(r2.remote.applied, true);
  assert.equal(r2.remote.codeChanged, false);
  assert.equal(r2.remote.reloadMode, 'sighup');
  assert.equal(r2.remote.rollback, r1.archiveSha256);
  assert.match(readFileSync(logFile, 'utf8'), /kill -s HUP pocket-relay\.service/);

  // (c) Relay runtime code change v3: patch relay/server.mjs inside prepared package => codeChanged=true, reloadMode="restart"
  const d3 = makeSyntheticDist(t, { idChar: '3', assetTag: '33333333', title: 'Build v3' });
  const p3 = prepareRelease({ dist: d3.dist });
  t.after(() => rmSync(p3.outDir, { recursive: true, force: true }));
  const serverFile = join(p3.packageDir, 'relay/server.mjs');
  writeFileSync(serverFile, readFileSync(serverFile, 'utf8') + '\n// synthetic runtime change v3\n');
  const v3Archive = join(p3.outDir, 'relay-v3.tar.gz');
  const v3Sha = createTarGzFromDir(p3.packageDir, v3Archive);
  const v3Files = { ...p3.files, 'relay/server.mjs': sha256File(serverFile) };
  const v3Res = await runHelper(
    ['apply', '--sha', v3Sha, '--build', p3.buildId, '--keep', '2'],
    Buffer.concat([
      Buffer.from(JSON.stringify({ sha256: v3Sha, buildId: p3.buildId, files: v3Files, keepReleases: 2, forceRestart: false }) + '\n'),
      readFileSync(v3Archive),
    ]),
  );
  assert.equal(v3Res.status, 0, v3Res.stderr);
  const v3Receipt = JSON.parse(v3Res.stdout.trim());
  assert.equal(v3Receipt.applied, true);
  assert.equal(v3Receipt.codeChanged, true);
  assert.equal(v3Receipt.reloadMode, 'restart');
  assert.equal(v3Receipt.rollback, r2.archiveSha256);
  // keepReleases=2 with 3 releases [v3, v2, v1] -> v1 pruned, v3 (current) and v2 (old_release) kept
  assert.deepEqual(v3Receipt.pruned, [r1.archiveSha256]);
  assert.equal(existsSync(join(baseDir, 'releases', r1.archiveSha256)), false);
  assert.equal(existsSync(join(baseDir, 'releases', r2.archiveSha256)), true);
  assert.equal(existsSync(join(baseDir, 'releases', v3Sha)), true);

  // (d) Pruning ALWAYS protects old_release even if old_release has the oldest mtime and keepReleases=1
  // Add an extra synthetic older-looking release dir, set old_release (v3) to an even older mtime, deploy v4 with keep=1
  const dummyOlderSha = 'd'.repeat(64);
  const dummyOlderDir = join(baseDir, 'releases', dummyOlderSha);
  mkdirSync(dummyOlderDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  utimesSync(join(baseDir, 'releases', v3Sha), nowSec - 3600, nowSec - 3600);
  utimesSync(dummyOlderDir, nowSec - 60, nowSec - 60);
  utimesSync(join(baseDir, 'releases', r2.archiveSha256), nowSec - 120, nowSec - 120);

  const d4 = makeSyntheticDist(t, { idChar: '4', assetTag: '44444444', title: 'Build v4' });
  const r4 = await publishRelease(deployConfig, {
    dist: d4.dist,
    keep: 1,
    skipPublicVerify: true,
  });
  assert.equal(r4.remote.applied, true);
  assert.equal(r4.remote.rollback, v3Sha);
  // Both current (r4) and old_release (v3Sha, despite oldest mtime!) must be protected; r2 and dummyOlderSha pruned
  assert.equal(existsSync(join(baseDir, 'releases', r4.archiveSha256)), true);
  assert.equal(existsSync(join(baseDir, 'releases', v3Sha)), true, 'old_release must NEVER be pruned');
  assert.deepEqual(r4.remote.pruned, [r2.archiveSha256, dummyOlderSha].sort());

  // (e) Automatic rollback when loopback health check fails after switching current
  const dFail = makeSyntheticDist(t, { idChar: '5', assetTag: '55555555', title: 'Broken Build v5' });
  const pFail = prepareRelease({ dist: dFail.dist });
  t.after(() => rmSync(pFail.outDir, { recursive: true, force: true }));
  forceFailBuildId = pFail.buildId;
  const failRes = await runHelper(
    ['apply', '--sha', pFail.archiveSha256, '--build', pFail.buildId, '--keep', '2'],
    buildFramedInput(pFail, { keepReleases: 2 }),
  );
  forceFailBuildId = null;
  assert.notEqual(failRes.status, 0);
  const errReport = JSON.parse(failRes.stderr.trim().split('\n')[0]);
  assert.equal(errReport.applied, false);
  assert.equal(errReport.rolledBack, true);
  assert.equal(errReport.rollback, r4.archiveSha256);
  assert.equal(errReport.rollbackVerified, true);
  assert.equal(realpathSync(join(baseDir, 'current')), realpathSync(join(baseDir, 'releases', r4.archiveSha256)));
  assert.equal(servedBuildId, r4.buildId);
  assert.equal(existsSync(join(baseDir, 'releases', pFail.archiveSha256)), false, 'failed release dir cleaned up');

  // (f) Security checks: tampered archive SHA256, manifest hash mismatch, path traversal, and symlink member rejected
  const badShaRes = await runHelper(
    ['apply', '--sha', '0'.repeat(64), '--build', pFail.buildId, '--keep', '2'],
    readFileSync(pFail.archivePath),
  );
  assert.notEqual(badShaRes.status, 0);
  assert.match(badShaRes.stderr, /Archive SHA256 mismatch/);

  // Tampered manifest hash for a single file must be rejected
  const badManifestFiles = { ...pFail.files, 'public/index.html': 'f'.repeat(64) };
  const badManifestRes = await runHelper(
    ['apply', '--sha', pFail.archiveSha256, '--build', pFail.buildId, '--keep', '2'],
    Buffer.concat([
      Buffer.from(
        JSON.stringify({
          sha256: pFail.archiveSha256,
          buildId: pFail.buildId,
          files: badManifestFiles,
          keepReleases: 2,
          forceRestart: false,
        }) + '\n',
      ),
      readFileSync(pFail.archivePath),
    ]),
  );
  assert.notEqual(badManifestRes.status, 0);
  assert.match(badManifestRes.stderr, /File SHA256 mismatch/);

  // Malicious tar containing path traversal `../escape.txt` built with Python tarfile
  const traversalTar = join(sandbox, 'traversal.tar.gz');
  execFileSync('python3', [
    '-c',
    `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    info = tarfile.TarInfo(name="../escape.txt")
    data = b"escaped"
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`,
    traversalTar,
  ]);
  const traversalSha = sha256File(traversalTar);
  const traversalRes = await runHelper(
    ['apply', '--sha', traversalSha, '--build', pFail.buildId, '--keep', '2'],
    readFileSync(traversalTar),
  );
  assert.notEqual(traversalRes.status, 0);
  assert.match(traversalRes.stderr, /Unsafe tar member segment/);

  // Create malicious tar containing a symlink member
  const evilDir = mkdtempSync(join(tmpdir(), 'pocket-evil-tar-'));
  t.after(() => rmSync(evilDir, { recursive: true, force: true }));
  symlinkSync('/etc/passwd', join(evilDir, 'package.json'));
  const evilTar = join(sandbox, 'evil.tar.gz');
  const evilSha = createTarGzFromDir(evilDir, evilTar);
  const evilRes = await runHelper(
    ['apply', '--sha', evilSha, '--build', pFail.buildId, '--keep', '2'],
    readFileSync(evilTar),
  );
  assert.notEqual(evilRes.status, 0);
  assert.match(evilRes.stderr, /Unsupported tar member type/);
  assert.equal(realpathSync(join(baseDir, 'current')), realpathSync(join(baseDir, 'releases', r4.archiveSha256)));

  // (f2) SIGHUP fallback to restart when older relay ignores HUP, and --force-restart override
  const dFallback = makeSyntheticDist(t, { idChar: '7', assetTag: '77777777', title: 'SIGHUP Fallback v7' });
  ignoreSighup = true;
  const rFallback = await publishRelease(deployConfig, {
    dist: dFallback.dist,
    keep: 3,
    skipPublicVerify: true,
  });
  ignoreSighup = false;
  assert.equal(rFallback.remote.applied, true);
  assert.equal(rFallback.remote.codeChanged, false);
  assert.equal(rFallback.remote.reloadMode, 'restart', 'must fall back to restart when SIGHUP times out');

  const dForced = makeSyntheticDist(t, { idChar: '8', assetTag: '88888888', title: 'Forced Restart v8' });
  const rForced = await publishRelease(deployConfig, {
    dist: dForced.dist,
    keep: 3,
    forceRestart: true,
    skipPublicVerify: true,
  });
  assert.equal(rForced.remote.applied, true);
  assert.equal(rForced.remote.codeChanged, false);
  assert.equal(rForced.remote.reloadMode, 'restart', '--force-restart must bypass SIGHUP');

  // (g) Explicit rollback command (auto-detects previous release rFallback when --to omitted)
  const rbReceipt = await rollbackRelease(deployConfig, { skipPublicVerify: true });
  assert.equal(rbReceipt.ok, true);
  assert.equal(rbReceipt.remote.rolledBack, true);
  assert.equal(rbReceipt.remote.current, rFallback.archiveSha256);
  assert.equal(rbReceipt.remote.previous, rForced.archiveSha256);
  assert.equal(rbReceipt.remote.build, dFallback.buildId);
  assert.equal(servedBuildId, dFallback.buildId);
  assert.equal(realpathSync(join(baseDir, 'current')), realpathSync(join(baseDir, 'releases', rFallback.archiveSha256)));

  // (h) Direct mode end-to-end local publish (streams archive + runs canonical python3 - script)
  const directLocalConfig = normalizeDeployConfig({
    ...deployConfig,
    remote: { ...deployConfig.remote, mode: 'direct' },
  });
  const d6 = makeSyntheticDist(t, { idChar: '6', assetTag: '66666666', title: 'Direct Local v6' });
  const r6 = await publishRelease(directLocalConfig, {
    dist: d6.dist,
    skipPublicVerify: true,
  });
  assert.equal(r6.ok, true);
  assert.equal(r6.remote.applied, true);
  assert.equal(r6.remote.current, r6.archiveSha256);
  assert.equal(r6.remote.rollback, rFallback.archiveSha256);
  assert.equal(servedBuildId, d6.buildId);

  // Explicit --to rollback back to rFallback via direct mode
  const rbDirect = await rollbackRelease(directLocalConfig, {
    to: rFallback.archiveSha256,
    skipPublicVerify: true,
  });
  assert.equal(rbDirect.ok, true);
  assert.equal(rbDirect.remote.current, rFallback.archiveSha256);
  assert.equal(servedBuildId, dFallback.buildId);
});

test('status command compares local dist buildId against public server and reports machine states', async t => {
  const { dist: matchingDist, buildId } = makeSyntheticDist(t, { idChar: 'c', assetTag: '77777777' });
  const { dist: newerDist, buildId: newerBuildId } = makeSyntheticDist(t, { idChar: 'd', assetTag: '88888888' });
  const mock = await startPublicMockServer(t, { buildId });

  const cfg = normalizeDeployConfig({
    schemaVersion: 1,
    publicOrigin: mock.origin,
    transport: { type: 'local' },
    verify: {
      requireMachines: [{ id: 'primary', provider: 'codex' }],
      optionalMachines: ['secondary'],
    },
  });

  const upToDateStatus = await getStatus(cfg, { dist: matchingDist });
  assert.equal(upToDateStatus.ok, true);
  assert.equal(upToDateStatus.publicBuildId, buildId);
  assert.equal(upToDateStatus.localBuildId, buildId);
  assert.equal(upToDateStatus.upToDate, true);
  assert.equal(upToDateStatus.clientConfig.defaultMachine, 'primary');
  assert.equal(upToDateStatus.machines.length, 2);
  assert.equal(upToDateStatus.machines[0].healthOk, true);
  assert.equal(upToDateStatus.machines[0].catalogProtected, true);
  assert.equal(upToDateStatus.machines[1].required, false);
  assert.equal(upToDateStatus.machines[1].healthStatus, 503);

  const staleStatus = await getStatus(cfg, { dist: newerDist });
  assert.equal(staleStatus.ok, true);
  assert.equal(staleStatus.publicBuildId, buildId);
  assert.equal(staleStatus.localBuildId, newerBuildId);
  assert.equal(staleStatus.upToDate, false);

  // Also test CLI invocation for `status`
  const cfgDir = mkdtempSync(join(tmpdir(), 'pocket-status-cli-'));
  t.after(() => rmSync(cfgDir, { recursive: true, force: true }));
  const cfgPath = join(cfgDir, 'deploy.json');
  writeFileSync(cfgPath, JSON.stringify({
    schemaVersion: 1,
    publicOrigin: mock.origin,
    transport: { type: 'local' },
    verify: {
      requireMachines: [{ id: 'primary', provider: 'codex' }],
      optionalMachines: ['secondary'],
    },
  }));
  const execFileAsync = promisify(execFile);
  const { stdout: cliOut } = await execFileAsync(
    process.execPath,
    [DEPLOY_CLI, 'status', '--config', cfgPath, '--dist', matchingDist],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.upToDate, true);
});
