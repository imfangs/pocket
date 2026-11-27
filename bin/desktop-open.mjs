import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readBridgeConfig } from '../server/bridge-config.mjs';

const execute = promisify(execFile);
const verifier = fileURLToPath(new URL('./bundled_cli.py', import.meta.url));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** Launch Services opens or activates the verified bundle. It cannot attest to a shared Core or active turn. */
export async function openDesktop({ threadId, dryRun = false, bridgeConfig } = {}, { run = execute } = {}) {
  if (threadId !== undefined && (typeof threadId !== 'string' || !uuid.test(threadId))) throw new Error('Invalid desktop thread UUID');
  const bridge = readBridgeConfig(bridgeConfig);
  let app;
  try {
    const { stdout } = await run(bridge.python, ['-B', verifier, 'verify-desktop', bridge.appPath], { timeout:15000 });
    app = JSON.parse(stdout);
  } catch {
    throw new Error('Official Codex desktop app could not be verified. Check the configured appPath.');
  }
  if (!app || typeof app.appPath !== 'string' || !isAbsolute(app.appPath) || app.bundleId !== 'com.openai.codex' ||
      typeof app.appVersion !== 'string' || typeof app.threadLinks !== 'boolean') throw new Error('Invalid desktop identity');
  if (threadId && !app.threadLinks) throw new Error('This Codex desktop app does not support thread links');
  if (!dryRun) {
    const args = ['-a', app.appPath];
    if (threadId) args.push(`codex://threads/${threadId}`);
    await run('/usr/bin/open', args, { timeout:10000 });
  }
  return { ok:true, launchStatus:dryRun ? 'not_requested' : 'requested', ownerConnection:'not_checked',
    appPath:app.appPath, appVersion:app.appVersion, ...(threadId ? {threadId} : {}) };
}
