import './helpers/block-native-open.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openDesktop } from '../bin/desktop-open.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const threadId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const appPath = '/Applications/Fixture App.app';
const app = { appPath, bundleId:'com.openai.codex', appVersion:'test', threadLinks:true };
function config(t) {
  const dir=mkdtempSync(join(tmpdir(),'pocket-desktop-open-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'bridge.json');
  writeFileSync(file,JSON.stringify({python:'python3',appPath}));
  return file;
}
function spy(facts=app) {
  const calls=[];
  return { calls, run:async(file,args)=>{
    calls.push([file,args]);
    if(file!=='/usr/bin/open') { assert.deepEqual(args.slice(-2),['verify-desktop',appPath]); return {stdout:JSON.stringify(facts)}; }
    return {stdout:''};
  } };
}

test('desktop open verifies the configured bundle and targets that exact app with normal Launch Services',async t=>{
  const bridgeConfig=config(t);
  for(const target of [undefined, threadId]) {
    const s=spy(), result=await openDesktop({threadId:target,bridgeConfig},s);
    assert.equal(s.calls.length,2);
    assert.deepEqual(s.calls[1],['/usr/bin/open',target ? ['-a',appPath,'codex://threads/'+target] : ['-a',appPath]]);
    assert.equal(result.launchStatus,'requested');assert.equal(result.ownerConnection,'not_checked');assert.equal(result.threadId,target);
  }
});

test('dry-run verifies without opening; invalid targets, missing URL support, and wrong bundle identities fail closed',async t=>{
  const bridgeConfig=config(t);
  const s=spy(); const result=await openDesktop({bridgeConfig,threadId,dryRun:true},s);
  assert.equal(result.launchStatus,'not_requested');assert.equal(result.ownerConnection,'not_checked');assert.equal(s.calls.length,1);
  for(const facts of [{...app,bundleId:'com.example.fake'},{...app,threadLinks:false}]) {
    const failed=spy(facts);await assert.rejects(openDesktop({bridgeConfig,threadId},failed));assert.equal(failed.calls.length,1);
  }
  const invalid=spy();await assert.rejects(openDesktop({bridgeConfig,threadId:'?thread='+threadId},invalid));assert.equal(invalid.calls.length,0);
  for(const args of [['desktop','reopen'],['desktop','open','--thread','invalid','--dry-run'],['desktop','open','--apply']]) {
    const proc=spawnSync(process.execPath,[join(root,'bin/pocket.mjs'),...args],{encoding:'utf8'});
    assert.notEqual(proc.status,0);assert.equal(JSON.parse(proc.stderr).ok,false);
  }
});

test('macOS discovery and signing recognize the official identity under either name and skip an impostor',()=>{
  const script=String.raw`
import os, pathlib, plistlib, subprocess, sys, tempfile
from unittest.mock import patch
sys.path.insert(0,sys.argv[1]); import bundled_cli as b
with tempfile.TemporaryDirectory() as d:
    root=pathlib.Path(d)
    def bundle(name, identity):
        app=root/name; res=app/'Contents/Resources'; res.mkdir(parents=True)
        (app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier':identity,'CFBundleURLTypes':[{'CFBundleURLSchemes':['codex']}] }))
        cli=res/'codex';cli.touch();cli.chmod(0o700);return app
    legacy=bundle('Codex.app','com.openai.codex'); newer=bundle('ChatGPT.app','com.openai.codex')
    fake=bundle('Unrelated.app','com.openai.chat'); verified=[]
    def check(args,**kwargs):
        assert args[:3]==['/usr/bin/codesign','--verify','--strict']
        assert 'com.openai.codex' in args[3] and '2DC432GLL2' in args[3];verified.append(args[-1]);return subprocess.CompletedProcess(args,0)
    with patch.object(b.sys,'platform','darwin'),patch.object(b.subprocess,'run',side_effect=check):
        assert b.verified_launch_bundle(newer)['threadLinks'] is True
        assert b.discover_desktop([fake,newer])==str(newer.resolve())
        assert b.discover_desktop([legacy,newer])==str(legacy.resolve())
        assert str(fake.resolve()) not in verified
    # A matching name and Info.plist alone do not grant launch authority.
    with patch.object(b.sys,'platform','darwin'),patch.object(b.subprocess,'run',return_value=subprocess.CompletedProcess([],1)):
        try: b.discover_desktop([legacy,newer]);raise AssertionError('unsigned impostor accepted')
        except b.BundledCLIError as e: assert e.code=='no_verified_desktop_found'
`;
  execFileSync('python3',['-B','-c',script,join(root,'bin')],{timeout:5000});
});
