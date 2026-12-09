#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { isMain } from './is-main.mjs';
import { archiveRelayPackage, packageRelay } from './package-relay.mjs';
import { readPublicBuildAssetPolicy } from './prepare-pages.mjs';
import { readUsageAnalyticsConfig } from './usage-analytics-config.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SERVICE_NAME_RE = /^[A-Za-z0-9@._-]{1,128}$/;
const SERVICE_USER_RE = /^[a-z_][a-z0-9_-]{0,63}$/;
const SAFE_SSH_TOKEN_RE = /^[^\s\0\r\n][^\s\0\r\n]{0,254}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const VERIFY_PUBLIC_SCRIPT = fileURLToPath(new URL('./verify-public.mjs', import.meta.url));

function assertSafePosixAbsPath(value, label) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const parts = value.split('/');
  if (parts.some(part => part === '..')) {
    throw new Error(`${label} must not contain parent traversal segments`);
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}

function normalizeEnvMap(raw, label) {
  if (raw === undefined || raw === null) return Object.freeze({});
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const env = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || /[\0]/.test(value)) {
      throw new Error(`${label} contains an invalid environment entry: ${key}`);
    }
    env[key] = value;
  }
  return Object.freeze(env);
}

function normalizeMachineSpec(entry, label) {
  if (typeof entry === 'string') {
    if (!MACHINE_ID_RE.test(entry)) throw new Error(`${label} contains an invalid machine id`);
    return Object.freeze({ id: entry, provider: null });
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${label} entries must be machine ids or objects`);
  }
  if (typeof entry.id !== 'string' || !MACHINE_ID_RE.test(entry.id)) {
    throw new Error(`${label} entry has an invalid machine id`);
  }
  let provider = null;
  if (entry.provider !== undefined && entry.provider !== null) {
    if (typeof entry.provider !== 'string' || !PROVIDER_RE.test(entry.provider)) {
      throw new Error(`${label} entry has an invalid provider`);
    }
    provider = entry.provider;
  }
  return Object.freeze({ id: entry.id, provider });
}

export function normalizeDeployConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Deploy config must be a JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error('Deploy config requires schemaVersion: 1');
  }
  if (typeof raw.publicOrigin !== 'string') {
    throw new Error('Deploy config requires publicOrigin');
  }
  let originUrl;
  try {
    originUrl = new URL(raw.publicOrigin);
  } catch {
    throw new Error('Deploy config publicOrigin must be a valid URL');
  }
  if (
    originUrl.username ||
    originUrl.password ||
    originUrl.pathname !== '/' ||
    originUrl.search ||
    originUrl.hash ||
    !(originUrl.protocol === 'https:' || (originUrl.protocol === 'http:' && LOOPBACK_HOSTS.has(originUrl.hostname)))
  ) {
    throw new Error('Deploy config publicOrigin must be a credential-free HTTPS origin (or loopback HTTP)');
  }

  const remoteIn = raw.remote ?? {};
  if (typeof remoteIn !== 'object' || Array.isArray(remoteIn)) {
    throw new Error('Deploy config remote section must be an object');
  }
  const baseDir = assertSafePosixAbsPath(remoteIn.baseDir ?? '/opt/pocket-relay', 'remote.baseDir');
  const serviceName = remoteIn.serviceName ?? 'pocket-relay.service';
  if (typeof serviceName !== 'string' || !SERVICE_NAME_RE.test(serviceName)) {
    throw new Error('remote.serviceName is invalid');
  }
  const serviceUser = remoteIn.serviceUser ?? 'pocket-relay';
  if (typeof serviceUser !== 'string' || !SERVICE_USER_RE.test(serviceUser)) {
    throw new Error('remote.serviceUser is invalid');
  }
  const nodeBinary = assertSafePosixAbsPath(
    remoteIn.nodeBinary ?? `${baseDir}/runtime/node-v26/bin/node`,
    'remote.nodeBinary',
  );
  const loopbackPort = remoteIn.loopbackPort ?? 8086;
  if (!Number.isInteger(loopbackPort) || loopbackPort < 1024 || loopbackPort > 65535) {
    throw new Error('remote.loopbackPort must be an integer between 1024 and 65535');
  }
  const keepReleases = remoteIn.keepReleases ?? 5;
  if (!Number.isInteger(keepReleases) || keepReleases < 1 || keepReleases > 100) {
    throw new Error('remote.keepReleases must be an integer between 1 and 100');
  }
  const mode = remoteIn.mode ?? 'direct';
  if (mode !== 'direct' && mode !== 'helper') {
    throw new Error('remote.mode must be "direct" or "helper"');
  }
  const configPath = assertSafePosixAbsPath(
    remoteIn.configPath ?? posix.join(baseDir, 'config', 'gateway.json'),
    'remote.configPath',
  );
  const defaultHelper = ['sudo', '-n', posix.join(baseDir, 'bin', 'pocket-relay-deploy')];
  const helperCommandRaw = remoteIn.helperCommand ?? defaultHelper;
  if (
    !Array.isArray(helperCommandRaw) ||
    helperCommandRaw.length === 0 ||
    helperCommandRaw.some(part => typeof part !== 'string' || !part.length || /[\0\r\n]/.test(part))
  ) {
    throw new Error('remote.helperCommand must be a non-empty array of strings');
  }

  const transportIn = raw.transport;
  if (!transportIn || typeof transportIn !== 'object' || Array.isArray(transportIn)) {
    throw new Error('Deploy config requires transport object');
  }
  const transportType = transportIn.type;
  if (transportType !== 'ssh' && transportType !== 'local') {
    throw new Error('transport.type must be "ssh" or "local"');
  }
  let transport;
  if (transportType === 'ssh') {
    if (
      typeof transportIn.host !== 'string' ||
      !SAFE_SSH_TOKEN_RE.test(transportIn.host) ||
      transportIn.host.startsWith('-')
    ) {
      throw new Error('transport.host is invalid');
    }
    if (
      typeof transportIn.user !== 'string' ||
      !SAFE_SSH_TOKEN_RE.test(transportIn.user) ||
      transportIn.user.startsWith('-')
    ) {
      throw new Error('transport.user is invalid');
    }
    const port = transportIn.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('transport.port must be an integer between 1 and 65535');
    }
    const identityFile =
      transportIn.identityFile !== undefined && transportIn.identityFile !== null && transportIn.identityFile !== ''
        ? assertSafePosixAbsPath(transportIn.identityFile, 'transport.identityFile')
        : null;
    const askpass =
      transportIn.askpass !== undefined && transportIn.askpass !== null && transportIn.askpass !== ''
        ? assertSafePosixAbsPath(transportIn.askpass, 'transport.askpass')
        : null;
    transport = Object.freeze({
      type: 'ssh',
      host: transportIn.host,
      port,
      user: transportIn.user,
      identityFile,
      askpass,
      env: normalizeEnvMap(transportIn.env, 'transport.env'),
    });
  } else {
    transport = Object.freeze({
      type: 'local',
      env: normalizeEnvMap(transportIn.env, 'transport.env'),
    });
  }

  const verifyIn = raw.verify ?? {};
  if (typeof verifyIn !== 'object' || Array.isArray(verifyIn)) {
    throw new Error('Deploy config verify section must be an object');
  }
  const requireMachinesRaw = verifyIn.requireMachines ?? [];
  const optionalMachinesRaw = verifyIn.optionalMachines ?? [];
  if (!Array.isArray(requireMachinesRaw) || !Array.isArray(optionalMachinesRaw)) {
    throw new Error('verify.requireMachines and verify.optionalMachines must be arrays');
  }
  const requireMachines = Object.freeze(requireMachinesRaw.map(entry => normalizeMachineSpec(entry, 'verify.requireMachines')));
  const optionalMachines = Object.freeze(optionalMachinesRaw.map(entry => normalizeMachineSpec(entry, 'verify.optionalMachines')));
  const seenMachines = new Set();
  for (const m of [...requireMachines, ...optionalMachines]) {
    if (seenMachines.has(m.id)) {
      throw new Error(`Duplicate machine id in verify config: ${m.id}`);
    }
    seenMachines.add(m.id);
  }

  return Object.freeze({
    schemaVersion: 1,
    publicOrigin: originUrl.origin,
    publicHost: originUrl.host,
    remote: Object.freeze({
      baseDir,
      serviceName,
      serviceUser,
      nodeBinary,
      loopbackPort,
      keepReleases,
      mode,
      configPath,
      helperCommand: Object.freeze([...helperCommandRaw]),
    }),
    transport,
    verify: Object.freeze({
      requireMachines,
      optionalMachines,
    }),
  });
}

export function readDeployConfig(configPath) {
  if (typeof configPath !== 'string' || !configPath.length || /[\0\r\n]/.test(configPath)) {
    throw new Error('Config path is required');
  }
  const resolved = resolve(configPath);
  const bytes = readFileSync(resolved);
  if (bytes.length > 128 * 1024) {
    throw new Error('Deploy config file is too large');
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`Invalid JSON in deploy config (${resolved})`);
  }
  return normalizeDeployConfig(parsed);
}

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

export function buildSshArgs(transport, remoteCommand, { platform = process.platform } = {}) {
  if (!transport || transport.type !== 'ssh') {
    throw new Error('buildSshArgs requires an ssh transport config');
  }
  const useAskpass = Boolean(transport.askpass && platform === 'darwin');
  const args = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'PreferredAuthentications=publickey',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=10',
    '-o', useAskpass ? 'BatchMode=no' : 'BatchMode=yes',
    '-p', String(transport.port),
  ];
  if (transport.identityFile) {
    args.push('-i', transport.identityFile);
  }
  args.push(`${transport.user}@${transport.host}`, remoteCommand);

  const envOverrides = { ...transport.env };
  if (useAskpass) {
    envOverrides.SSH_ASKPASS = transport.askpass;
    envOverrides.SSH_ASKPASS_REQUIRE = 'force';
    envOverrides.DISPLAY = envOverrides.DISPLAY || 'pocket-deploy-keychain';
  }
  return { args, envOverrides };
}

function runSpawn(bin, args, { stdin = null, env = process.env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));
    child.stdin.on('error', () => {
      // Ignore EPIPE when remote exits early; process close status carries the error.
    });

    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`Failed to execute ${bin}: ${error.message}`));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        rejectPromise(new Error(`Command timed out after ${timeoutMs}ms`));
        return;
      }
      resolvePromise({ code: code ?? (signal ? 1 : 0), signal, stdout, stderr });
    });

    if (stdin !== null && stdin !== undefined) {
      const parts = Array.isArray(stdin) ? stdin : [stdin];
      let index = 0;
      const writeNext = () => {
        while (index < parts.length) {
          const chunk = parts[index++];
          if (!child.stdin.write(chunk)) {
            child.stdin.once('drain', writeNext);
            return;
          }
        }
        child.stdin.end();
      };
      writeNext();
    } else {
      child.stdin.end();
    }
  });
}

export function createTransport(config, customExec = null) {
  if (typeof customExec === 'function') {
    return { exec: customExec };
  }
  const { transport } = config;
  return {
    async exec({ command = null, argv = null, stdin = null, timeoutMs = 120_000 }) {
      if (transport.type === 'local') {
        const env = { ...process.env, ...transport.env };
        if (argv) {
          return runSpawn(argv[0], argv.slice(1), { stdin, env, timeoutMs });
        }
        return runSpawn('sh', ['-c', command], { stdin, env, timeoutMs });
      }
      const remoteCmd = argv ? argv.map(shellQuote).join(' ') : command;
      const { args, envOverrides } = buildSshArgs(transport, remoteCmd);
      const env = { ...process.env, ...envOverrides };
      return runSpawn('ssh', args, { stdin, env, timeoutMs });
    },
  };
}

function walkManifestFiles(packageDir) {
  const entries = [];
  const walk = folder => {
    for (const item of readdirSync(folder)) {
      const full = resolve(folder, item);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error(`Relay package contains unexpected symlink: ${relative(packageDir, full)}`);
      }
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        const rel = relative(packageDir, full).split('\\').join('/');
        entries.push([rel, full]);
      } else {
        throw new Error(`Relay package contains non-regular file: ${relative(packageDir, full)}`);
      }
    }
  };
  walk(packageDir);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const files = {};
  for (const [rel, full] of entries) {
    files[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return files;
}

export function prepareRelease({ dist = 'dist', outDir = null } = {}) {
  const resolvedDist = resolve(dist);
  readPublicBuildAssetPolicy(resolvedDist);
  const versionManifest = JSON.parse(readFileSync(join(resolvedDist, 'pocket-version.json'), 'utf8'));
  const buildId = versionManifest?.id;
  if (typeof buildId !== 'string' || !SHA256_RE.test(buildId)) {
    throw new Error('Invalid pocket-version.json build id');
  }
  let targetDir;
  let ownedTemp = false;
  if (outDir) {
    targetDir = resolve(outDir);
    if (existsSync(targetDir)) {
      const stat = lstatSync(targetDir);
      if (!stat.isDirectory() || readdirSync(targetDir).length > 0) {
        throw new Error('prepare --out-dir must not exist or must be an empty directory');
      }
    } else {
      mkdirSync(targetDir, { recursive: true });
    }
  } else {
    targetDir = mkdtempSync(join(tmpdir(), 'pocket-relay-prepare-'));
    ownedTemp = true;
  }

  const packageDir = join(targetDir, 'package');
  const archivePath = join(targetDir, 'relay.tar.gz');
  const releaseJsonPath = join(targetDir, 'release.json');

  try {
    packageRelay({ directory: packageDir, dist: resolvedDist });
    const archived = archiveRelayPackage(packageDir, archivePath);
    const files = walkManifestFiles(packageDir);
    const fileCount = Object.keys(files).length;
    if (fileCount !== archived.fileCount) {
      throw new Error(`Manifest file count (${fileCount}) does not match archive count (${archived.fileCount})`);
    }
    const archiveSize = statSync(archivePath).size;
    const release = {
      schemaVersion: 1,
      buildId,
      archiveSha256: archived.sha256,
      archivePath,
      archiveSize,
      fileCount,
      outDir: targetDir,
      packageDir,
      files,
    };
    writeFileSync(releaseJsonPath, JSON.stringify(release, null, 2) + '\n');
    return {
      ...release,
      releaseJsonPath,
      ownedTemp,
    };
  } catch (error) {
    if (ownedTemp) {
      rmSync(targetDir, { recursive: true, force: true });
    }
    throw error;
  }
}

export function renderHelperScript(config, { directPayload = null } = {}) {
  const cfg = config ? normalizeDeployConfig(config) : normalizeDeployConfig({
    schemaVersion: 1,
    publicOrigin: 'https://pocket.example.com',
    transport: { type: 'local' },
  });

  const defaults = {
    baseDir: cfg.remote.baseDir,
    serviceName: cfg.remote.serviceName,
    serviceUser: cfg.remote.serviceUser,
    nodeBinary: cfg.remote.nodeBinary,
    loopbackPort: cfg.remote.loopbackPort,
    publicHost: cfg.publicHost,
    keepReleases: cfg.remote.keepReleases,
    configPath: cfg.remote.configPath,
  };

  const directInvocation = directPayload
    ? `\n_DIRECT_PAYLOAD = json.loads(${JSON.stringify(JSON.stringify(directPayload))})\n\nif __name__ == "__main__":\n    _run_direct(_DIRECT_PAYLOAD)\n`
    : `\nif __name__ == "__main__":\n    sys.exit(_cli_main())\n`;

  return `#!/usr/bin/env python3
"""Pocket self-hosted Relay deploy helper (standard library only).

Auditable atomic release apply and rollback helper. Supports:
  - apply --sha <sha256> --build <buildId> [--keep <n>] [--force-restart] [--archive <path>] [--manifest <path>]
  - rollback [--to <releaseSha>] [--force-restart]
"""

import argparse
import hashlib
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULTS = json.loads(${JSON.stringify(JSON.stringify(defaults))})

SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
ALLOWED_TOP_LEVEL = {"bin", "relay", "shared", "public", "package.json"}
MAX_HEADER_BYTES = 4 * 1024 * 1024


def _env_float(name, default):
    raw = os.environ.get(name)
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val > 0 else default
    except ValueError:
        return default


def _find_bin(name, fallbacks=()):
    found = shutil.which(name)
    if found:
        return found
    for candidate in fallbacks:
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return name


def _validate_sha(value, label):
    if not isinstance(value, str) or not SHA256_RE.match(value):
        raise ValueError(f"Invalid {label}: expected 64 lowercase hex characters")
    return value


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _validate_manifest(manifest):
    if manifest is None:
        return None
    if not isinstance(manifest, dict) or not manifest:
        raise ValueError("Manifest files map must be a non-empty object")
    cleaned = {}
    for rel, digest in manifest.items():
        if not isinstance(rel, str) or not rel or rel.startswith("/") or "\\\\" in rel:
            raise ValueError(f"Invalid manifest path: {rel!r}")
        parts = rel.split("/")
        if any(p in ("", ".", "..") or p.startswith("._") or p == "__MACOSX" for p in parts):
            raise ValueError(f"Unsafe manifest path: {rel!r}")
        if parts[0] not in ALLOWED_TOP_LEVEL:
            raise ValueError(f"Disallowed manifest top-level path: {rel!r}")
        cleaned[rel] = _validate_sha(digest, f"manifest hash for {rel}")
    return cleaned


def _normalize_tar_member(raw_name):
    if not raw_name or "\\x00" in raw_name or "\\\\" in raw_name:
        raise ValueError(f"Unsafe tar member path: {raw_name!r}")
    if any(ord(ch) < 32 for ch in raw_name):
        raise ValueError(f"Control character in tar member path: {raw_name!r}")
    if raw_name.startswith("/"):
        raise ValueError(f"Absolute tar member path rejected: {raw_name!r}")
    trimmed = raw_name
    while trimmed.startswith("./"):
        trimmed = trimmed[2:]
    if trimmed in ("", "."):
        return "."
    parts = [p for p in trimmed.split("/") if p != ""]
    if any(p in (".", "..") or p.startswith("._") or p == "__MACOSX" for p in parts):
        raise ValueError(f"Unsafe tar member segment: {raw_name!r}")
    if parts[0] not in ALLOWED_TOP_LEVEL:
        raise ValueError(f"Unexpected tar member top-level entry: {raw_name!r}")
    return posixpath.join(*parts)


def _extract_verified_tar(archive_path, staging_dir, manifest_files):
    staging_real = os.path.realpath(staging_dir)
    extracted = {}
    os.chmod(staging_dir, 0o755)
    with tarfile.open(archive_path, "r:gz") as tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo():
                raise ValueError(f"Unsupported tar member type rejected: {member.name!r}")
            if not (member.isfile() or member.isdir()):
                raise ValueError(f"Non-regular tar member rejected: {member.name!r}")
            rel = _normalize_tar_member(member.name)
            if rel == ".":
                if not member.isdir():
                    raise ValueError("Root tar member must be a directory")
                continue
            dest = os.path.join(staging_real, *rel.split("/"))
            dest_parent = os.path.realpath(os.path.dirname(dest))
            if dest_parent != staging_real and not dest_parent.startswith(staging_real + os.sep):
                raise ValueError(f"Tar member escapes staging directory: {rel!r}")
            if member.isdir():
                os.makedirs(dest, mode=0o755, exist_ok=True)
                os.chmod(dest, 0o755)
                continue
            if rel in extracted:
                raise ValueError(f"Duplicate tar member rejected: {rel!r}")
            if manifest_files is not None and rel not in manifest_files:
                raise ValueError(f"Unexpected file not in manifest: {rel!r}")
            os.makedirs(os.path.dirname(dest), mode=0o755, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                raise ValueError(f"Unable to read tar member: {rel!r}")
            h = hashlib.sha256()
            with open(dest, "wb") as out:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
                    out.write(chunk)
            digest = h.hexdigest()
            if manifest_files is not None and digest != manifest_files[rel]:
                raise ValueError(f"File SHA256 mismatch for {rel}: expected {manifest_files[rel]}, got {digest}")
            os.chmod(dest, 0o644)
            extracted[rel] = digest

    # Enforce 0755 on all directories and 0644 on all files inside staging
    for root_dir, dirs, files in os.walk(staging_real):
        os.chmod(root_dir, 0o755)
        for d in dirs:
            os.chmod(os.path.join(root_dir, d), 0o755)
        for f in files:
            os.chmod(os.path.join(root_dir, f), 0o644)

    if manifest_files is not None:
        missing = sorted(set(manifest_files.keys()) - set(extracted.keys()))
        if missing:
            raise ValueError(f"Archive missing manifest files: {missing[:5]}")
    if not extracted:
        raise ValueError("Archive extracted zero files")
    return extracted


def _runtime_code_hashes(release_dir):
    hashes = {}
    root = Path(release_dir)
    if not root.is_dir():
        return None
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir == "public" or rel_dir.startswith("public" + os.sep):
            dirnames[:] = []
            continue
        if rel_dir == ".":
            dirnames[:] = [d for d in dirnames if d != "public"]
        for fname in filenames:
            full = os.path.join(dirpath, fname)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            hashes[rel] = _sha256_file(full)
    return hashes


def _read_build_id(release_dir):
    version_path = Path(release_dir) / "public" / "pocket-version.json"
    with open(version_path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    return _validate_sha(data.get("id"), "pocket-version.json id")


def _atomic_symlink(target_path, link_path):
    parent = Path(link_path).parent
    tmp_link = parent / f".current.next.{os.getpid()}.{int(time.time() * 1000000)}"
    if tmp_link.exists() or tmp_link.is_symlink():
        tmp_link.unlink()
    os.symlink(str(target_path), str(tmp_link))
    try:
        os.replace(str(tmp_link), str(link_path))
    except Exception:
        if tmp_link.is_symlink() or tmp_link.exists():
            tmp_link.unlink()
        raise


def _validate_release(release_dir, expected_build_id, settings):
    config_path = Path(settings["configPath"])
    with open(config_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    val_dir = tempfile.mkdtemp(prefix="pocket-relay-validate-")
    try:
        os.chmod(val_dir, 0o755)
        val_cfg_path = os.path.join(val_dir, "gateway.json")
        val_cfg = dict(cfg)
        val_cfg["dist"] = str(Path(release_dir) / "public")
        with open(val_cfg_path, "w", encoding="utf-8") as fh:
            json.dump(val_cfg, fh)
        os.chmod(val_cfg_path, 0o644)

        runuser_bin = _find_bin("runuser", ("/usr/sbin/runuser", "/sbin/runuser"))
        cmd = [
            runuser_bin,
            "-u",
            settings["serviceUser"],
            "--",
            settings["nodeBinary"],
            str(Path(release_dir) / "bin" / "pocket-relay.mjs"),
            "validate",
            "--config",
            val_cfg_path,
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()
            raise RuntimeError(f"Release validation failed (exit {proc.returncode}): {detail}")
        lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
        if not lines:
            raise RuntimeError("Release validation produced no JSON output")
        result = json.loads(lines[-1])
        if result.get("ok") is not True or result.get("buildId") != expected_build_id:
            raise RuntimeError(f"Release validation mismatch: {result}")
        return cfg
    finally:
        shutil.rmtree(val_dir, ignore_errors=True)


def _probe_loopback_build(loopback_port, public_host):
    url = f"http://127.0.0.1:{loopback_port}/pocket-version.json"
    req = urllib.request.Request(
        url,
        headers={
            "Host": public_host,
            "X-Forwarded-Proto": "https",
            "Accept": "application/json",
        },
        method="GET",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=2.0) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read(65536).decode("utf-8"))
            bid = data.get("id")
            return bid if isinstance(bid, str) and SHA256_RE.match(bid) else None
    except Exception:
        return None


def _poll_loopback_build(loopback_port, public_host, expected_build_id, timeout_sec, interval_sec=0.15):
    deadline = time.monotonic() + timeout_sec
    last_seen = None
    while True:
        seen = _probe_loopback_build(loopback_port, public_host)
        if seen is not None:
            last_seen = seen
        if seen == expected_build_id:
            return True, seen
        if time.monotonic() >= deadline:
            return False, last_seen
        time.sleep(min(interval_sec, max(0.02, deadline - time.monotonic())))


def _dist_uses_current(cfg, current_link):
    cfg_dist = str(cfg.get("dist", ""))
    cur_str = str(current_link)
    return cfg_dist == cur_str or cfg_dist.startswith(cur_str + "/")


def _reload_or_restart(expected_build_id, code_changed, force_restart, dist_uses_current, has_old_release, settings):
    systemctl_bin = _find_bin("systemctl", ("/usr/bin/systemctl", "/bin/systemctl"))
    service_name = settings["serviceName"]
    port = int(settings["loopbackPort"])
    host = settings["publicHost"]
    sighup_timeout = _env_float("POCKET_DEPLOY_SIGHUP_TIMEOUT", 4.0)
    restart_timeout = _env_float("POCKET_DEPLOY_RESTART_TIMEOUT", 10.0)

    can_sighup = (not force_restart) and (not code_changed) and dist_uses_current and has_old_release
    if can_sighup:
        proc = subprocess.run([systemctl_bin, "kill", "-s", "HUP", service_name], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=15)
        if proc.returncode == 0:
            ok, _ = _poll_loopback_build(port, host, expected_build_id, sighup_timeout)
            if ok:
                return True, "sighup", None

    proc = subprocess.run([systemctl_bin, "restart", service_name], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        return False, "restart", f"systemctl restart failed (exit {proc.returncode}): {detail}"

    ok, last_seen = _poll_loopback_build(port, host, expected_build_id, restart_timeout)
    if ok:
        return True, "restart", None
    return False, "restart", f"Loopback build check timed out: expected {expected_build_id}, saw {last_seen}"


def _prune_releases(releases_dir, keep_releases, protected_names):
    candidates = []
    for entry in Path(releases_dir).iterdir():
        if entry.is_symlink() or not entry.is_dir():
            continue
        if not SHA256_RE.match(entry.name):
            continue
        st = entry.stat()
        candidates.append((st.st_mtime_ns, entry.name, entry))
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    kept = set(protected_names)
    for _, name, _ in candidates[:keep_releases]:
        kept.add(name)
    pruned = []
    for _, name, path in candidates:
        if name not in kept:
            shutil.rmtree(str(path))
            pruned.append(name)
    pruned.sort()
    return pruned


def apply_release(archive_path, sha256, build_id, manifest_files, keep_releases, force_restart, settings, cleanup_archive=False):
    sha256 = _validate_sha(sha256, "archive sha256")
    build_id = _validate_sha(build_id, "buildId")
    manifest_files = _validate_manifest(manifest_files)
    if not isinstance(keep_releases, int) or keep_releases < 1 or keep_releases > 100:
        raise ValueError("keepReleases must be an integer between 1 and 100")

    base_dir = Path(settings["baseDir"])
    releases_dir = base_dir / "releases"
    current_link = base_dir / "current"
    releases_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(releases_dir, 0o755)

    staging_dir = releases_dir / f".staging-{sha256}-{os.getpid()}-{int(time.time() * 1000000)}"
    replaced_dir = None
    release_dir = releases_dir / sha256
    created_new_release_dir = False

    try:
        if not os.path.isfile(archive_path) or os.path.islink(archive_path):
            raise ValueError("Archive file must be a regular file")
        actual_sha = _sha256_file(archive_path)
        if actual_sha != sha256:
            raise ValueError(f"Archive SHA256 mismatch: expected {sha256}, got {actual_sha}")

        old_release = None
        old_release_dir = None
        if current_link.is_symlink() or current_link.exists():
            resolved = current_link.resolve()
            if resolved.is_dir():
                old_release_dir = resolved
                old_release = resolved.name

        staging_dir.mkdir(mode=0o755, parents=False, exist_ok=False)
        extracted = _extract_verified_tar(archive_path, str(staging_dir), manifest_files)
        staging_build_id = _read_build_id(staging_dir)
        if staging_build_id != build_id:
            raise ValueError(f"Extracted pocket-version.json id {staging_build_id} does not match expected {build_id}")

        if release_dir.exists():
            if old_release_dir is not None and release_dir.resolve() == old_release_dir:
                # Re-deploying the exact currently active release SHA: verify files match, drop staging
                for rel, expected_digest in extracted.items():
                    existing_file = release_dir / rel
                    if not existing_file.is_file() or _sha256_file(existing_file) != expected_digest:
                        raise ValueError(f"Existing active release differs from archive at {rel}")
                shutil.rmtree(str(staging_dir))
            else:
                replaced_dir = releases_dir / f".replaced-{sha256}-{os.getpid()}-{int(time.time() * 1000000)}"
                os.rename(str(release_dir), str(replaced_dir))
                os.rename(str(staging_dir), str(release_dir))
                shutil.rmtree(str(replaced_dir), ignore_errors=True)
                replaced_dir = None
                created_new_release_dir = True
        else:
            os.rename(str(staging_dir), str(release_dir))
            created_new_release_dir = True

        os.utime(release_dir, None)

        new_code_hashes = _runtime_code_hashes(release_dir)
        old_code_hashes = _runtime_code_hashes(old_release_dir) if old_release_dir else None
        code_changed = (old_code_hashes is None) or (old_code_hashes != new_code_hashes)

        cfg = _validate_release(release_dir, build_id, settings)
        dist_uses_cur = _dist_uses_current(cfg, current_link)

        _atomic_symlink(release_dir, current_link)
        switched, reload_mode, failure_reason = _reload_or_restart(
            build_id,
            code_changed,
            bool(force_restart),
            dist_uses_cur,
            old_release_dir is not None,
            settings,
        )

        if not switched:
            rollback_verified = False
            rolled_back = False
            if old_release_dir is not None and old_release_dir != release_dir and old_release_dir.is_dir():
                _atomic_symlink(old_release_dir, current_link)
                rolled_back = True
                systemctl_bin = _find_bin("systemctl", ("/usr/bin/systemctl", "/bin/systemctl"))
                subprocess.run([systemctl_bin, "restart", settings["serviceName"]], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
                try:
                    old_build_id = _read_build_id(old_release_dir)
                    restart_timeout = _env_float("POCKET_DEPLOY_RESTART_TIMEOUT", 10.0)
                    rollback_verified, _ = _poll_loopback_build(
                        int(settings["loopbackPort"]),
                        settings["publicHost"],
                        old_build_id,
                        restart_timeout,
                    )
                except Exception:
                    rollback_verified = False
            err_payload = {
                "applied": False,
                "error": failure_reason,
                "rolledBack": rolled_back,
                "rollback": old_release,
                "rollbackVerified": rollback_verified,
            }
            print(json.dumps(err_payload), file=sys.stderr)
            raise RuntimeError(failure_reason)

        protected = {sha256}
        if old_release:
            protected.add(old_release)
        pruned = _prune_releases(releases_dir, keep_releases, protected)

        return {
            "applied": True,
            "current": sha256,
            "build": build_id,
            "rollback": old_release,
            "reloadMode": reload_mode,
            "codeChanged": code_changed,
            "filesVerified": len(extracted),
            "pruned": pruned,
        }
    except Exception:
        if staging_dir.exists():
            shutil.rmtree(str(staging_dir), ignore_errors=True)
        if replaced_dir is not None and replaced_dir.exists() and not release_dir.exists():
            os.rename(str(replaced_dir), str(release_dir))
        elif created_new_release_dir and release_dir.exists():
            # Keep failed new release only if current still points to it; otherwise clean up
            if not (current_link.is_symlink() and current_link.resolve() == release_dir):
                shutil.rmtree(str(release_dir), ignore_errors=True)
        raise
    finally:
        if cleanup_archive and archive_path and os.path.exists(archive_path):
            try:
                os.unlink(archive_path)
            except OSError:
                pass


def rollback_release(target_sha, force_restart, settings):
    base_dir = Path(settings["baseDir"])
    releases_dir = base_dir / "releases"
    current_link = base_dir / "current"

    previous_sha = None
    previous_dir = None
    if current_link.is_symlink() or current_link.exists():
        resolved = current_link.resolve()
        if resolved.is_dir():
            previous_dir = resolved
            previous_sha = resolved.name

    if target_sha is not None:
        target_sha = _validate_sha(target_sha, "rollback target sha")
        target_dir = releases_dir / target_sha
        if target_dir.is_symlink() or not target_dir.is_dir():
            raise ValueError(f"Rollback target release not found: {target_sha}")
    else:
        candidates = []
        if releases_dir.is_dir():
            for entry in releases_dir.iterdir():
                if entry.is_symlink() or not entry.is_dir():
                    continue
                if not SHA256_RE.match(entry.name) or entry.name == previous_sha:
                    continue
                candidates.append((entry.stat().st_mtime_ns, entry.name, entry))
        candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        if not candidates:
            raise ValueError("No previous release available for rollback")
        _, target_sha, target_dir = candidates[0]

    target_build_id = _read_build_id(target_dir)
    new_code_hashes = _runtime_code_hashes(target_dir)
    old_code_hashes = _runtime_code_hashes(previous_dir) if previous_dir else None
    code_changed = (old_code_hashes is None) or (old_code_hashes != new_code_hashes)

    cfg = _validate_release(target_dir, target_build_id, settings)
    dist_uses_cur = _dist_uses_current(cfg, current_link)

    _atomic_symlink(target_dir, current_link)
    switched, reload_mode, failure_reason = _reload_or_restart(
        target_build_id,
        code_changed,
        bool(force_restart),
        dist_uses_cur,
        previous_dir is not None,
        settings,
    )

    if not switched:
        if previous_dir is not None and previous_dir.is_dir():
            _atomic_symlink(previous_dir, current_link)
            systemctl_bin = _find_bin("systemctl", ("/usr/bin/systemctl", "/bin/systemctl"))
            subprocess.run([systemctl_bin, "restart", settings["serviceName"]], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
        raise RuntimeError(f"Rollback failed: {failure_reason}")

    return {
        "rolledBack": True,
        "current": target_sha,
        "previous": previous_sha,
        "build": target_build_id,
        "reloadMode": reload_mode,
        "codeChanged": code_changed,
    }


def _stream_stdin_to_archive(base_dir, cli_sha, cli_build, cli_keep, cli_force_restart):
    releases_dir = Path(base_dir) / "releases"
    releases_dir.mkdir(parents=True, exist_ok=True)
    raw_in = sys.stdin.buffer
    first = raw_in.read(1)
    if not first:
        raise ValueError("Empty stdin stream for apply")

    manifest_files = None
    sha256 = cli_sha
    build_id = cli_build
    keep_releases = cli_keep
    force_restart = cli_force_restart

    if first == b"{":
        header_rest = raw_in.readline(MAX_HEADER_BYTES)
        if not header_rest.endswith(b"\\n"):
            raise ValueError("Framed metadata header exceeded limit or lacked newline")
        header = json.loads((first + header_rest).decode("utf-8"))
        if not isinstance(header, dict):
            raise ValueError("Framed metadata header must be a JSON object")
        hdr_sha = _validate_sha(header.get("sha256"), "header sha256")
        hdr_build = _validate_sha(header.get("buildId"), "header buildId")
        if sha256 and sha256 != hdr_sha:
            raise ValueError("CLI --sha does not match framed header sha256")
        if build_id and build_id != hdr_build:
            raise ValueError("CLI --build does not match framed header buildId")
        sha256 = hdr_sha
        build_id = hdr_build
        manifest_files = header.get("files")
        if "keepReleases" in header and header["keepReleases"] is not None:
            hdr_keep = int(header["keepReleases"])
            if keep_releases is not None and keep_releases != hdr_keep:
                raise ValueError("CLI --keep does not match framed header keepReleases")
            keep_releases = hdr_keep
        if "forceRestart" in header and header["forceRestart"] is not None:
            hdr_force = bool(header["forceRestart"])
            if force_restart and not hdr_force:
                raise ValueError("CLI --force-restart conflicts with framed header")
            force_restart = hdr_force
        initial_bytes = b""
    else:
        initial_bytes = first

    sha256 = _validate_sha(sha256, "archive sha256")
    build_id = _validate_sha(build_id, "buildId")
    partial_path = releases_dir / f".{sha256}.{os.getpid()}.tar.partial"
    try:
        with open(partial_path, "wb") as fh:
            if initial_bytes:
                fh.write(initial_bytes)
            while True:
                chunk = raw_in.read(65536)
                if not chunk:
                    break
                fh.write(chunk)
    except Exception:
        if partial_path.exists():
            partial_path.unlink()
        raise

    return str(partial_path), sha256, build_id, manifest_files, keep_releases, force_restart


def _run_direct(payload):
    settings = {
        "baseDir": payload.get("baseDir", DEFAULTS["baseDir"]),
        "serviceName": payload.get("serviceName", DEFAULTS["serviceName"]),
        "serviceUser": payload.get("serviceUser", DEFAULTS["serviceUser"]),
        "nodeBinary": payload.get("nodeBinary", DEFAULTS["nodeBinary"]),
        "loopbackPort": int(payload.get("loopbackPort", DEFAULTS["loopbackPort"])),
        "publicHost": payload.get("publicHost", DEFAULTS["publicHost"]),
        "configPath": payload.get("configPath", DEFAULTS["configPath"]),
    }
    action = payload.get("action")
    if action == "apply":
        receipt = apply_release(
            archive_path=payload["archivePath"],
            sha256=payload["sha256"],
            build_id=payload["buildId"],
            manifest_files=payload.get("files"),
            keep_releases=int(payload.get("keepReleases", DEFAULTS["keepReleases"])),
            force_restart=bool(payload.get("forceRestart", False)),
            settings=settings,
            cleanup_archive=True,
        )
        print(json.dumps(receipt))
    elif action == "rollback":
        receipt = rollback_release(
            target_sha=payload.get("to"),
            force_restart=bool(payload.get("forceRestart", False)),
            settings=settings,
        )
        print(json.dumps(receipt))
    else:
        raise ValueError(f"Unsupported direct action: {action!r}")


def _cli_main(argv=None):
    parser = argparse.ArgumentParser(prog="pocket-relay-deploy")
    sub = parser.add_subparsers(dest="command", required=True)

    p_apply = sub.add_parser("apply", help="Verify, extract, validate, and activate a relay release")
    p_apply.add_argument("--sha", required=True, help="Expected archive SHA256 (64 hex chars)")
    p_apply.add_argument("--build", required=True, help="Expected pocket-version.json buildId (64 hex chars)")
    p_apply.add_argument("--keep", type=int, default=None, help="Number of releases to retain")
    p_apply.add_argument("--force-restart", action="store_true", help="Force systemd restart instead of SIGHUP")
    p_apply.add_argument("--archive", default=None, help="Optional archive file path instead of stdin")
    p_apply.add_argument("--manifest", default=None, help="Optional manifest JSON file when using --archive")

    p_rb = sub.add_parser("rollback", help="Roll back current symlink to a previous release")
    p_rb.add_argument("--to", default=None, help="Target release SHA256 (defaults to most recent prior release)")
    p_rb.add_argument("--force-restart", action="store_true", help="Force systemd restart instead of SIGHUP")

    args = parser.parse_args(argv)
    settings = dict(DEFAULTS)

    if args.command == "apply":
        if args.archive:
            manifest_files = None
            if args.manifest:
                with open(args.manifest, "r", encoding="utf-8") as fh:
                    raw_m = json.load(fh)
                manifest_files = raw_m.get("files") if isinstance(raw_m, dict) and "files" in raw_m else raw_m
            keep = args.keep if args.keep is not None else int(DEFAULTS["keepReleases"])
            receipt = apply_release(
                archive_path=args.archive,
                sha256=args.sha,
                build_id=args.build,
                manifest_files=manifest_files,
                keep_releases=keep,
                force_restart=args.force_restart,
                settings=settings,
                cleanup_archive=False,
            )
        else:
            archive_path, sha256, build_id, manifest_files, keep_in, force_restart = _stream_stdin_to_archive(
                settings["baseDir"],
                args.sha,
                args.build,
                args.keep,
                args.force_restart,
            )
            keep = keep_in if keep_in is not None else int(DEFAULTS["keepReleases"])
            receipt = apply_release(
                archive_path=archive_path,
                sha256=sha256,
                build_id=build_id,
                manifest_files=manifest_files,
                keep_releases=keep,
                force_restart=force_restart,
                settings=settings,
                cleanup_archive=True,
            )
        print(json.dumps(receipt))
        return 0

    if args.command == "rollback":
        receipt = rollback_release(
            target_sha=args.to,
            force_restart=args.force_restart,
            settings=settings,
        )
        print(json.dumps(receipt))
        return 0

    raise ValueError(f"Unknown command: {args.command}")
${directInvocation}`;
}

export function httpGet(origin, path, { timeoutMs = 15_000, headers = {} } = {}) {
  const url = new URL(path, origin);
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = client.request(
      url,
      {
        method: 'GET',
        headers: {
          'Accept-Encoding': 'identity',
          ...headers,
        },
        timeout: timeoutMs,
      },
      res => {
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_HTTP_BODY_BYTES) {
            req.destroy(new Error(`Response body exceeded ${MAX_HTTP_BODY_BYTES} bytes for ${path}`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
        res.on('error', rejectPromise);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms for ${path}`));
    });
    req.on('error', rejectPromise);
    req.end();
  });
}

async function verifyPublicWithNodeHttp(publicOrigin, request) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const analytics = readUsageAnalyticsConfig(repoRoot);
  const page = await request(publicOrigin, '/');
  const policy = page.headers?.['content-security-policy'];
  const expectedPolicy = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8').match(/Content-Security-Policy: (.+)/)?.[1];
  if (page.status !== 200 || !expectedPolicy || policy !== expectedPolicy) {
    throw new Error('Published document CSP does not match the application policy');
  }
  const connects = policy.split(';').map(v => v.trim()).find(v => v.startsWith('connect-src '))?.split(/\s+/).slice(1) ?? [];
  if (analytics.enabled && (!connects.includes(new URL(analytics.apiHost).origin) || !connects.includes('https://us-assets.i.posthog.com'))) {
    throw new Error('Published CSP blocks the configured PostHog ingestion or remote configuration');
  }
  for (const path of ['/api/catalog', '/api/export']) {
    const r = await request(publicOrigin, path);
    if (r.status !== 401) throw new Error(`${path} must require authentication: ${r.status}`);
  }
  const manifestRes = await request(publicOrigin, '/manifest.webmanifest');
  if (manifestRes.status !== 200) throw new Error(`Manifest must return HTTP 200: ${manifestRes.status}`);
  let manifest;
  try {
    manifest = JSON.parse(manifestRes.body);
  } catch {
    throw new Error('Manifest response is not valid JSON');
  }
  if (manifest?.display !== 'standalone') throw new Error('Manifest unavailable');
  return {
    ok: true,
    anonymousProtected: true,
    manifest: true,
    documentCsp: true,
    analyticsConnections: analytics.enabled ? 'allowed' : 'disabled',
    transport: 'node-https-fallback',
  };
}

