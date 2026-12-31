import test from 'node:test';
import assert from 'node:assert/strict';
import { runHeadlessCli, type RunHeadlessOptions } from '../../src/cli/headless-runner.js';

test('headless prints each new envelope in order, independent of completion, pause and stop reason', async t => {
  let stdout = '', stderr = '';
  t.mock.method(process.stdout, 'write', (s: string) => { stdout += s; return true; });
  t.mock.method(process.stderr, 'write', (s: string) => { stderr += s; return true; });
  const note = `attachment://${'a'.repeat(64)}.txt`;
  for (const status of ['completed', 'waiting', 'stopped']) {
    stdout = ''; stderr = '';
    const messages = [
      { id: '2', content: 'repeat' },
      { id: '3', content: 'repeat', attachments: [{ uri: 'result.png' }] },
      { id: '3b', content: '[Attachments]', attachments: [{ uri: note, mime: 'text/plain' }] },
      { id: '4', content: 'last' },
    ];
    const code = await runHeadlessCli({
      goal: 'next', isInteractive: false,
      run: {
        status: 'completed', stop: () => {},
        submit: async () => ({ completion: Promise.resolve({ status, output: 'last', reason: 'turn-limit', question: 'Which branch?', messages }) }),
        summary: () => ({
          summary: { usage: { totalTokens: 0 }, estimatedCost: null, elapsedMs: 2 },
          stateDirectory: 'run-dir', logPath: 'run.log', minionsCount: 0,
        }),
      },
    } as unknown as RunHeadlessOptions);
    assert.equal(code, status === 'completed' ? 0 : 2);
    const beforeSummary = stdout.split('Summary:')[0]!.trim().split(/\n+/);
    assert.deepEqual(beforeSummary, ['repeat', 'repeat', '[image: result.png]', `[text: ${note}]`, 'last',
      ...(status === 'waiting' ? ['[Question] Which branch?'] : status === 'stopped' ? ['turn-limit'] : [])]);
    if (status === 'waiting') assert.match(stderr, /resume "run-dir"/);
    else assert.equal(stderr, '');
  }
});
