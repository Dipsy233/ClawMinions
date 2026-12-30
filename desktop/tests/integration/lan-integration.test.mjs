import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';

test('real desktop NDJSON bridge shares LAN events, protects artifacts and rejects stale writes',{timeout:20000},async t=>{
  const scratch=await mkdtemp(join(tmpdir(),'claw-lan-integration-'));
  t.after(()=>rm(scratch,{recursive:true,force:true}));
  await writeFile(join(scratch,'report.txt'),'public report qa-model-credential-123');
  await writeFile(join(scratch,'failed.txt'),'not authorized');
  await writeFile(join(scratch,'secret.txt'),'must not expose');
  const sdk=join(scratch,'sdk.mjs');
  await writeFile(sdk,`export async function openBackend(options){
    let listener,stateListener;const events=[];
    const emit=(type,data)=>{const event={type,runId:'run-one',minionId:'root',timestamp:new Date().toISOString(),data};events.push(event);listener?.(event);};
    const bridge={workspace:options.workspace,runDir:options.workspace+'/run-one',models:[{id:'qa',apiKey:'qa-model-credential-123'}],
      onEvent:fn=>{listener=fn;return()=>{};},onState:fn=>{stateListener=fn;return()=>{};}, 
      listRecentRuns:async()=>[{runId:'run-one',goal:'first qa-model-credential-123',status:'completed',updatedAt:'2026-01-01T00:00:00Z',directory:options.workspace+'/.clawminions/runs/run-one',totalTokens:2468,minions:2,authToken:'secret-auth-tok',token:'secret-raw-tok'},{runId:'run-two',goal:'second',status:'stopped',updatedAt:'2026-01-02T00:00:00Z',directory:options.workspace+'/.clawminions/runs/run-two',totalTokens:1357,minions:1}],
      getSessionReplayEvents:()=>events,
      switchSessionToRun:async id=>{bridge.runDir=options.workspace+'/'+id;},
      sendFromUser:(content,targetId)=>{emit('mailbox.send',{to:'user',content:'echo '+content});},
      continueRun:async content=>{emit('mailbox.send',{to:'user',content:'echo '+content});},stop:()=>stateListener?.({status:'stopped',apiKey:'secret-stop-key',minions:[{id:'root',name:'Root',status:'stopped',token:'hidden'}]}),
      startGoal:async()=>{
        stateListener?.({status:'running',goal:'private prompt',apiKey:'secret-state-key',minions:[{id:'root',name:'Root',status:'waiting',apiKey:'private-member-key',output:'private output'}]});
        emit('run.started',{goal:'LAN integration'});
        emit('minion.spawned',{name:'root'});
        emit('tool.error',{name:'write',toolCallId:'failed',arguments:JSON.stringify({path:'failed.txt'})});
        emit('tool.complete',{name:'write',toolCallId:'file',arguments:JSON.stringify({path:'report.txt',content:'Bearer abcdefghijklmnop'}),resultPreview:'sk-secret123456789'});
        emit('tool.complete',{name:'write',toolCallId:'secret',arguments:JSON.stringify({path:'secret.txt',content:'secret'}),resultPreview:'hidden'});
      },
      startNewSession:async()=>{bridge.runDir=options.workspace+'/run-new';}};
    return { bridge, close: async () => {} };
  }`);
  const child=spawn(process.execPath,[resolve('desktop/bridge/server.mjs'),'--workspace',scratch,'--cli-entry',sdk],{ stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(()=>child.kill());
  let stderr='';child.stderr.on('data',data=>stderr+=data);
  const lines=createInterface({input:child.stdout});t.after(()=>lines.close());
  const iterator=lines[Symbol.asyncIterator]();
  async function waitFor(predicate){for(;;){const {done,value}=await iterator.next();assert.equal(done,false,stderr);const frame=JSON.parse(value);if(predicate(frame))return frame;}}
  await waitFor(f=>f.type==='ready');
  let id=0;
  async function pc(method,params={}){const key=String(++id);child.stdin.write(JSON.stringify({id:key,method,params})+'\n');const frame=await waitFor(f=>f.id===key);assert.equal(frame.ok,true,JSON.stringify(frame));return frame.result;}
  assert.equal((await pc('getLanStatus')).enabled,false);
  await pc('startGoal',{goal:'test'});
  const status=await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  assert.match(status.pairing.code,/^\d{4}$/);
  const address='http://127.0.0.1:'+status.port;
  const pair=await fetch(address+'/v1/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:status.pairing.code})});
  const credentials=await pair.json();assert.ok(credentials.token);
  const headers={Authorization:'Bearer '+credentials.token,'Content-Type':'application/json'};
  async function rpc(method,params={},expectedRunId){return fetch(address+'/v1/rpc',{method:'POST',headers,body:JSON.stringify({id:String(++id),method,params,...(expectedRunId===undefined?{}:{expectedRunId})})});}
  const snapshot=await (await fetch(address+'/v1/snapshot',{headers})).json();
  assert.ok(snapshot.frames.some(f=>f.type==='event'));
  const readyFrame=snapshot.frames.find(f=>f.type==='ready');
  assert.ok(readyFrame && Array.isArray(readyFrame.payload.recentRuns) && readyFrame.payload.recentRuns.length===2);
  const wsKey=readyFrame.payload.recentRuns[0].workspaceKey;
  assert.match(wsKey,/^ws_[0-9a-f]{16}$/);
  const wsName=readyFrame.payload.recentRuns[0].workspaceName;
  assert.ok(typeof wsName==='string' && wsName.length>0 && !wsName.includes('/') && !wsName.includes('\\'));
  assert.deepEqual(readyFrame.payload.recentRuns[0],{runId:'run-one',workspaceKey:wsKey,workspaceName:wsName,sessionKey:`${wsKey}__run-one`,goal:'first [redacted]',status:'completed',updatedAt:'2026-01-01T00:00:00Z',totalTokens:2468,minions:2});
  assert.equal(readyFrame.payload.recentRuns[0].directory,undefined);
  const sessionSnapshot=snapshot.frames.find(f=>f.type==='session_snapshot');
  assert.deepEqual(sessionSnapshot,{type:'session_snapshot',runId:'run-one',workspaceKey:wsKey,sessionKey:`${wsKey}__run-one`,status:'running',members:[{id:'root',name:'Root',status:'waiting'}]});
  assert.equal(snapshot.frames.some(f=>f.type==='state'),false);
  assert.ok(snapshot.frames.filter(f=>f.type==='event').every(f=>!Number.isNaN(Date.parse(f.event.timestamp))));
  assert.ok(snapshot.frames.some(f=>f.type==='event'&&f.event.data?.argsPreview==='report.txt'));
  assert.doesNotMatch(JSON.stringify(snapshot),/qa-model-credential-123|secret123456789|abcdefghijklmnop|secret-auth-tok|secret-raw-tok|resultPreview|arguments/);
  const runsResp=await rpc('listRecentRuns');
  assert.equal(runsResp.status,200);
  const runsBody=await runsResp.json();
  assert.equal(runsBody.result.length,2);
  assert.deepEqual(runsBody.result[0],{runId:'run-one',workspaceKey:wsKey,workspaceName:wsName,sessionKey:`${wsKey}__run-one`,goal:'first [redacted]',status:'completed',updatedAt:'2026-01-01T00:00:00Z',totalTokens:2468,minions:2});
  assert.equal(runsBody.result[0].directory,undefined);
  assert.equal(runsBody.result[0].authToken,undefined);
  assert.equal(runsBody.result[0].token,undefined);
  assert.doesNotMatch(JSON.stringify(runsBody),/qa-model-credential-123|secret-auth-tok|secret-raw-tok|\.clawminions\/runs/);
  const artifact=await rpc('readWorkspaceFile',{path:'report.txt'});assert.equal(artifact.status,200);const body=JSON.stringify(await artifact.json());assert.match(body,/public report/);assert.doesNotMatch(body,/qa-model-credential-123/);
  assert.notEqual((await rpc('readWorkspaceFile',{path:'failed.txt'})).status,200);
  assert.notEqual((await rpc('readWorkspaceFile',{path:'secret.txt'})).status,200);
  assert.equal((await rpc('sendFromUser',{content:'phone'},'run-one')).status,200);
  const after=await (await fetch(address+'/v1/snapshot',{headers})).json();assert.match(JSON.stringify(after),/echo phone/);
  await pc('switchSessionToRun',{runIdOrDir:'run-two'});
  assert.equal((await rpc('sendFromUser',{content:'wrong'},'run-one')).status,409);
  assert.equal((await rpc('stop',{},'run-two')).status,200);
  const stopped=await (await fetch(address+'/v1/snapshot',{headers})).json();
  assert.deepEqual(stopped.frames.find(f=>f.type==='session_snapshot'),{type:'session_snapshot',runId:'run-two',workspaceKey:wsKey,sessionKey:`${wsKey}__run-two`,status:'stopped',members:[{id:'root',name:'Root',status:'stopped'}]});
  assert.doesNotMatch(JSON.stringify(stopped),/secret-state-key|private-member-key|secret-stop-key|private prompt|private output/);
  assert.equal((await rpc('startGoal',{goal:'phone task'},'run-two')).status,200);
  assert.equal((await rpc('startGoal',{},'run-two')).status,400);
  assert.equal((await rpc('startNewSession',{},'run-two')).status,200);
  assert.equal((await rpc('startNewSession',{workspace:'/outside'},'run-new')).status,400);
  await pc('revokeLanClient',{clientId:credentials.clientId});
  assert.equal((await fetch(address+'/v1/snapshot',{headers})).status,401);
  await pc('stopLan');
  await assert.rejects(fetch(address+'/v1/snapshot',{headers}));
});

test('standby PC without an active run emits empty runId and accepts session selection and new goals', { timeout: 20000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-lan-standby-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `export async function openBackend(options) {
    let listener, stateListener;
    const bridge = {
      workspace: options.workspace,
      runDir: '',
      models: [],
      onEvent: fn => { listener = fn; return () => {}; },
      onState: fn => { stateListener = fn; return () => {}; },
      listRecentRuns: async () => [{ runId: 'run-hist', goal: 'Historical task', status: 'completed', updatedAt: new Date().toISOString(), directory: options.workspace + '/.clawminions/runs/run-hist', totalTokens: 987, minions: 1 }],
      getSessionReplayEvents: () => [{ type: 'runtime.start', runId: 'run-hist', minionId: 'root', timestamp: new Date().toISOString(), data: { goal: 'Historical task' } }],
      switchSessionToRun: async id => {
        bridge.runDir = options.workspace + '/' + id;
        stateListener?.({ status: 'completed', minions: [{ id: 'root', name: 'orchestrator', status: 'idle' }] });
      },
      startGoal: async goal => {
        bridge.runDir = options.workspace + '/run-fresh';
        listener?.({ type: 'runtime.start', runId: 'run-fresh', minionId: 'root', timestamp: new Date().toISOString(), data: { goal } });
      },
      startNewSession: async () => { bridge.runDir = ''; },
    };
    return { bridge, close: async () => {} };
  }`);
  const child = spawn(process.execPath, [resolve('desktop/bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  async function waitFor(predicate) {
    for (;;) {
      const { done, value } = await iterator.next();
      assert.equal(done, false);
      const frame = JSON.parse(value);
      if (predicate(frame)) return frame;
    }
  }
  await waitFor(f => f.type === 'ready');
  let id = 0;
  async function pc(method, params = {}) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
    const frame = await waitFor(f => f.id === key);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }
  const status = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  assert.equal(status.enabled, true);
  const address = 'http://127.0.0.1:' + status.port;
  const { token } = await (await fetch(address + '/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairing.code }) })).json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const runs = await (await fetch(address + '/v1/runs', { headers })).json();
  assert.deepEqual(runs.recentRuns.map(run => run.runId), ['run-hist']);
  const snap = await (await fetch(address + '/v1/snapshot', { headers })).json();
  const readyFrame = snap.frames.find(f => f.type === 'ready');
  assert.equal(readyFrame.payload.recentRuns.length, 1);
  assert.equal(readyFrame.payload.recentRuns[0].runId, 'run-hist');
  assert.equal(readyFrame.payload.recentRuns[0].totalTokens, 987);
  assert.equal(readyFrame.payload.recentRuns[0].directory, undefined);
  const sessionFrame = snap.frames.find(f => f.type === 'session_snapshot');
  assert.equal(sessionFrame.runId, '');
  const sw = await fetch(address + '/v1/rpc', { method: 'POST', headers, body: JSON.stringify({ id: 'sw-1', method: 'switchSessionToRun', params: { runIdOrDir: 'run-hist' }, expectedRunId: '' }) });
  assert.equal(sw.status, 200);
  const after = await (await fetch(address + '/v1/snapshot', { headers })).json();
  assert.equal(after.frames.find(f => f.type === 'session_snapshot').runId, 'run-hist');
  await pc('stopLan');
});

test('LAN settings RPCs redact profile apiKey, preserve keepExistingApiKey, update limits/compact and deleteRun', { timeout: 20000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-lan-settings-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const { mkdir, readFile } = await import('node:fs/promises');
  const modelsDir = join(scratch, '.clawminions', 'models');
  const runDelDir = join(scratch, '.clawminions', 'runs', 'run-del');
  await mkdir(modelsDir, { recursive: true });
  await mkdir(runDelDir, { recursive: true });
  const profileFile = join(modelsDir, 'main.json');
  await writeFile(profileFile, JSON.stringify({
    name: 'Main Profile',
    defaultModel: 'default',
    apiKey: 'sk-super-secret-profile-key',
    baseUrl: 'https://api.example.com/v1',
    protocol: 'openai-chat',
    models: {
      default: { model: 'gpt-5', apiKey: 'sk-alias-secret-key', contextWindowTokens: 128000 },
    },
  }, null, 2));
  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `import { readFileSync } from 'node:fs';
  import { join } from 'node:path';
  export function getProjectClawDir(ws) { return join(ws, '.clawminions'); }
  export function getGlobalClawDir() { return ${JSON.stringify(join(scratch, '.clawminions'))}; }
  export async function openBackend(options) {
    const ws = options.workspace;
    let limits = { limits: { maxConcurrent: 4, maxTokens: 100000 } };
    let compact = {
      global: { enabled: true, thresholdPercent: 85, maxRequests: 0 },
      project: {},
      globalFile: join(ws, '.clawminions', 'compact.json'),
      projectFile: join(ws, '.clawminions', 'compact.json'),
    };
    const runs = [{ runId: 'run-del', goal: 'Old run', status: 'completed', updatedAt: '2026-01-01T00:00:00Z', directory: join(ws, '.clawminions', 'runs', 'run-del') }];
    const loadProfile = () => {
      const doc = JSON.parse(readFileSync(join(ws, '.clawminions', 'models', 'main.json'), 'utf8'));
      return [{ id: 'main', name: doc.name || 'main', source: 'project', filePath: join(ws, '.clawminions', 'models', 'main.json'), defaultModel: doc.defaultModel, aliases: Object.keys(doc.models || {}), models: doc.models, ready: true, missingEnv: [], active: true }];
    };
    const bridge = {
      workspace: ws,
      runDir: '',
      models: { default: { description: 'Primary', contextWindowTokens: 128000 } },
      onEvent: () => () => {},
      onState: () => () => {},
      listRecentRuns: async () => runs,
      listModelProfiles: () => loadProfile(),
      reloadResources: async () => ({ plugins: [], mcp: [], skills: [], warnings: [] }),
      switchModelProfile: async (profileId, opts) => {
        const list = loadProfile();
        const found = list.find(p => p.id === profileId) || list[0];
        return { ...found, description: 'syncAll=' + String(opts?.syncAllModels) };
      },
      getLimitsConfig: () => limits,
      updateLimitsConfig: async (patch) => {
        limits = { ...limits, ...patch, limits: { ...(limits.limits || {}), ...(patch.limits || {}) } };
        return limits;
      },
      getCompactConfig: async () => compact,
      updateCompactConfig: async (scope, value) => {
        compact = { ...compact, [scope]: { ...compact[scope], ...value } };
        return compact[scope];
      },
      stopSession: async (runId) => {
        const idx = runs.findIndex(r => r.runId === runId);
        if (idx >= 0) runs.splice(idx, 1);
        return false;
      },
    };
    return { bridge, close: async () => {} };
  }`);
  const child = spawn(process.execPath, [resolve('desktop/bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  async function waitFor(predicate) {
    for (;;) {
      const { done, value } = await iterator.next();
      assert.equal(done, false);
      const frame = JSON.parse(value);
      if (predicate(frame)) return frame;
    }
  }
  await waitFor(f => f.type === 'ready');
  let id = 0;
  async function pc(method, params = {}) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
    const frame = await waitFor(f => f.id === key);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }
  const status = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const address = 'http://127.0.0.1:' + status.port;
  const { token } = await (await fetch(address + '/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairing.code }) })).json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const rpc = async (method, params = {}) => {
    const res = await fetch(address + '/v1/rpc', { method: 'POST', headers, body: JSON.stringify({ id: String(++id), method, params }) });
    return { status: res.status, body: await res.json() };
  };

  // 1. getModelProfileRaw: strips plaintext apiKey & apiKeyEnv? keeps apiKeyEnv, sets hasApiKey: true
  const rawRes = await rpc('getModelProfileRaw', { id: 'main' });
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.body.result.hasApiKey, true);
  assert.equal(rawRes.body.result.raw.hasApiKey, true);
  assert.equal(rawRes.body.result.raw.models.default.hasApiKey, true);
  assert.equal(rawRes.body.result.raw.apiKey, undefined);
  assert.equal(rawRes.body.result.raw.models.default.apiKey, undefined);
  assert.doesNotMatch(JSON.stringify(rawRes.body), /sk-super-secret-profile-key|sk-alias-secret-key/);

  // 2. saveModelProfile with keepExistingApiKey: true retains existing keys on disk without sending plaintext
  const saveRes = await rpc('saveModelProfile', {
    id: 'main',
    scope: 'project',
    previousId: 'main',
    previousScope: 'project',
    keepExistingApiKey: true,
    profile: {
      name: 'Main Updated',
      defaultModel: 'default',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai-chat',
      models: { default: { model: 'gpt-5-mini', contextWindowTokens: 128000 } },
    },
  });
  assert.equal(saveRes.status, 200);
  assert.doesNotMatch(JSON.stringify(saveRes.body), /sk-super-secret-profile-key|sk-alias-secret-key/);
  const savedOnDisk = JSON.parse(await readFile(profileFile, 'utf8'));
  assert.equal(savedOnDisk.name, 'Main Updated');
  assert.equal(savedOnDisk.apiKey, 'sk-super-secret-profile-key');
  assert.equal(savedOnDisk.models.default.apiKey, 'sk-alias-secret-key');
  assert.equal(savedOnDisk.models.default.model, 'gpt-5-mini');

  // 3. updateLimitsConfig updates limits without expectedRunId
  const limRes = await rpc('updateLimitsConfig', { patch: { maxSteps: 0, limits: { maxConcurrent: 6, maxTokens: 200000, maxTurns: 0 } }, persist: false });
  assert.equal(limRes.status, 200);
  assert.equal(limRes.body.result.maxSteps, 0);
  assert.equal(limRes.body.result.limits.maxConcurrent, 6);
  assert.equal(limRes.body.result.limits.maxTokens, 200000);
  assert.equal(limRes.body.result.limits.maxTurns, 0);

  // 3b. switchModelProfile forwards boolean syncAllModels on both desktop & LAN RPCs
  const swLanFalse = await rpc('switchModelProfile', { profileId: 'main', syncAllModels: false });
  assert.equal(swLanFalse.status, 200);
  assert.equal(swLanFalse.body.result.description, 'syncAll=false');
  const swPcTrue = await pc('switchModelProfile', { profileId: 'main', syncAllModels: true });
  assert.equal(swPcTrue.description, 'syncAll=true');

  // 4. updateCompactConfig returns full projected compact settings without local file paths
  const cmpRes = await rpc('updateCompactConfig', { scope: 'global', value: { enabled: true, thresholdPercent: 75, maxRequests: 12 } });
  assert.equal(cmpRes.status, 200);
  assert.equal(cmpRes.body.result.global.thresholdPercent, 75);
  assert.equal(cmpRes.body.result.global.maxRequests, 12);
  assert.equal(cmpRes.body.result.globalFile, 'global');
  assert.doesNotMatch(JSON.stringify(cmpRes.body), /\.clawminions/);

  // 5. deleteRun removes the run directory and refreshes recentRuns
  const delRes = await rpc('deleteRun', { runId: 'run-del' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.result.ok, true);
  const runsAfter = await rpc('listRecentRuns');
  assert.equal(runsAfter.status, 200);
  assert.equal(runsAfter.body.result.length, 0);

  await pc('stopLan');
});

test('LAN stateless per-run endpoints isolate PC focus and mobile session streams without session_reset', { timeout: 20000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-lan-stateless-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `import { join } from 'node:path';
  export function getProjectClawDir(ws) { return join(ws, '.clawminions'); }
  export async function openBackend(options) {
    const ws = options.workspace;
    let onRunEvent;
    let onEvent;
    const states = new Map([
      ['run-a', { runId: 'run-a', goal: 'PC task A', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }], touchedByMinion: {} }],
      ['run-b', { runId: 'run-b', goal: 'Mobile task B', status: 'completed', minions: [{ id: 'root', name: 'root', status: 'done' }], touchedByMinion: { root: ['notes.md'] } }],
    ]);
    const eventsByRun = new Map([
      ['run-a', [{ type: 'runtime.start', runId: 'run-a', minionId: 'root', timestamp: '2026-01-01T00:00:00Z', data: { goal: 'PC task A' } }]],
      ['run-b', [{ type: 'runtime.start', runId: 'run-b', minionId: 'root', timestamp: '2026-01-01T00:00:01Z', data: { goal: 'Mobile task B' } }]],
    ]);
    let focusRunId = 'run-a';
    const runs = [
      { runId: 'run-a', goal: 'PC task A', status: 'running', updatedAt: '2026-01-01T00:00:02Z', directory: join(ws, '.clawminions', 'runs', 'run-a') },
      { runId: 'run-b', goal: 'Mobile task B', status: 'completed', updatedAt: '2026-01-01T00:00:01Z', directory: join(ws, '.clawminions', 'runs', 'run-b') },
    ];
    const emitBoth = (ev) => {
      eventsByRun.get(ev.runId)?.push(ev);
      onRunEvent?.(ev);
      if (ev.runId === focusRunId) onEvent?.(ev);
    };
    const bridge = {
      workspace: ws,
      runDir: join(ws, '.clawminions', 'runs', 'run-a'),
      models: { default: { description: 'Primary' } },
      onEvent: fn => { onEvent = fn; return () => {}; },
      onRunEvent: fn => { onRunEvent = fn; return () => {}; },
      onState: () => () => {},
      onRunState: () => () => {},
      listRecentRuns: async () => runs,
      getRunningRunIds: () => ['run-a'],
      getRunSnapshot: async (runId) => ({
        runId,
        runDir: join(ws, '.clawminions', 'runs', runId),
        state: states.get(runId),
        events: [...(eventsByRun.get(runId) || [])],
        running: runId === 'run-a',
      }),
      continueRun: async (followUp, opts) => {
        const target = opts?.runId || focusRunId;
        if (!opts?.detached) focusRunId = target;
        emitBoth({ type: 'user.message', runId: 'run-a', minionId: 'root', timestamp: new Date().toISOString(), data: { content: 'noise on A' } });
        emitBoth({ type: 'user.message', runId: target, minionId: 'root', timestamp: new Date().toISOString(), data: { content: followUp } });
        return target;
      },
      sendFromUser: (content, _targetId, runId) => {
        const target = runId || focusRunId;
        emitBoth({ type: 'user.message', runId: target, minionId: 'root', timestamp: new Date().toISOString(), data: { content } });
      },
      startGoal: async (goal, opts) => {
        const newId = 'run-c';
        states.set(newId, { runId: newId, goal, status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }], touchedByMinion: {} });
        eventsByRun.set(newId, [{ type: 'runtime.start', runId: newId, minionId: 'root', timestamp: new Date().toISOString(), data: { goal } }]);
        runs.unshift({ runId: newId, goal, status: 'running', updatedAt: new Date().toISOString(), directory: join(ws, '.clawminions', 'runs', newId) });
        if (!opts?.detached) { focusRunId = newId; bridge.runDir = join(ws, '.clawminions', 'runs', newId); }
        return newId;
      },
    };
    return { bridge, close: async () => {} };
  }`);
  const child = spawn(process.execPath, [resolve('desktop/bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  const seenPcFrames = [];
  async function waitFor(predicate) {
    for (;;) {
      const { done, value } = await iterator.next();
      assert.equal(done, false);
      const frame = JSON.parse(value);
      seenPcFrames.push(frame);
      if (predicate(frame)) return frame;
    }
  }
  await waitFor(f => f.type === 'ready');
  let id = 0;
  async function pc(method, params = {}) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
    const frame = await waitFor(f => f.id === key);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }
  const status = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const address = 'http://127.0.0.1:' + status.port;
  const { token } = await (await fetch(address + '/v1/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairing.code }) })).json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  // 1. Mobile lists all runs independently via GET /v1/runs
  const runsRes = await (await fetch(address + '/v1/runs', { headers })).json();
  assert.deepEqual(runsRes.recentRuns.map(r => r.runId), ['run-a', 'run-b']);
  // 2. Mobile reads run-b snapshot statelessly without disturbing PC focus
  const snapB = await (await fetch(address + '/v1/runs/run-b/snapshot', { headers })).json();
  assert.equal(snapB.runId, 'run-b');
  assert.equal(snapB.state.type, 'session_snapshot');
  assert.equal(snapB.state.status, 'completed');
  assert.equal(snapB.state.members[0].id, 'root');
  assert.equal(snapB.events.length, 1);
  assert.equal(snapB.events[0].data.goal, 'Mobile task B');
  const ac = new AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(address + '/v1/stream?runId=run-b', { headers: { Authorization: 'Bearer ' + token }, signal: ac.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  async function nextSse() {
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const ev = block.split('\n').find(l => l.startsWith('event:'))?.slice(6).trim();
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
        if (data) return { event: ev, data: JSON.parse(data) };
      }
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buf += dec.decode(value, { stream: true });
    }
  }
  const synced = await nextSse();
  assert.equal(synced.event, 'synced');
  assert.equal(synced.data.runId, 'run-b');
  // 4. Mobile continues run-b statelessly (no expectedRunId needed) -> emits event on run-a AND run-b
  const contRes = await fetch(address + '/v1/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'cont-b', method: 'continueRun', params: { runId: 'run-b', followUp: 'mobile follow up' } }),
  });
  let gotRunBEvent = false;
  for (let i = 0; i < 4; i++) {
    const msg = await nextSse();
    const frame = msg.data?.frame ?? msg.data;
    if (msg.event === 'frame' && frame?.type === 'event') {
      assert.equal(frame.runId, 'run-b', 'run-a event must never leak into run-b stream');
      assert.equal(frame.event.data.content, 'mobile follow up');
      gotRunBEvent = true;
      break;
    }
  }
  assert.equal(gotRunBEvent, true);
  // 5. Mobile starts a detached new goal and gets back new runId without resetting PC
  const startRes = await fetch(address + '/v1/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'start-c', method: 'startGoal', params: { goal: 'Brand new mobile task' } }),
  });
  assert.equal(startRes.status, 200);
  const startJson = await startRes.json();
  assert.equal(startJson.result.runId, 'run-c');

  // 6. PC never received session_reset during any of mobile's independent actions
  assert.equal(seenPcFrames.some(f => f.type === 'session_reset'), false);
  await pc('stopLan');
});

test('desktop subscribeRun filters background stdout frames, replays sinceSeq gap, and isolates artifacts per run', { timeout: 20000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-sub-run-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, 'a-file.txt'), 'from run a\n');
  await writeFile(join(scratch, 'b-file.txt'), 'from run b\n');
  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `import { join } from 'node:path';
  export function getProjectClawDir(ws) { return join(ws, '.clawminions'); }
  export async function openBackend(options) {
    const ws = options.workspace;
    let onRunEvent;
    let onRunState;
    const states = new Map([
      ['run-a', { runId: 'run-a', goal: 'Task A', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }], touchedByMinion: { root: ['a-file.txt'] } }],
      ['run-b', { runId: 'run-b', goal: 'Task B', status: 'running', minions: [{ id: 'root', name: 'root', status: 'running' }], touchedByMinion: { root: ['b-file.txt'] } }],
    ]);
    const eventsByRun = new Map([
      ['run-a', [
        { type: 'runtime.start', runId: 'run-a', seq: 1, minionId: 'root', timestamp: '2026-01-01T00:00:00Z', data: { goal: 'Task A' } },
        { type: 'user.message', runId: 'run-a', seq: 2, minionId: 'root', timestamp: '2026-01-01T00:00:01Z', data: { content: 'gap-event-2' } },
      ]],
      ['run-b', [
        { type: 'runtime.start', runId: 'run-b', seq: 1, minionId: 'root', timestamp: '2026-01-01T00:00:00Z', data: { goal: 'Task B' } },
      ]],
    ]);
    const bridge = {
      workspace: ws,
      runDir: '',
      models: { default: { description: 'Primary' } },
      onEvent: () => () => {},
      onRunEvent: fn => { onRunEvent = fn; return () => {}; },
      onState: () => () => {},
      onRunState: fn => { onRunState = fn; return () => {}; },
      listRecentRuns: async () => [
        { runId: 'run-a', goal: 'Task A', status: 'running', updatedAt: '2026-01-01T00:00:02Z', directory: join(ws, '.clawminions', 'runs', 'run-a') },
        { runId: 'run-b', goal: 'Task B', status: 'running', updatedAt: '2026-01-01T00:00:01Z', directory: join(ws, '.clawminions', 'runs', 'run-b') },
      ],
      listActiveRunIds: () => ['run-a', 'run-b'],
      getRunSnapshot: async (runId) => {
        const list = eventsByRun.get(runId) || [];
        return {
          runId,
          runDir: join(ws, '.clawminions', 'runs', runId),
          state: states.get(runId),
          events: [...list],
          lastSeq: list.reduce((m, e) => Math.max(m, e.seq || 0), 0),
          running: true,
        };
      },
      getRunEventsSince: (runId, sinceSeq) => {
        const list = eventsByRun.get(runId) || [];
        return list.filter(ev => typeof ev.seq === 'number' && ev.seq > sinceSeq);
      },
      sendFromUser: (content, _targetId, runId) => {
        const list = eventsByRun.get(runId);
        const nextSeq = (list?.at(-1)?.seq || 0) + 1;
        const ev = { type: 'user.message', runId, seq: nextSeq, minionId: 'root', timestamp: new Date().toISOString(), data: { content } };
        list?.push(ev);
        onRunEvent?.(ev);
        onRunState?.(runId, states.get(runId));
      },
    };
    return { bridge, close: async () => {} };
  }`);

  const child = spawn(process.execPath, [resolve('desktop/bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const iterator = lines[Symbol.asyncIterator]();
  const captured = [];
  async function waitFor(predicate) {
    for (;;) {
      const { done, value } = await iterator.next();
      assert.equal(done, false);
      const frame = JSON.parse(value);
      captured.push(frame);
      if (predicate(frame)) return frame;
    }
  }
  await waitFor(f => f.type === 'ready');
  let id = 0;
  async function pc(method, params = {}) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
    const frame = await waitFor(f => f.id === key);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }

  // 1. getRunSnapshot returns lastSeq and records per-run artifacts
  const snapA = await pc('getRunSnapshot', { runId: 'run-a' });
  assert.equal(snapA.lastSeq, 2);
  const snapB = await pc('getRunSnapshot', { runId: 'run-b' });
  assert.equal(snapB.lastSeq, 1);

  // 2. subscribeRun(run-a, sinceSeq=1) replays gap event seq=2 via events_batch
  captured.length = 0;
  const subA = await pc('subscribeRun', { runId: 'run-a', sinceSeq: 1 });
  assert.equal(subA.runId, 'run-a');
  const gapBatch = captured.find(f => f.type === 'events_batch' && f.runId === 'run-a');
  assert.ok(gapBatch, 'expected gap events_batch for run-a');
  assert.deepEqual(gapBatch.events.map(e => e.seq), [2]);

  // 3. While subscribed to run-a, background events/states from run-b MUST NOT be forwarded to stdout
  captured.length = 0;
  await pc('sendFromUser', { runId: 'run-b', content: 'bg-only-b' });
  await pc('sendFromUser', { runId: 'run-a', content: 'fg-only-a' });
  assert.equal(captured.some(f => (f.type === 'event' || f.type === 'state') && f.runId === 'run-b'), false);
  assert.equal(captured.some(f => f.type === 'event' && f.runId === 'run-a' && f.event?.data?.content === 'fg-only-a'), true);

  // 4. LAN artifact isolation: run-a can read a-file.txt, CANNOT read b-file.txt when scoped to run-a
  const lanStatus = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const address = 'http://127.0.0.1:' + lanStatus.port;
  const { token } = await (await fetch(address + '/v1/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: lanStatus.pairing.code }),
  })).json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const rpc = async (method, params = {}) => {
    const res = await fetch(address + '/v1/rpc', { method: 'POST', headers, body: JSON.stringify({ id: String(++id), method, params }) });
    return { status: res.status, body: await res.json() };
  };
  const okRead = await rpc('readWorkspaceFile', { path: 'a-file.txt', runId: 'run-a' });
  assert.equal(okRead.status, 200);
  assert.match(okRead.body.result.content, /from run a/);
  const crossRead = await rpc('readWorkspaceFile', { path: 'b-file.txt', runId: 'run-a' });
  assert.notEqual(crossRead.status, 200);
  await pc('stopLan');
});

test('bridge routes stopMinion, retryMinion, compactMinion, exportRunArchive/importRunArchive and gates LAN boundaries', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-batch-b-'));
  const ws = join(scratch, 'ws');
  const { mkdir, readFile } = await import('node:fs/promises');
  await mkdir(join(ws, '.clawminions', 'runs', 'run-x'), { recursive: true });
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const sdk = join(scratch, 'sdk.mjs');
  await writeFile(sdk, `
    import { join } from 'node:path';
    export const redactSecrets = v => v;
    export const getGlobalClawDir = () => join(${JSON.stringify(scratch)}, 'global');
    export async function openBackend(options) {
      const calls = [];
      let listener = () => {};
      const bridge = {
        workspace: options.workspace,
        runDir: join(options.workspace, '.clawminions', 'runs', 'run-x'),
        models: {},
        listModelProfiles: () => [],
        listRecentRuns: async () => [{ runId: 'run-x', goal: 'Test X', status: 'running', updatedAt: '2026-12-18T00:00:00Z' }],
        listActiveRunIds: () => ['run-x'],
        onEvent: fn => { listener = fn; return () => {}; },
        onRunEvent: fn => { listener = fn; return () => {}; },
        onState: () => () => {},
        onRunState: () => () => {},
        getRunSnapshot: async runId => ({ runId, runDir: join(options.workspace, '.clawminions', 'runs', runId), state: { minions: [] }, events: [], running: true, lastSeq: 0 }),
        stopMinion: async (targetId, reason, runId) => {
          calls.push({ op: 'stopMinion', targetId, reason, runId });
          return { ok: true, minionId: targetId, wasRunning: true };
        },
        retryMinion: async (targetId, runId) => {
          calls.push({ op: 'retryMinion', targetId, runId });
          if (targetId === 'boom') throw new Error('retry exploded');
          return { ok: true, minionId: targetId, runId: runId || 'run-x' };
        },
        compactMinion: async (targetId, opts) => {
          calls.push({ op: 'compactMinion', targetId, opts });
          return { minionId: targetId || 'minion-0', applied: true, before: 8000, after: 2000 };
        },
        exportRunArchive: async (runId, directory) => {
          calls.push({ op: 'exportRunArchive', runId, directory });
          return { schema: 'clawminions.run-archive', version: 1, exportedAt: '2026-12-18T00:00:00Z', appVersion: '0.2.0', runId, meta: { runId, goal: 'Test X' }, state: {}, events: [] };
        },
        importRunArchive: async (archive) => {
          calls.push({ op: 'importRunArchive', schema: archive?.schema, runId: archive?.runId });
          return { runId: (archive?.runId || 'imported') + '-copy', goal: archive?.meta?.goal || 'Test X', status: 'completed', updatedAt: '2026-12-18T00:00:00Z' };
        },
        getLimitsConfig: () => ({}),
        getResourceStatus: () => ({ plugins: [], mcp: [], skills: [], warnings: [] }),
        listPluginCommands: () => [],
        stop: () => {},
        runPluginCommand: async () => ({ output: JSON.stringify(calls), notifications: [] }),
      };
      return { bridge, close: async () => {} };
    }
  `);

  const child = spawn(process.execPath, [resolve('desktop/bridge/server.mjs'), '--workspace', ws, '--cli-entry', sdk], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } });
  t.after(() => child.kill());
  const rl = createInterface({ input: child.stdout });
  const it = rl[Symbol.asyncIterator]();
  const seen = [];
  async function waitFor(pred, timeoutMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const { value, done } = await it.next();
      assert.equal(done, false, 'bridge stdout closed unexpectedly');
      const frame = JSON.parse(value);
      seen.push(frame);
      if (pred(frame)) return frame;
    }
    throw new Error('timed out waiting for frame');
  }
  await waitFor(f => f.type === 'ready');
  let id = 0;
  async function requestFrame(method, params) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, method, params }) + '\n');
    return waitFor(f => f.id === key);
  }
  async function pc(method, params = {}) {
    const frame = await requestFrame(method, params);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }

  // 1. Desktop stopMinion / retryMinion / compactMinion
  const stopRes = await pc('stopMinion', { runId: 'run-x', targetId: 'minion-1', reason: 'pause one' });
  assert.deepEqual(stopRes, { ok: true, minionId: 'minion-1', wasRunning: true });

  const retryRes = await pc('retryMinion', { runId: 'run-x', targetId: 'minion-1' });
  assert.equal(retryRes.ok, true);

  const retryBoom = await requestFrame('retryMinion', { runId: 'run-x', targetId: 'boom' });
  assert.equal(retryBoom.ok, false);
  assert.match(retryBoom.error, /retry exploded/);
  assert.ok(!seen.some(f => f.type === 'bridge_error' && f.runId === 'run-x'));

  const cmpRes = await pc('compactMinion', { runId: 'run-x', targetId: 'minion-1', resumeAfter: true });
  assert.equal(cmpRes.applied, true);
  assert.equal(cmpRes.before, 8000);

  // 2. Desktop exportRunArchive (both memory and outputPath) + importRunArchive (filePath & archive)
  const memExport = await pc('exportRunArchive', { runId: 'run-x' });
  assert.equal(memExport.suggestedName, 'run-x.clawrun.json');
  assert.equal(memExport.archive.schema, 'clawminions.run-archive');

  const outPath = join(scratch, 'exported.clawrun.json');
  const diskExport = await pc('exportRunArchive', { runId: 'run-x', outputPath: outPath });
  assert.equal(diskExport.path, outPath);
  const savedJson = JSON.parse(await readFile(outPath, 'utf8'));
  assert.equal(savedJson.runId, 'run-x');

  const impDisk = await pc('importRunArchive', { filePath: outPath });
  assert.equal(impDisk.ok, true);
  assert.equal(impDisk.run.runId, 'run-x-copy');

  const impMem = await pc('importRunArchive', { archive: memExport.archive });
  assert.equal(impMem.ok, true);
  assert.equal(impMem.run.runId, 'run-x-copy');

  // 3. LAN boundaries: stopMinion/retryMinion/compactMinion allowed; export/import forbidden
  const status = await pc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const address = 'http://127.0.0.1:' + status.port;
  const { token } = await (await fetch(address + '/v1/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: status.pairing.code }),
  })).json();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const rpc = async (method, params = {}) => {
    const res = await fetch(address + '/v1/rpc', { method: 'POST', headers, body: JSON.stringify({ id: String(++id), method, params }) });
    return { status: res.status, body: await res.json() };
  };

  assert.equal((await rpc('stopMinion', { runId: 'run-x', targetId: 'minion-1' })).status, 200);
  assert.equal((await rpc('retryMinion', { runId: 'run-x', targetId: 'minion-1' })).status, 200);
  const rejected = await rpc('retryMinion', { runId: 'run-x', targetId: 'boom' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'RPC_ERROR');
  assert.doesNotMatch(rejected.body.error.message, /retry exploded/);
  assert.equal((await rpc('compactMinion', { runId: 'run-x', targetId: 'minion-1' })).status, 200);
  assert.equal((await rpc('exportRunArchive', { runId: 'run-x' })).status, 403);
  assert.equal((await rpc('importRunArchive', { archive: memExport.archive })).status, 403);

  await pc('stopLan');
});
