#!/usr/bin/env node
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { execFile as execFileCb, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_KEEP_RELEASES = 6;
const DEFAULT_HEALTH_PATH = '/api/health';
const DEFAULT_HEALTH_TIMEOUT_MS = 20000;
const DEFAULT_HEALTH_POLL_MS = 150;
const DEFAULT_RESTART_TIMEOUT_MS = 30000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalPath(targetPath) {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function parsePositiveInt(value, label, min = 1) {
  const raw = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(raw) || raw < min) {
    throw new Error(`${label} must be an integer >= ${min}`);
  }
  return raw;
}

function sleep(ms) {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms));
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolveExec, rejectExec) => {
    execFileCb(
      file,
      args,
      { maxBuffer: 8 * 1024 * 1024, ...options },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          rejectExec(error);
          return;
        }
        resolveExec({ stdout, stderr });
      },
    );
  });
}

function formatErrorDetails(error) {
  if (!error) return 'Unknown error';
  const parts = [error.message || String(error)];
  const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : '';
  const stdout = typeof error.stdout === 'string' ? error.stdout.trim() : '';
  if (stderr && !parts[0].includes(stderr)) parts.push(`stderr: ${stderr.slice(0, 600)}`);
  else if (stdout && !parts[0].includes(stdout)) parts.push(`stdout: ${stdout.slice(0, 600)}`);
  return parts.join(' | ');
}

export function validateConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Release config must be a JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error('Release config schemaVersion must be 1');
  }
  if (typeof raw.releasesDir !== 'string' || !raw.releasesDir.trim() || !isAbsolute(raw.releasesDir)) {
    throw new Error('releasesDir must be an absolute path');
  }
  const releasesDir = resolve(raw.releasesDir);

  let backupsDir;
  if (raw.backupsDir === undefined || raw.backupsDir === null) {
    backupsDir = join(dirname(releasesDir), 'release-backups');
  } else if (typeof raw.backupsDir === 'string' && raw.backupsDir.trim() && isAbsolute(raw.backupsDir)) {
    backupsDir = resolve(raw.backupsDir);
  } else {
    throw new Error('backupsDir must be an absolute path when provided');
  }

  const keepReleases =
    raw.keepReleases === undefined || raw.keepReleases === null
      ? DEFAULT_KEEP_RELEASES
      : parsePositiveInt(raw.keepReleases, 'keepReleases', 2);

  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    throw new Error('services must be a non-empty array');
  }

  const seenIds = new Set();
  const services = raw.services.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw new Error(`services[${index}] must be an object`);
    }
    if (typeof entry.id !== 'string' || !SERVICE_ID_RE.test(entry.id)) {
      throw new Error(`services[${index}].id must match ${SERVICE_ID_RE}`);
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`Duplicate service id: ${entry.id}`);
    }
    seenIds.add(entry.id);

    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      throw new Error(`services[${index}].name must be a non-empty string`);
    }
    if (
      typeof entry.serviceConfigPath !== 'string' ||
      !entry.serviceConfigPath.trim() ||
      !isAbsolute(entry.serviceConfigPath)
    ) {
      throw new Error(`services[${index}].serviceConfigPath must be an absolute path`);
    }
    if (!Number.isInteger(entry.port) || entry.port < 1024 || entry.port > 65535) {
      throw new Error(`services[${index}].port must be an integer between 1024 and 65535`);
    }

    let healthPath = DEFAULT_HEALTH_PATH;
    if (entry.healthPath !== undefined && entry.healthPath !== null) {
      if (typeof entry.healthPath !== 'string' || !entry.healthPath.startsWith('/')) {
        throw new Error(`services[${index}].healthPath must start with "/"`);
      }
      healthPath = entry.healthPath;
    }

    const healthTimeoutMs =
      entry.healthTimeoutMs === undefined || entry.healthTimeoutMs === null
        ? DEFAULT_HEALTH_TIMEOUT_MS
        : parsePositiveInt(entry.healthTimeoutMs, `services[${index}].healthTimeoutMs`, 100);

    let dataDir = null;
    if (entry.dataDir !== undefined && entry.dataDir !== null) {
      if (typeof entry.dataDir !== 'string' || !entry.dataDir.trim() || !isAbsolute(entry.dataDir)) {
        throw new Error(`services[${index}].dataDir must be an absolute path when provided`);
      }
      dataDir = resolve(entry.dataDir);
    }

    let expectedMachineId = null;
    if (entry.expectedMachineId !== undefined && entry.expectedMachineId !== null) {
      if (typeof entry.expectedMachineId !== 'string' || !entry.expectedMachineId.trim()) {
        throw new Error(`services[${index}].expectedMachineId must be a non-empty string`);
      }
      expectedMachineId = entry.expectedMachineId;
    }

    let expectedProvider = null;
    if (entry.expectedProvider !== undefined && entry.expectedProvider !== null) {
      if (typeof entry.expectedProvider !== 'string' || !entry.expectedProvider.trim()) {
        throw new Error(`services[${index}].expectedProvider must be a non-empty string`);
      }
      expectedProvider = entry.expectedProvider;
    }

    if (
      !Array.isArray(entry.restartCommand) ||
      entry.restartCommand.length === 0 ||
      typeof entry.restartCommand[0] !== 'string' ||
      !entry.restartCommand[0].trim() ||
      entry.restartCommand.some(part => typeof part !== 'string')
    ) {
      throw new Error(`services[${index}].restartCommand must be a non-empty array of strings`);
    }

    return {
      id: entry.id,
      name: entry.name.trim(),
      serviceConfigPath: resolve(entry.serviceConfigPath),
      port: entry.port,
      healthPath,
      healthTimeoutMs,
      dataDir,
      expectedMachineId,
      expectedProvider,
      restartCommand: [...entry.restartCommand],
    };
  });

  return {
    schemaVersion: 1,
    releasesDir,
    backupsDir,
    keepReleases,
    services,
  };
}

