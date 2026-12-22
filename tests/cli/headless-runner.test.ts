import test from 'node:test';
import assert from 'node:assert/strict';
import { runHeadlessCli, type RunHeadlessOptions } from '../../src/cli/headless-runner.js';

test('headless prints each new envelope in order, independent of completion, pause and stop reason', async t => {
  let stdout = '', stderr = '';
  t.mock.method(process.stdout, 'write', (s: string) => { stdout += s; return true; });
  t.mock.method(process.stderr, 'write', (s: string) => { stderr += s; return true; });
  for (const status of ['completed', 'waiting', 'stopped']) {
    stdout = ''; stderr = '';
    const old = [{ id: '1', content: 'historical' }];
    let messages = old;
    const session = {
      runtime: {
        getUserMessages: () => messages,
        list: () => [],
        continueRun: async () => {
          const sent = [
            { id: '2', content: 'repeat' },
            { id: '3', content: 'repeat', attachments: [{ uri: 'result.png' }] },
            { id: '4', content: 'last' },
          ];
          messages = status === 'completed' ? sent : [...old, ...sent];
          return { status, output: 'last', reason: 'turn-limit', question: 'Which branch?' };
        },
      },
      telemetry: { finish: async () => ({ usage: { totalTokens: 0 }, estimatedCost: null, elapsedMs: 2 }) },
      stateDirectory: 'run-dir', runLogPath: 'run.log',
    };
    const code = await runHeadlessCli({
      goal: 'next', isInteractive: false, verbose: false, hydratedState: { status: 'completed' },
      initRunSession: async () => session, resources: { activeLimitsConfig: {} },
    } as unknown as RunHeadlessOptions);
    assert.equal(code, status === 'completed' ? 0 : 2);
    const beforeSummary = stdout.split('Summary:')[0]!.trim().split(/\n+/);
    assert.deepEqual(beforeSummary, ['repeat', 'repeat', '[image: result.png]', 'last',
      ...(status === 'waiting' ? ['[Question] Which branch?'] : status === 'stopped' ? ['turn-limit'] : [])]);
    if (status === 'waiting') assert.match(stderr, /resume "run-dir"/);
    else assert.equal(stderr, '');
  }
});