function runVerifyPublicCli(publicOrigin, request = httpGet) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, [VERIFY_PUBLIC_SCRIPT, publicOrigin], { timeout: 30_000 }, async (error, stdout, stderr) => {
      if (error) {
        const detail = (stderr || stdout || error.message || '').trim();
        if (/\(curl (?:35|52|56),/.test(detail)) {
          try {
            resolvePromise(await verifyPublicWithNodeHttp(publicOrigin, request));
            return;
          } catch (fallbackError) {
            rejectPromise(new Error(`verify-public fallback failed for ${publicOrigin}: ${fallbackError.message}`));
            return;
          }
        }
        rejectPromise(new Error(`verify-public.mjs failed for ${publicOrigin}: ${detail}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        if (parsed?.ok !== true) {
          rejectPromise(new Error('verify-public.mjs did not return ok: true'));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new Error('verify-public.mjs returned invalid JSON'));
      }
    });
  });
}

function extractHtmlBuildId(html) {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, '');
  const tags = (cleaned.match(/<meta\b[^>]*>/gi) || []).filter(tag => /\bname\s*=\s*["']pocket-build["']/i.test(tag));
  if (tags.length !== 1) return null;
  const match = /\bcontent\s*=\s*["']([a-f0-9]{64})["']/i.exec(tags[0]);
  return match ? match[1] : null;
}

function parseClientConfigJs(source) {
  const match = /^globalThis\.POCKET_CLIENT_CONFIG = (\{[^\n]+\});\n?$/.exec(source);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

async function probeMachine(publicOrigin, machine, { required, request }) {
  const id = machine.id;
  const result = {
    id,
    required,
    expectedProvider: machine.provider,
    available: false,
    healthStatus: null,
    healthOk: false,
    observedMachineId: null,
    observedProvider: null,
    catalogStatus: null,
    catalogProtected: false,
  };

  try {
    const healthRes = await request(publicOrigin, `/api/machines/${id}/health`);
    result.healthStatus = healthRes.status;
    if (healthRes.status === 200) {
      let data = null;
      try {
        data = JSON.parse(healthRes.body);
      } catch {
        data = null;
      }
      if (data && typeof data === 'object') {
        result.observedMachineId = typeof data.machineId === 'string' ? data.machineId : null;
        result.observedProvider = typeof data.provider === 'string' && data.provider.length > 0 ? data.provider : 'codex';
        const providerOk = !machine.provider || result.observedProvider === machine.provider;
        result.healthOk = data.ok !== false && result.observedMachineId === id && providerOk;
        result.available = result.healthOk;
      }
    }
  } catch (error) {
    result.healthError = error.message;
  }

  try {
    const catalogRes = await request(publicOrigin, `/api/machines/${id}/catalog`);
    result.catalogStatus = catalogRes.status;
    result.catalogProtected = catalogRes.status === 401;
  } catch (error) {
    result.catalogError = error.message;
  }

  return result;
}

export async function verifyPublicEndpoint(
  config,
  {
    expectedBuildId = null,
    runVerifyPublicScript = runVerifyPublicCli,
    request = httpGet,
  } = {},
) {
  const cfg = normalizeDeployConfig(config);
  const verifyPublic = await runVerifyPublicScript(cfg.publicOrigin, request);

  const versionRes = await request(cfg.publicOrigin, '/pocket-version.json');
  if (versionRes.status !== 200) {
    throw new Error(`Public /pocket-version.json returned HTTP ${versionRes.status}`);
  }
  let versionJson;
  try {
    versionJson = JSON.parse(versionRes.body);
  } catch {
    throw new Error('Public /pocket-version.json returned invalid JSON');
  }
  if (typeof versionJson?.id !== 'string' || !SHA256_RE.test(versionJson.id)) {
    throw new Error('Public /pocket-version.json has invalid build id');
  }
  const targetBuildId = expectedBuildId || versionJson.id;
  if (versionJson.id !== targetBuildId) {
    throw new Error(`Public build mismatch: expected ${targetBuildId}, got ${versionJson.id}`);
  }

  const pageRes = await request(cfg.publicOrigin, '/');
  if (pageRes.status !== 200) {
    throw new Error(`Public / returned HTTP ${pageRes.status}`);
  }
  const htmlBuildId = extractHtmlBuildId(pageRes.body);
  if (htmlBuildId !== targetBuildId) {
    throw new Error(`Public index.html pocket-build meta mismatch: expected ${targetBuildId}, got ${htmlBuildId}`);
  }

  const requireMachines = [];
  for (const machine of cfg.verify.requireMachines) {
    const report = await probeMachine(cfg.publicOrigin, machine, { required: true, request });
    requireMachines.push(report);
    if (report.healthStatus !== 200) {
      throw new Error(`Required machine "${machine.id}" health returned HTTP ${report.healthStatus ?? 'error'}`);
    }
    if (report.observedMachineId !== machine.id) {
      throw new Error(`Required machine "${machine.id}" health machineId mismatch: got ${report.observedMachineId}`);
    }
    if (machine.provider && report.observedProvider !== machine.provider) {
      throw new Error(`Required machine "${machine.id}" provider mismatch: expected ${machine.provider}, got ${report.observedProvider}`);
    }
    if (!report.healthOk) {
      throw new Error(`Required machine "${machine.id}" health check failed`);
    }
    if (!report.catalogProtected) {
      throw new Error(`Required machine "${machine.id}" catalog must return HTTP 401, got ${report.catalogStatus ?? 'error'}`);
    }
  }

  const optionalMachines = [];
  for (const machine of cfg.verify.optionalMachines) {
    optionalMachines.push(await probeMachine(cfg.publicOrigin, machine, { required: false, request }));
  }

  return {
    ok: true,
    publicOrigin: cfg.publicOrigin,
    buildId: targetBuildId,
    verifyPublic,
    htmlBuildMatched: true,
    requireMachines,
    optionalMachines,
  };
}

export async function getStatus(config, { dist = 'dist', request = httpGet } = {}) {
  const cfg = normalizeDeployConfig(config);
  let localBuildId = null;
  if (dist) {
    const localVersionPath = resolve(dist, 'pocket-version.json');
    if (existsSync(localVersionPath)) {
      try {
        const parsed = JSON.parse(readFileSync(localVersionPath, 'utf8'));
        if (typeof parsed?.id === 'string' && SHA256_RE.test(parsed.id)) {
          localBuildId = parsed.id;
        }
      } catch {
        localBuildId = null;
      }
    }
  }

  let publicBuildId = null;
  let versionStatus = null;
  let versionError = null;
  try {
    const res = await request(cfg.publicOrigin, '/pocket-version.json');
    versionStatus = res.status;
    if (res.status === 200) {
      const parsed = JSON.parse(res.body);
      if (typeof parsed?.id === 'string' && SHA256_RE.test(parsed.id)) {
        publicBuildId = parsed.id;
      }
    }
  } catch (error) {
    versionError = error.message;
  }

  let clientConfigStatus = null;
  let clientConfig = null;
  try {
    const res = await request(cfg.publicOrigin, '/client-config.js');
    clientConfigStatus = res.status;
    if (res.status === 200) {
      clientConfig = parseClientConfigJs(res.body);
    }
  } catch {
    clientConfig = null;
  }

  const machines = [];
  for (const machine of cfg.verify.requireMachines) {
    machines.push(await probeMachine(cfg.publicOrigin, machine, { required: true, request }));
  }
  for (const machine of cfg.verify.optionalMachines) {
    machines.push(await probeMachine(cfg.publicOrigin, machine, { required: false, request }));
  }

  const requiredOk = machines.filter(m => m.required).every(m => m.healthOk && m.catalogProtected);
  return {
    ok: Boolean(publicBuildId) && requiredOk,
    publicOrigin: cfg.publicOrigin,
    publicBuildId,
    localBuildId,
    upToDate: localBuildId !== null && publicBuildId !== null && publicBuildId === localBuildId,
    versionStatus,
    ...(versionError ? { versionError } : {}),
    clientConfigStatus,
    clientConfig,
    machines,
  };
}

function parseRemoteJsonReceipt(result, label) {
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`Remote ${label} failed (exit ${result.code}): ${detail}`);
  }
  const lines = result.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    throw new Error(`Remote ${label} produced empty output`);
  }
  try {
    return JSON.parse(lines.at(-1));
  } catch {
    throw new Error(`Remote ${label} returned invalid JSON receipt`);
  }
}

function writeReceiptIfRequested(receiptPath, receipt) {
  if (!receiptPath) return;
  const resolved = resolve(receiptPath);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, JSON.stringify(receipt, null, 2) + '\n');
}

export async function publishRelease(
  config,
  {
    dist = 'dist',
    forceRestart = false,
    keep = null,
    dryRun = false,
    skipPublicVerify = false,
    keepArtifacts = null,
    receiptPath = null,
    execTransport = null,
    runVerifyPublicScript = runVerifyPublicCli,
    request = httpGet,
  } = {},
) {
  const cfg = normalizeDeployConfig(config);
  const keepReleases = keep !== null && keep !== undefined ? keep : cfg.remote.keepReleases;
  if (!Number.isInteger(keepReleases) || keepReleases < 1 || keepReleases > 100) {
    throw new Error('--keep must be an integer between 1 and 100');
  }

  const prepared = prepareRelease({ dist, outDir: keepArtifacts || null });
  const shouldCleanup = !keepArtifacts && prepared.ownedTemp;

  try {
    const targetSummary = {
      publicOrigin: cfg.publicOrigin,
      baseDir: cfg.remote.baseDir,
      serviceName: cfg.remote.serviceName,
      transport: cfg.transport.type,
      ...(cfg.transport.type === 'ssh'
        ? { host: cfg.transport.host, port: cfg.transport.port, user: cfg.transport.user }
        : {}),
    };

    if (dryRun) {
      const plan = {
        ok: true,
        dryRun: true,
        buildId: prepared.buildId,
        archiveSha256: prepared.archiveSha256,
        archiveSize: prepared.archiveSize,
        fileCount: prepared.fileCount,
        mode: cfg.remote.mode,
        keepReleases,
        forceRestart: Boolean(forceRestart),
        target: targetSummary,
        ...(keepArtifacts ? { artifactsDir: prepared.outDir } : {}),
      };
      writeReceiptIfRequested(receiptPath, plan);
      return plan;
    }

    const transport = createTransport(cfg, execTransport);
    const archiveBytes = readFileSync(prepared.archivePath);
    let remoteReceipt;

    if (cfg.remote.mode === 'helper') {
      const argv = [
        ...cfg.remote.helperCommand,
        'apply',
        '--sha', prepared.archiveSha256,
        '--build', prepared.buildId,
        '--keep', String(keepReleases),
        ...(forceRestart ? ['--force-restart'] : []),
      ];
      const header = Buffer.from(
        JSON.stringify({
          sha256: prepared.archiveSha256,
          buildId: prepared.buildId,
          files: prepared.files,
          keepReleases,
          forceRestart: Boolean(forceRestart),
        }) + '\n',
        'utf8',
      );
      const res = await transport.exec({
        argv,
        stdin: [header, archiveBytes],
        timeoutMs: 180_000,
      });
      remoteReceipt = parseRemoteJsonReceipt(res, 'helper apply');
    } else {
      const releasesDir = posix.join(cfg.remote.baseDir, 'releases');
      const archiveRemotePath = posix.join(releasesDir, `.${prepared.archiveSha256}.tar.partial`);
      const uploadCmd = `mkdir -p ${shellQuote(releasesDir)} && cat > ${shellQuote(archiveRemotePath)}`;
      const uploadRes = await transport.exec({
        command: uploadCmd,
        stdin: archiveBytes,
        timeoutMs: 180_000,
      });
      if (uploadRes.code !== 0) {
        const detail = (uploadRes.stderr || uploadRes.stdout || '').trim();
        throw new Error(`Remote archive upload failed (exit ${uploadRes.code}): ${detail}`);
      }

      const applyScript = renderHelperScript(cfg, {
        directPayload: {
          action: 'apply',
          baseDir: cfg.remote.baseDir,
          serviceName: cfg.remote.serviceName,
          serviceUser: cfg.remote.serviceUser,
          nodeBinary: cfg.remote.nodeBinary,
          loopbackPort: cfg.remote.loopbackPort,
          publicHost: cfg.publicHost,
          configPath: cfg.remote.configPath,
          archivePath: archiveRemotePath,
          sha256: prepared.archiveSha256,
          buildId: prepared.buildId,
          files: prepared.files,
          keepReleases,
          forceRestart: Boolean(forceRestart),
        },
      });
      const applyRes = await transport.exec({
        command: 'python3 -',
        stdin: applyScript,
        timeoutMs: 180_000,
      });
      remoteReceipt = parseRemoteJsonReceipt(applyRes, 'direct apply');
    }

    if (remoteReceipt?.applied !== true) {
      throw new Error('Remote apply did not confirm applied: true');
    }

    const publicVerify = skipPublicVerify
      ? null
      : await verifyPublicEndpoint(cfg, {
          expectedBuildId: prepared.buildId,
          runVerifyPublicScript,
          request,
        });

    const receipt = {
      ok: true,
      action: 'publish',
      timestamp: new Date().toISOString(),
      buildId: prepared.buildId,
      archiveSha256: prepared.archiveSha256,
      archiveSize: prepared.archiveSize,
      fileCount: prepared.fileCount,
      mode: cfg.remote.mode,
      target: targetSummary,
      remote: remoteReceipt,
      publicVerify,
      ...(keepArtifacts ? { artifactsDir: prepared.outDir } : {}),
    };
    writeReceiptIfRequested(receiptPath, receipt);
    return receipt;
  } finally {
    if (shouldCleanup) {
      rmSync(prepared.outDir, { recursive: true, force: true });
    }
  }
}

export async function rollbackRelease(
  config,
  {
    to = null,
    forceRestart = false,
    skipPublicVerify = false,
    receiptPath = null,
    execTransport = null,
    runVerifyPublicScript = runVerifyPublicCli,
    request = httpGet,
  } = {},
) {
  const cfg = normalizeDeployConfig(config);
  if (to !== null && to !== undefined && (typeof to !== 'string' || !SHA256_RE.test(to))) {
    throw new Error('--to must be a 64-character lowercase hex release SHA256');
  }

  const transport = createTransport(cfg, execTransport);
  let remoteReceipt;

  if (cfg.remote.mode === 'helper') {
    const argv = [
      ...cfg.remote.helperCommand,
      'rollback',
      ...(to ? ['--to', to] : []),
      ...(forceRestart ? ['--force-restart'] : []),
    ];
    const res = await transport.exec({ argv, timeoutMs: 120_000 });
    remoteReceipt = parseRemoteJsonReceipt(res, 'helper rollback');
  } else {
    const rollbackScript = renderHelperScript(cfg, {
      directPayload: {
        action: 'rollback',
        baseDir: cfg.remote.baseDir,
        serviceName: cfg.remote.serviceName,
        serviceUser: cfg.remote.serviceUser,
        nodeBinary: cfg.remote.nodeBinary,
        loopbackPort: cfg.remote.loopbackPort,
        publicHost: cfg.publicHost,
        configPath: cfg.remote.configPath,
        to: to || null,
        forceRestart: Boolean(forceRestart),
      },
    });
    const res = await transport.exec({
      command: 'python3 -',
      stdin: rollbackScript,
      timeoutMs: 120_000,
    });
    remoteReceipt = parseRemoteJsonReceipt(res, 'direct rollback');
  }

  if (remoteReceipt?.rolledBack !== true) {
    throw new Error('Remote rollback did not confirm rolledBack: true');
  }

  const publicVerify = skipPublicVerify
    ? null
    : await verifyPublicEndpoint(cfg, {
        expectedBuildId: remoteReceipt.build || null,
        runVerifyPublicScript,
        request,
      });

  const receipt = {
    ok: true,
    action: 'rollback',
    timestamp: new Date().toISOString(),
    mode: cfg.remote.mode,
    remote: remoteReceipt,
    publicVerify,
  };
  writeReceiptIfRequested(receiptPath, receipt);
  return receipt;
}

function parseCliArgs(args) {
  const list = [...args];
  const command = list.shift() || 'help';
  const flags = {};
  for (let i = 0; i < list.length; i++) {
    const token = list[i];
    if (['--force-restart', '--dry-run', '--skip-public-verify'].includes(token)) {
      flags[token.slice(2)] = true;
    } else if (['--config', '--dist', '--out-dir', '--keep', '--keep-artifacts', '--receipt', '--to'].includes(token)) {
      const value = list[++i];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token.slice(2)] = value;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return { command, flags };
}

function usageText() {
  return [
    'Pocket self-hosted Relay deploy CLI',
    '',
    'Commands:',
    '  status --config <path> [--dist dist]',
    '  prepare [--config <path>] [--dist dist] [--out-dir <dir>]',
    '  publish --config <path> [--dist dist] [--force-restart] [--keep <n>] [--dry-run] [--skip-public-verify] [--keep-artifacts <dir>] [--receipt <path>]',
    '  rollback --config <path> [--to <releaseSha>] [--force-restart] [--skip-public-verify] [--receipt <path>]',
    '  render-helper --config <path>',
  ].join('\n');
}

export async function main(args = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(args);
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usageText());
    return;
  }

  if (command === 'prepare') {
    if (flags.config) readDeployConfig(flags.config);
    const result = prepareRelease({
      dist: flags.dist || 'dist',
      outDir: flags['out-dir'] || null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (!flags.config) {
    throw new Error(`Command "${command}" requires --config <path>`);
  }
  const config = readDeployConfig(flags.config);

  if (command === 'render-helper') {
    process.stdout.write(renderHelperScript(config));
    return;
  }

  if (command === 'status') {
    const result = await getStatus(config, { dist: flags.dist || 'dist' });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'publish') {
    const keep = flags.keep !== undefined ? Number(flags.keep) : null;
    if (keep !== null && (!Number.isInteger(keep) || keep < 1 || keep > 100)) {
      throw new Error('--keep must be an integer between 1 and 100');
    }
    const result = await publishRelease(config, {
      dist: flags.dist || 'dist',
      forceRestart: Boolean(flags['force-restart']),
      keep,
      dryRun: Boolean(flags['dry-run']),
      skipPublicVerify: Boolean(flags['skip-public-verify']),
      keepArtifacts: flags['keep-artifacts'] || null,
      receiptPath: flags.receipt || null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'rollback') {
    const result = await rollbackRelease(config, {
      to: flags.to || null,
      forceRestart: Boolean(flags['force-restart']),
      skipPublicVerify: Boolean(flags['skip-public-verify']),
      receiptPath: flags.receipt || null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

if (isMain(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  });
}