export function loadConfig(configPath) {
  if (typeof configPath !== 'string' || !configPath.trim()) {
    throw new Error('--config <path> is required');
  }
  const resolvedPath = resolve(configPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Release config file not found: ${resolvedPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in release config ${resolvedPath}: ${error.message}`);
  }
  return {
    configPath: resolvedPath,
    config: validateConfig(parsed),
  };
}

export function selectServices(config, requestedIds) {
  if (!requestedIds || requestedIds.length === 0) {
    return [...config.services];
  }
  const byId = new Map(config.services.map(service => [service.id, service]));
  const selected = [];
  const seen = new Set();
  for (const id of requestedIds) {
    if (!byId.has(id)) {
      throw new Error(`Unknown service id: ${id}`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      selected.push(byId.get(id));
    }
  }
  return selected;
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  const target = resolve(filePath);
  const parent = dirname(target);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const tmpPath = join(
    parent,
    `.${basename(target)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  try {
    writeFileSync(tmpPath, content, { mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, target);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function writeReceipt(receiptPath, payload) {
  if (!receiptPath) return null;
  const resolved = resolve(receiptPath);
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
  writeFileAtomic(resolved, JSON.stringify(payload, null, 2) + '\n', 0o600);
  return resolved;
}

function readExistingMode(filePath, fallback = 0o600) {
  try {
    return statSync(filePath).mode & 0o777;
  } catch {
    return fallback;
  }
}

export function rewriteServiceConfig(rawText, newReleaseDir) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid service descriptor JSON: ${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Service descriptor JSON must be an object');
  }
  const resolvedNew = resolve(newReleaseDir);
  const rawOld =
    typeof parsed.working_directory === 'string' && parsed.working_directory.trim()
      ? parsed.working_directory.replace(/\/+$/, '')
      : null;
  const resolvedOld = rawOld ? resolve(rawOld) : null;
  const canonicalOld = rawOld ? canonicalPath(rawOld) : null;
  const oldPrefixes = [...new Set([rawOld, resolvedOld, canonicalOld].filter(Boolean))];

  const updated = { ...parsed, working_directory: resolvedNew };

  if (Array.isArray(parsed.command)) {
    let matchedOldPrefix = false;
    const prefixUpdated = parsed.command.map(arg => {
      if (typeof arg !== 'string') return arg;
      for (const prefix of oldPrefixes) {
        if (arg === prefix || arg.startsWith(prefix + '/')) {
          matchedOldPrefix = true;
          return resolvedNew + arg.slice(prefix.length);
        }
      }
      return arg;
    });

    if (matchedOldPrefix) {
      updated.command = prefixUpdated;
    } else {
      updated.command = parsed.command.map(arg => {
        if (typeof arg === 'string' && (arg === 'server/index.mjs' || arg.endsWith('/server/index.mjs'))) {
          return join(resolvedNew, 'server/index.mjs');
        }
        return arg;
      });
    }
  }

  return {
    previousReleaseDir: resolvedOld,
    updatedObject: updated,
    updatedText: JSON.stringify(updated, null, 2) + '\n',
  };
}

export function resolveRestartCommand(template, vars) {
  const replacements = {
    '{serviceConfigPath}': vars.serviceConfigPath ?? '',
    '{releaseDir}': vars.releaseDir ?? '',
    '{serviceId}': vars.serviceId ?? '',
    '{serviceName}': vars.serviceName ?? '',
  };
  return template.map(part => {
    let value = part;
    for (const [token, replacement] of Object.entries(replacements)) {
      value = value.replaceAll(token, replacement);
    }
    return value;
  });
}

async function defaultRunRestart(command, { timeoutMs = DEFAULT_RESTART_TIMEOUT_MS } = {}) {
  const [executable, ...args] = command;
  const { stdout, stderr } = await execFileAsync(executable, args, { timeout: timeoutMs });
  return {
    ok: true,
    command,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

function readBuildManifest(releaseDir) {
  const manifestPath = join(releaseDir, 'dist/pocket-version.json');
  if (!existsSync(manifestPath)) return null;
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!isPlainObject(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim()) {
    throw new Error(`Invalid pocket-version.json in ${releaseDir}`);
  }
  return parsed;
}

function validateReleaseDirectory(releaseDir, { requireDist = true } = {}) {
  if (!existsSync(releaseDir) || !statSync(releaseDir).isDirectory()) {
    throw new Error(`Release directory does not exist: ${releaseDir}`);
  }
  const serverEntry = join(releaseDir, 'server/index.mjs');
  if (!existsSync(serverEntry)) {
    throw new Error(`Release directory is missing server/index.mjs: ${releaseDir}`);
  }
  const manifest = readBuildManifest(releaseDir);
  if (requireDist && !manifest) {
    throw new Error(`Release directory is missing dist/pocket-version.json: ${releaseDir}`);
  }
  return {
    releaseDir,
    buildId: manifest ? manifest.id : null,
  };
}

function extractCommitFromWorkingDir(workingDir, releasesDir) {
  if (!workingDir) return null;
  const canonWorking = canonicalPath(workingDir);
  const canonReleases = canonicalPath(releasesDir);
  if (dirname(canonWorking) === canonReleases) {
    return basename(canonWorking);
  }
  return null;
}

function formatCompactUtcTimestamp(date) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    'T',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    'Z',
  ].join('');
}

export function backupSqliteDatabase({
  dataDir,
  backupsDir,
  serviceId,
  oldCommitShort = 'unknown',
  now = new Date(),
}) {
  if (!dataDir) {
    return { skipped: true, reason: 'no_data_dir' };
  }
  const sourcePath = join(dataDir, 'navigator.sqlite');
  if (!existsSync(sourcePath)) {
    return { skipped: true, reason: 'database_missing', sourcePath };
  }

  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const timestamp = formatCompactUtcTimestamp(now);
  const safeCommit = String(oldCommitShort || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 12) || 'unknown';
  let backupPath = join(backupsDir, `${serviceId}-${timestamp}-${safeCommit}.sqlite`);
  if (existsSync(backupPath)) {
    backupPath = join(
      backupsDir,
      `${serviceId}-${timestamp}-${safeCommit}-${randomBytes(3).toString('hex')}.sqlite`,
    );
  }

  const sourceDb = new DatabaseSync(sourcePath);
  try {
    sourceDb.exec('PRAGMA busy_timeout = 5000;');
    const escapedTarget = backupPath.replaceAll("'", "''");
    sourceDb.exec(`VACUUM INTO '${escapedTarget}';`);
  } finally {
    sourceDb.close();
  }

  chmodSync(backupPath, 0o600);

  let quickCheckValue = null;
  const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const rows = verifyDb.prepare('PRAGMA quick_check;').all();
    quickCheckValue = rows.length === 1 ? Object.values(rows[0])[0] : null;
  } finally {
    verifyDb.close();
  }

  if (quickCheckValue !== 'ok') {
    try {
      unlinkSync(backupPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw new Error(`SQLite backup quick_check failed for ${sourcePath}: ${String(quickCheckValue)}`);
  }

  return {
    skipped: false,
    sourcePath,
    backupPath,
    bytes: statSync(backupPath).size,
    quickCheck: 'ok',
  };
}

export function evaluateHealthResponse(service, statusCode, body) {
  const mismatches = [];
  if (statusCode !== 200) {
    mismatches.push(`status ${statusCode} !== 200`);
  }
  if (!isPlainObject(body)) {
    mismatches.push('response body is not a JSON object');
  } else {
    if (body.ok !== true) {
      mismatches.push(`body.ok is ${JSON.stringify(body.ok)}`);
    }
    if (service.expectedMachineId && body.machineId !== service.expectedMachineId) {
      mismatches.push(
        `machineId ${JSON.stringify(body.machineId)} !== ${JSON.stringify(service.expectedMachineId)}`,
      );
    }
    if (service.expectedProvider) {
      const effectiveProvider =
        body.provider !== undefined
          ? body.provider
          : service.expectedProvider === 'codex'
            ? 'codex'
            : null;
      if (effectiveProvider !== service.expectedProvider) {
        mismatches.push(
          `provider ${JSON.stringify(body.provider)} !== ${JSON.stringify(service.expectedProvider)}`,
        );
      }
    }
  }
  return {
    healthy: mismatches.length === 0,
    mismatches,
  };
}

export function probeHealth(service, { timeoutMs = 3000 } = {}) {
  return new Promise(resolveProbe => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: service.port,
        path: service.healthPath || DEFAULT_HEALTH_PATH,
        method: 'GET',
        timeout: timeoutMs,
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          let parseError = null;
          try {
            parsed = JSON.parse(raw);
          } catch (error) {
            parseError = error.message;
          }
          const evaluation = evaluateHealthResponse(service, res.statusCode ?? 0, parsed);
          resolveProbe({
            reachable: true,
            healthy: evaluation.healthy,
            statusCode: res.statusCode ?? 0,
            body: parsed,
            mismatches: parseError ? [...evaluation.mismatches, `invalid JSON: ${parseError}`] : evaluation.mismatches,
            error: evaluation.healthy ? null : evaluation.mismatches.join('; '),
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Health request timed out after ${timeoutMs}ms`));
    });

    req.on('error', error => {
      resolveProbe({
        reachable: false,
        healthy: false,
        statusCode: null,
        body: null,
        mismatches: [],
        error: error.message,
      });
    });

    req.end();
  });
}

export async function waitForHealth(
  service,
  { timeoutMs = service.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS, pollIntervalMs = DEFAULT_HEALTH_POLL_MS, probeFn = probeHealth } = {},
) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastProbe = null;
  let attempts = 0;

  while (true) {
    attempts += 1;
    const remaining = Math.max(100, deadline - Date.now());
    lastProbe = await probeFn(service, { timeoutMs: Math.min(3000, remaining) });
    if (lastProbe.healthy) {
      return {
        healthy: true,
        attempts,
        elapsedMs: Date.now() - startedAt,
        probe: lastProbe,
      };
    }
    if (Date.now() >= deadline) {
      return {
        healthy: false,
        attempts,
        elapsedMs: Date.now() - startedAt,
        probe: lastProbe,
      };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }
}

function extractGitArchive(repoDir, commitSha, targetDir) {
  return new Promise((resolveArchive, rejectArchive) => {
    const git = spawn('git', ['-C', repoDir, 'archive', '--format=tar', commitSha], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tar = spawn('tar', ['-xf', '-', '-C', targetDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const gitStderr = [];
    const tarStderr = [];
    let settled = false;
    let gitCode = null;
    let tarCode = null;

    const fail = error => {
      if (settled) return;
      settled = true;
      git.kill('SIGKILL');
      tar.kill('SIGKILL');
      rejectArchive(error);
    };

    const maybeFinish = () => {
      if (settled || gitCode === null || tarCode === null) return;
      if (gitCode !== 0) {
        settled = true;
        rejectArchive(
          new Error(`git archive failed (code ${gitCode}): ${Buffer.concat(gitStderr).toString('utf8').trim()}`),
        );
        return;
      }
      if (tarCode !== 0) {
        settled = true;
        rejectArchive(
          new Error(`tar extract failed (code ${tarCode}): ${Buffer.concat(tarStderr).toString('utf8').trim()}`),
        );
        return;
      }
      settled = true;
      resolveArchive();
    };

    git.stderr.on('data', chunk => gitStderr.push(chunk));
    tar.stderr.on('data', chunk => tarStderr.push(chunk));
    git.on('error', fail);
    tar.on('error', fail);
    tar.stdin.on('error', () => {
      // Broken pipe errors surface via tar exit status.
    });
    git.stdout.pipe(tar.stdin);

    git.on('close', code => {
      gitCode = code ?? 1;
      maybeFinish();
    });
    tar.on('close', code => {
      tarCode = code ?? 1;
      maybeFinish();
    });
  });
}

export async function resolveCommitSha(repoDir, commit = 'HEAD') {
  const { stdout } = await execFileAsync('git', ['-C', repoDir, 'rev-parse', '--verify', `${commit}^{commit}`]);
  const sha = stdout.trim();
  if (!COMMIT_SHA_RE.test(sha)) {
    throw new Error(`Resolved commit is not a valid 40-hex SHA: ${sha}`);
  }
  return sha;
}

export async function prepareRelease({
  repoDir,
  releasesDir,
  commitSha,
  skipBuild = false,
  reuseDist = null,
}) {
  const resolvedRepo = resolve(repoDir);
  const resolvedReleasesDir = resolve(releasesDir);
  mkdirSync(resolvedReleasesDir, { recursive: true });

  const releaseDir = join(resolvedReleasesDir, commitSha);
  if (existsSync(releaseDir)) {
    const validated = validateReleaseDirectory(releaseDir, { requireDist: true });
    return {
      commitSha,
      releaseDir,
      reused: true,
      distReused: false,
      buildId: validated.buildId,
    };
  }

  let validatedReuseDist = null;
  if (reuseDist) {
    validatedReuseDist = resolve(reuseDist);
    const manifestPath = join(validatedReuseDist, 'pocket-version.json');
    if (!existsSync(validatedReuseDist) || !statSync(validatedReuseDist).isDirectory()) {
      throw new Error(`--reuse-dist directory does not exist: ${validatedReuseDist}`);
    }
    if (!existsSync(manifestPath)) {
      throw new Error(`--reuse-dist is missing pocket-version.json: ${manifestPath}`);
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!isPlainObject(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim()) {
      throw new Error(`Invalid pocket-version.json in --reuse-dist: ${manifestPath}`);
    }
  }

  const stagingDir = join(
    resolvedReleasesDir,
    `.staging-${commitSha}-${process.pid}-${randomBytes(4).toString('hex')}`,
  );
  mkdirSync(stagingDir, { recursive: true });

  try {
    await extractGitArchive(resolvedRepo, commitSha, stagingDir);

    const repoNodeModules = join(resolvedRepo, 'node_modules');
    const stagingNodeModules = join(stagingDir, 'node_modules');
    if (existsSync(repoNodeModules) && !existsSync(stagingNodeModules)) {
      symlinkSync(repoNodeModules, stagingNodeModules, 'dir');
    }

    if (validatedReuseDist) {
      cpSync(validatedReuseDist, join(stagingDir, 'dist'), { recursive: true });
    } else if (!skipBuild) {
      await execFileAsync('npm', ['run', 'build'], {
        cwd: stagingDir,
        timeout: 10 * 60 * 1000,
      });
    }

    const validated = validateReleaseDirectory(stagingDir, { requireDist: true });

    try {
      renameSync(stagingDir, releaseDir);
    } catch (renameError) {
      if (existsSync(releaseDir)) {
        rmSync(stagingDir, { recursive: true, force: true });
        const concurrent = validateReleaseDirectory(releaseDir, { requireDist: true });
        return {
          commitSha,
          releaseDir,
          reused: true,
          distReused: false,
          buildId: concurrent.buildId,
        };
      }
      throw renameError;
    }

    return {
      commitSha,
      releaseDir,
      reused: false,
      distReused: Boolean(validatedReuseDist),
      buildId: validated.buildId,
    };
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

function listReleaseDirectories(releasesDir) {
  if (!existsSync(releasesDir)) return [];
  const entries = readdirSync(releasesDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(releasesDir, entry.name);
    const lstat = lstatSync(fullPath);
    if (!lstat.isDirectory()) continue;
    let buildId = null;
    try {
      const manifest = readBuildManifest(fullPath);
      buildId = manifest ? manifest.id : null;
    } catch {
      buildId = null;
    }
    results.push({
      name: entry.name,
      path: fullPath,
      canonicalPath: canonicalPath(fullPath),
      isCommitSha: COMMIT_SHA_RE.test(entry.name),
      mtimeMs: lstat.mtimeMs,
      hasServerEntry: existsSync(join(fullPath, 'server/index.mjs')),
      buildId,
    });
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return results;
}

function directorySizeBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        total += info.size;
      } else if (info.isDirectory()) {
        stack.push(fullPath);
      } else {
        total += info.size;
      }
    }
  }
  return total;
}

function readServiceDescriptorState(service, releasesDir) {
  if (!existsSync(service.serviceConfigPath)) {
    return {
      configExists: false,
      rawText: null,
      mode: 0o600,
      workingDirectory: null,
      currentCommit: null,
      buildId: null,
    };
  }
  const rawText = readFileSync(service.serviceConfigPath, 'utf8');
  const mode = readExistingMode(service.serviceConfigPath, 0o600);
  const parsed = JSON.parse(rawText);
  const workingDirectory =
    typeof parsed.working_directory === 'string' && parsed.working_directory.trim()
      ? resolve(parsed.working_directory)
      : null;
  const currentCommit = extractCommitFromWorkingDir(workingDirectory, releasesDir);
  let buildId = null;
  if (workingDirectory) {
    try {
      const manifest = readBuildManifest(workingDirectory);
      buildId = manifest ? manifest.id : null;
    } catch {
      buildId = null;
    }
  }
  return {
    configExists: true,
    rawText,
    mode,
    workingDirectory,
    currentCommit,
    buildId,
  };
}

export async function inspectStatus({ config, configPath = null, probeTimeoutMs = 3000, probeFn = probeHealth }) {
  const releases = listReleaseDirectories(config.releasesDir).map(
    ({ canonicalPath: _canon, ...item }) => item,
  );

  const services = [];
  for (const service of config.services) {
    const descriptor = readServiceDescriptorState(service, config.releasesDir);
    const health = await probeFn(service, { timeoutMs: probeTimeoutMs });
    services.push({
      id: service.id,
      name: service.name,
      port: service.port,
      serviceConfigPath: service.serviceConfigPath,
      configExists: descriptor.configExists,
      workingDirectory: descriptor.workingDirectory,
      currentCommit: descriptor.currentCommit,
      buildId: descriptor.buildId,
      expectedMachineId: service.expectedMachineId,
      expectedProvider: service.expectedProvider,
      health,
    });
  }

  return {
    ok: true,
    command: 'status',
    configPath,
    releasesDir: config.releasesDir,
    backupsDir: config.backupsDir,
    keepReleases: config.keepReleases,
    releases,
    services,
  };
}

async function switchSingleService({
  service,
  targetReleaseDir,
  releasesDir,
  backupsDir,
  performBackup,
  runRestart = defaultRunRestart,
  probeFn = probeHealth,
  pollIntervalMs = DEFAULT_HEALTH_POLL_MS,
}) {
  if (!existsSync(service.serviceConfigPath)) {
    return {
      ok: false,
      id: service.id,
      name: service.name,
      status: 'failed',
      previousReleaseDir: null,
      previousCommit: null,
      targetReleaseDir,
      backup: null,
      error: `Service config file not found for ${service.id}: ${service.serviceConfigPath}`,
      rollback: { attempted: false, ok: true },
    };
  }

  const originalText = readFileSync(service.serviceConfigPath, 'utf8');
  const originalMode = readExistingMode(service.serviceConfigPath, 0o600);
  const rewritten = rewriteServiceConfig(originalText, targetReleaseDir);
  const previousReleaseDir = rewritten.previousReleaseDir;
  const previousCommit = extractCommitFromWorkingDir(previousReleaseDir, releasesDir);

  let backup = null;
  if (performBackup) {
    try {
      backup = backupSqliteDatabase({
        dataDir: service.dataDir,
        backupsDir,
        serviceId: service.id,
        oldCommitShort: previousCommit ? previousCommit.slice(0, 12) : 'pre-release',
      });
    } catch (backupError) {
      return {
        ok: false,
        id: service.id,
        name: service.name,
        status: 'failed',
        previousReleaseDir,
        previousCommit,
        targetReleaseDir,
        backup: null,
        error: formatErrorDetails(backupError),
        rollback: { attempted: false, ok: true },
      };
    }
  }

  writeFileAtomic(service.serviceConfigPath, rewritten.updatedText, originalMode);

  const forwardCommand = resolveRestartCommand(service.restartCommand, {
    serviceConfigPath: service.serviceConfigPath,
    releaseDir: targetReleaseDir,
    serviceId: service.id,
    serviceName: service.name,
  });

  try {
    const restart = await runRestart(forwardCommand);
    const health = await waitForHealth(service, {
      timeoutMs: service.healthTimeoutMs,
      pollIntervalMs,
      probeFn,
    });
    if (!health.healthy) {
      throw new Error(
        `Health verification failed for ${service.id} on port ${service.port} after ${health.elapsedMs}ms: ${health.probe?.error || 'unhealthy'}`,
      );
    }
    return {
      ok: true,
      id: service.id,
      name: service.name,
      status: 'deployed',
      previousReleaseDir,
      previousCommit,
      targetReleaseDir,
      backup,
      restart,
      health,
    };
  } catch (switchError) {
    const rollbackReceipt = {
      attempted: true,
      configRestored: false,
      restartOk: false,
      health: null,
      ok: false,
      error: null,
    };

    try {
      writeFileAtomic(service.serviceConfigPath, originalText, originalMode);
      rollbackReceipt.configRestored = true;

      const rollbackCommand = resolveRestartCommand(service.restartCommand, {
        serviceConfigPath: service.serviceConfigPath,
        releaseDir: previousReleaseDir ?? '',
        serviceId: service.id,
        serviceName: service.name,
      });
      await runRestart(rollbackCommand);
      rollbackReceipt.restartOk = true;

      const rollbackHealth = await waitForHealth(service, {
        timeoutMs: service.healthTimeoutMs,
        pollIntervalMs,
        probeFn,
      });
      rollbackReceipt.health = rollbackHealth;
      rollbackReceipt.ok = rollbackHealth.healthy;
      if (!rollbackHealth.healthy) {
        rollbackReceipt.error = `Previous version health check failed: ${rollbackHealth.probe?.error || 'unhealthy'}`;
      }
    } catch (rollbackError) {
      rollbackReceipt.error = formatErrorDetails(rollbackError);
    }

    return {
      ok: false,
      id: service.id,
      name: service.name,
      status: rollbackReceipt.ok ? 'rolled_back' : 'rollback_failed',
      previousReleaseDir,
      previousCommit,
      targetReleaseDir,
      backup,
      error: formatErrorDetails(switchError),
      rollback: rollbackReceipt,
    };
  }
}

export async function deployRelease({
  config,
  configPath = null,
  commit = 'HEAD',
  serviceIds = null,
  repoDir = DEFAULT_REPO_ROOT,
  skipPrivacy = false,
  skipBuild = false,
  reuseDist = null,
  keep = null,
  dryRun = false,
  receiptPath = null,
  runRestart = defaultRunRestart,
  probeFn = probeHealth,
  pollIntervalMs = DEFAULT_HEALTH_POLL_MS,
}) {
  const selectedServices = selectServices(config, serviceIds);
  const keepCount = keep === null || keep === undefined ? null : parsePositiveInt(keep, '--keep', 2);
  const resolvedRepo = resolve(repoDir);
  const commitSha = await resolveCommitSha(resolvedRepo, commit);

  if (!skipPrivacy) {
    await execFileAsync('npm', ['run', 'privacy:check'], {
      cwd: resolvedRepo,
      timeout: 120000,
    });
  }

  const targetReleaseDir = join(config.releasesDir, commitSha);

  if (dryRun) {
    let releaseExists = false;
    let existingBuildId = null;
    if (existsSync(targetReleaseDir)) {
      const validated = validateReleaseDirectory(targetReleaseDir, { requireDist: true });
      releaseExists = true;
      existingBuildId = validated.buildId;
    }

    const plannedServices = selectedServices.map(service => {
      const descriptor = readServiceDescriptorState(service, config.releasesDir);
      const dbPath = service.dataDir ? join(service.dataDir, 'navigator.sqlite') : null;
      return {
        id: service.id,
        name: service.name,
        serviceConfigPath: service.serviceConfigPath,
        configExists: descriptor.configExists,
        previousReleaseDir: descriptor.workingDirectory,
        previousCommit: descriptor.currentCommit,
        targetReleaseDir,
        willBackupSqlite: Boolean(dbPath && existsSync(dbPath)),
        restartCommand: resolveRestartCommand(service.restartCommand, {
          serviceConfigPath: service.serviceConfigPath,
          releaseDir: targetReleaseDir,
          serviceId: service.id,
          serviceName: service.name,
        }),
      };
    });

    const prunePlan =
      keepCount !== null
        ? pruneReleases({
            config,
            keep: keepCount,
            protect: [commitSha],
            apply: false,
          })
        : null;

    const dryResult = {
      ok: true,
      command: 'deploy',
      dryRun: true,
      configPath,
      repoDir: resolvedRepo,
      commitSha,
      releaseDir: targetReleaseDir,
      releaseExists,
      buildId: existingBuildId,
      privacyChecked: !skipPrivacy,
      services: plannedServices,
      prunePlan,
    };
    const writtenReceipt = writeReceipt(receiptPath, dryResult);
    if (writtenReceipt) dryResult.receiptPath = writtenReceipt;
    return dryResult;
  }

  const release = await prepareRelease({
    repoDir: resolvedRepo,
    releasesDir: config.releasesDir,
    commitSha,
    skipBuild,
    reuseDist,
  });

  const serviceResults = [];
  let failedService = null;

  for (let i = 0; i < selectedServices.length; i += 1) {
    const service = selectedServices[i];
    if (failedService) {
      serviceResults.push({
        ok: false,
        id: service.id,
        name: service.name,
        status: 'skipped',
        reason: `Aborted after failure in service ${failedService.id}`,
      });
      continue;
    }

    const outcome = await switchSingleService({
      service,
      targetReleaseDir: release.releaseDir,
      releasesDir: config.releasesDir,
      backupsDir: config.backupsDir,
      performBackup: true,
      runRestart,
      probeFn,
      pollIntervalMs,
    });
    serviceResults.push(outcome);
    if (!outcome.ok) {
      failedService = outcome;
    }
  }

  if (failedService) {
    const failedReceipt = {
      ok: false,
      command: 'deploy',
      dryRun: false,
      configPath,
      repoDir: resolvedRepo,
      commitSha: release.commitSha,
      releaseDir: release.releaseDir,
      buildId: release.buildId,
      reusedRelease: release.reused,
      privacyChecked: !skipPrivacy,
      error: failedService.error,
      failedServiceId: failedService.id,
      services: serviceResults,
      prune: null,
    };
    const writtenReceipt = writeReceipt(receiptPath, failedReceipt);
    if (writtenReceipt) failedReceipt.receiptPath = writtenReceipt;
    return failedReceipt;
  }

  let pruneResult = null;
  if (keepCount !== null) {
    pruneResult = pruneReleases({
      config,
      keep: keepCount,
      apply: true,
    });
  }

  const result = {
    ok: true,
    command: 'deploy',
    dryRun: false,
    configPath,
    repoDir: resolvedRepo,
    commitSha: release.commitSha,
    releaseDir: release.releaseDir,
    buildId: release.buildId,
    reusedRelease: release.reused,
    distReused: release.distReused,
    privacyChecked: !skipPrivacy,
    services: serviceResults,
    prune: pruneResult,
  };
  const writtenReceipt = writeReceipt(receiptPath, result);
  if (writtenReceipt) result.receiptPath = writtenReceipt;
  return result;
}

function resolveRollbackTarget(releasesDir, targetRef) {
  if (typeof targetRef !== 'string' || !targetRef.trim()) {
    throw new Error('--to <shaOrDir> is required');
  }
  const trimmed = targetRef.trim();
  if (isAbsolute(trimmed)) {
    const resolved = resolve(trimmed);
    const validated = validateReleaseDirectory(resolved, { requireDist: false });
    return {
      targetReleaseDir: resolved,
      targetCommit: extractCommitFromWorkingDir(resolved, releasesDir),
      buildId: validated.buildId,
    };
  }

  const direct = join(releasesDir, trimmed);
  if (existsSync(direct)) {
    const validated = validateReleaseDirectory(direct, { requireDist: false });
    return {
      targetReleaseDir: direct,
      targetCommit: basename(direct),
      buildId: validated.buildId,
    };
  }

  if (/^[0-9a-f]{7,39}$/i.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    const matches = listReleaseDirectories(releasesDir).filter(item =>
      item.name.toLowerCase().startsWith(lower),
    );
    if (matches.length === 1) {
      const validated = validateReleaseDirectory(matches[0].path, { requireDist: false });
      return {
        targetReleaseDir: matches[0].path,
        targetCommit: matches[0].name,
        buildId: validated.buildId,
      };
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous release prefix "${trimmed}": matches ${matches.map(m => m.name).join(', ')}`);
    }
  }

  throw new Error(`Target release not found: ${trimmed}`);
}

export async function rollbackRelease({
  config,
  configPath = null,
  to,
  serviceIds = null,
  receiptPath = null,
  runRestart = defaultRunRestart,
  probeFn = probeHealth,
  pollIntervalMs = DEFAULT_HEALTH_POLL_MS,
}) {
  const selectedServices = selectServices(config, serviceIds);
  const target = resolveRollbackTarget(config.releasesDir, to);

  const serviceResults = [];
  let failedService = null;

  for (const service of selectedServices) {
    if (failedService) {
      serviceResults.push({
        ok: false,
        id: service.id,
        name: service.name,
        status: 'skipped',
        reason: `Aborted after failure in service ${failedService.id}`,
      });
      continue;
    }

    const outcome = await switchSingleService({
      service,
      targetReleaseDir: target.targetReleaseDir,
      releasesDir: config.releasesDir,
      backupsDir: config.backupsDir,
      performBackup: false,
      runRestart,
      probeFn,
      pollIntervalMs,
    });
    if (outcome.ok) {
      outcome.status = 'rolled_back';
    }
    serviceResults.push(outcome);
    if (!outcome.ok) {
      failedService = outcome;
    }
  }

  const result = {
    ok: !failedService,
    command: 'rollback',
    configPath,
    targetReleaseDir: target.targetReleaseDir,
    targetCommit: target.targetCommit,
    buildId: target.buildId,
    ...(failedService ? { error: failedService.error, failedServiceId: failedService.id } : {}),
    services: serviceResults,
  };
  const writtenReceipt = writeReceipt(receiptPath, result);
  if (writtenReceipt) result.receiptPath = writtenReceipt;
  return result;
}

function makeWritableForRemoval(dirPath) {
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let info;
    try {
      info = lstatSync(current);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    if ((info.mode & 0o700) !== 0o700) {
      chmodSync(current, (info.mode & 0o777) | 0o700);
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(join(current, entry.name));
      }
    }
  }
}

export function pruneReleases({
  config,
  configPath = null,
  keep = config.keepReleases,
  protect = [],
  apply = false,
}) {
  const keepCount = parsePositiveInt(keep, '--keep', 2);
  const dirs = listReleaseDirectories(config.releasesDir);

  const activeCanonPaths = new Map();
  for (const service of config.services) {
    const descriptor = readServiceDescriptorState(service, config.releasesDir);
    if (descriptor.workingDirectory) {
      const canon = canonicalPath(descriptor.workingDirectory);
      if (!activeCanonPaths.has(canon)) activeCanonPaths.set(canon, []);
      activeCanonPaths.get(canon).push(service.id);
    }
  }

  const explicitProtectCanon = new Set();
  const explicitProtectNames = new Set();
  for (const rawItem of protect) {
    if (typeof rawItem !== 'string' || !rawItem.trim()) continue;
    const item = rawItem.trim();
    if (isAbsolute(item)) {
      explicitProtectCanon.add(canonicalPath(item));
    } else {
      explicitProtectNames.add(item);
      explicitProtectCanon.add(canonicalPath(join(config.releasesDir, item)));
    }
  }

  const newestSet = new Set(dirs.slice(0, keepCount).map(item => item.canonicalPath));

  const kept = [];
  const candidates = [];

  for (const dir of dirs) {
    const reasons = [];
    const activeServices = activeCanonPaths.get(dir.canonicalPath);
    if (activeServices && activeServices.length > 0) {
      reasons.push(`active:${activeServices.join(',')}`);
    }
    if (newestSet.has(dir.canonicalPath)) {
      reasons.push('newest');
    }
    if (
      explicitProtectCanon.has(dir.canonicalPath) ||
      explicitProtectNames.has(dir.name) ||
      [...explicitProtectNames].some(
        prefix => /^[0-9a-f]{7,39}$/i.test(prefix) && dir.name.toLowerCase().startsWith(prefix.toLowerCase()),
      )
    ) {
      reasons.push('protected');
    }

    if (reasons.length > 0) {
      kept.push({
        name: dir.name,
        path: dir.path,
        isCommitSha: dir.isCommitSha,
        mtimeMs: dir.mtimeMs,
        reasons,
      });
    } else {
      const bytes = directorySizeBytes(dir.path);
      candidates.push({
        name: dir.name,
        path: dir.path,
        isCommitSha: dir.isCommitSha,
        mtimeMs: dir.mtimeMs,
        bytes,
      });
    }
  }

  const reclaimedBytes = candidates.reduce((sum, item) => sum + item.bytes, 0);
  const removed = [];

  if (apply) {
    const canonReleasesDir = canonicalPath(config.releasesDir);
    for (const candidate of candidates) {
      const canonCandidate = canonicalPath(candidate.path);
      if (dirname(canonCandidate) !== canonReleasesDir) {
        throw new Error(`Refusing to remove path outside releasesDir: ${candidate.path}`);
      }
      makeWritableForRemoval(candidate.path);
      rmSync(candidate.path, { recursive: true, force: true });
      removed.push(candidate);
    }
  }

  return {
    ok: true,
    command: 'prune',
    configPath,
    releasesDir: config.releasesDir,
    applied: Boolean(apply),
    keep: keepCount,
    kept,
    candidates,
    ...(apply ? { removed } : {}),
    reclaimedBytes,
  };
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    return { command: 'help', options: {} };
  }
  const command = argv[0];
  if (!['status', 'deploy', 'rollback', 'prune'].includes(command)) {
    throw new Error(`Unknown subcommand "${command}". Use status, deploy, rollback, or prune.`);
  }

  const options = {
    config: null,
    commit: 'HEAD',
    services: null,
    repo: DEFAULT_REPO_ROOT,
    skipPrivacy: false,
    skipBuild: false,
    reuseDist: null,
    keep: null,
    dryRun: false,
    receipt: null,
    to: null,
    apply: false,
    protect: [],
  };

  const booleanFlags = new Set(['--skip-privacy', '--skip-build', '--dry-run', '--apply', '--help', '-h']);
  const allowedByCommand = {
    status: new Set(['--config']),
    deploy: new Set([
      '--config',
      '--commit',
      '--services',
      '--repo',
      '--skip-privacy',
      '--skip-build',
      '--reuse-dist',
      '--keep',
      '--dry-run',
      '--receipt',
    ]),
    rollback: new Set(['--config', '--to', '--services', '--receipt']),
    prune: new Set(['--config', '--keep', '--protect', '--apply']),
  };

  const allowed = allowedByCommand[command];

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      return { command: 'help', options: {} };
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    let flag = token;
    let inlineValue = null;
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    if (!allowed.has(flag)) {
      throw new Error(`Unsupported option ${flag} for "${command}"`);
    }

    if (booleanFlags.has(flag)) {
      if (inlineValue !== null) {
        throw new Error(`Flag ${flag} does not accept a value`);
      }
      if (flag === '--skip-privacy') options.skipPrivacy = true;
      else if (flag === '--skip-build') options.skipBuild = true;
      else if (flag === '--dry-run') options.dryRun = true;
      else if (flag === '--apply') options.apply = true;
      continue;
    }

    let value = inlineValue;
    if (value === null) {
      if (i + 1 >= argv.length) {
        throw new Error(`Option ${flag} requires a value`);
      }
      value = argv[++i];
    }

    if (flag === '--config') options.config = value;
    else if (flag === '--commit') options.commit = value;
    else if (flag === '--services') {
      const parsed = value
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
      if (parsed.length === 0) throw new Error('--services requires at least one service id');
      options.services = options.services ? [...options.services, ...parsed] : parsed;
    } else if (flag === '--repo') options.repo = value;
    else if (flag === '--reuse-dist') options.reuseDist = value;
    else if (flag === '--keep') options.keep = parsePositiveInt(value, '--keep', 2);
    else if (flag === '--receipt') options.receipt = value;
    else if (flag === '--to') options.to = value;
    else if (flag === '--protect') options.protect.push(value);
  }

  if (!options.config) {
    throw new Error(`--config <path> is required for "${command}"`);
  }
  if (command === 'rollback' && !options.to) {
    throw new Error('--to <shaOrDir> is required for "rollback"');
  }

  return { command, options };
}

function usageText() {
  return [
    'Usage:',
    '  node bin/release-local.mjs status   --config <path>',
    '  node bin/release-local.mjs deploy   --config <path> [--commit HEAD] [--services id1,id2] [--repo <dir>] [--skip-privacy] [--skip-build] [--reuse-dist <dir>] [--keep <n>] [--dry-run] [--receipt <path>]',
    '  node bin/release-local.mjs rollback --config <path> --to <shaOrDir> [--services id1,id2] [--receipt <path>]',
    '  node bin/release-local.mjs prune    --config <path> [--keep <n>] [--protect <sha>]... [--apply]',
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.command === 'help') {
    return { ok: true, help: usageText() };
  }

  const { configPath, config } = loadConfig(parsed.options.config);

  if (parsed.command === 'status') {
    return inspectStatus({ config, configPath });
  }
  if (parsed.command === 'deploy') {
    return deployRelease({
      config,
      configPath,
      commit: parsed.options.commit,
      serviceIds: parsed.options.services,
      repoDir: parsed.options.repo,
      skipPrivacy: parsed.options.skipPrivacy,
      skipBuild: parsed.options.skipBuild,
      reuseDist: parsed.options.reuseDist,
      keep: parsed.options.keep,
      dryRun: parsed.options.dryRun,
      receiptPath: parsed.options.receipt,
    });
  }
  if (parsed.command === 'rollback') {
    return rollbackRelease({
      config,
      configPath,
      to: parsed.options.to,
      serviceIds: parsed.options.services,
      receiptPath: parsed.options.receipt,
    });
  }
  if (parsed.command === 'prune') {
    return pruneReleases({
      config,
      configPath,
      keep: parsed.options.keep ?? config.keepReleases,
      protect: parsed.options.protect,
      apply: parsed.options.apply,
    });
  }
  throw new Error(`Unsupported command: ${parsed.command}`);
}

if (isMain(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then(result => {
      if (result.help) {
        console.log(result.help);
        return;
      }
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) {
        process.exitCode = 1;
      }
    })
    .catch(error => {
      console.error(JSON.stringify({ ok: false, error: formatErrorDetails(error) }, null, 2));
      process.exitCode = 1;
    });
}
