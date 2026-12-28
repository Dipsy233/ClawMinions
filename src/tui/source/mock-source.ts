import type { CapabilityGrantView, RawEvent } from '../../shared/view/index.js';
import type { RunSource } from './types.js';

interface Step { dt: number; ev: RawEvent[] }

const GOAL = '给官网加个暗色模式，顺便把移动端导航修好';

const g = (name: string, delegable = false, deferred = false): CapabilityGrantView => ({ name, delegable, deferred });

const ROOT_CAPS = [
  g('workspace.read', true), g('workspace.write', true), g('workspace.edit', true),
  g('workspace.list', true), g('workspace.search', true), g('workspace.shell', true),
  g('org.list', true), g('org.spawn', true),
  g('org.configure', true), g('org.retire', true),
  g('org.send', true), g('org.wait', true), g('sleep', true),
  g('mcp.figma.inspect', true, true),
];
const WORKER_CAPS = [g('workspace.read'), g('workspace.write'), g('workspace.edit'), g('workspace.search'), g('org.send'), g('sleep')];
const HR_CAPS = [g('org.spawn', true), g('org.retire', true), g('org.send', true), g('org.wait'), g('sleep', true), g('org.list'), g('workspace.read', true), g('workspace.write', true)];
const QA_CAPS = [g('workspace.read'), g('workspace.edit'), g('workspace.shell'), g('org.send'), g('org.wait'), g('sleep')];

const U = (i: number, o: number, c = 0) => ({ inputTokens: i, outputTokens: o, totalTokens: i + o, cachedInputTokens: c });

const spawn = (
  id: string,
  parentId: string | null,
  name: string,
  model: string,
  capabilities: CapabilityGrantView[],
  writablePaths: string[],
  instructions: string,
  extra: Record<string, unknown> = {},
): RawEvent => ({
  type: 'minion.spawn',
  minionId: id,
  model,
  data: { parentId, name, model, capabilities, writablePaths, instructions, ...extra },
});

const wake = (id: string): RawEvent => ({ type: 'minion.wake', minionId: id });
const sleep = (id: string): RawEvent => ({ type: 'minion.sleep', minionId: id });
const endWake = (id: string, reason: string): RawEvent => ({ type: 'minion.wake.end', minionId: id, data: { reason } });
const model = (id: string, alias: string, step: number, durMs: number, i: number, o: number, c = 0): RawEvent =>
  ({ type: 'model.complete', minionId: id, model: alias, durationMs: durMs, usage: U(i, o, c), data: { step } });
const toolStart = (id: string, name: string, args: Record<string, unknown>): RawEvent =>
  ({ type: 'tool.start', minionId: id, data: { name, arguments: JSON.stringify(args) } });
const toolDone = (id: string, name: string, durMs: number, args: Record<string, unknown>): RawEvent =>
  ({ type: 'tool.complete', minionId: id, durationMs: durMs, data: { name, arguments: JSON.stringify(args) } });
const send = (from: string, to: string, content: string): RawEvent =>
  ({ type: 'mailbox.send', minionId: from, data: { from, to, content } });
const toUser = (from: string, content: string): RawEvent[] => [
  send(from, 'user', content),
  { type: 'user.message', minionId: from, data: { from, content } },
];

const ROUND_1: Step[] = [
  {
    dt: 250,
    ev: [
      {
        type: 'runtime.start',
        minionId: 'm1',
        data: {
          goal: GOAL,
          limits: { maxMinions: 16, maxConcurrent: 4, maxTurns: 80, maxTokens: 250_000, warnTokens: 200_000, maxDeadlockWakeups: 1 },
        },
      },
      spawn('m1', null, 'orchestrator', 'planner', ROOT_CAPS, [], '理解用户需求，定好验收条件后用 spawn(..., stepBack:true) 拉起团队，自己掌舵。', { initialMessage: GOAL }),
      wake('m1'),
    ],
  },
  {
    dt: 750,
    ev: [
      model('m1', 'planner', 1, 1800, 4200, 180),
      toolStart('m1', 'workspace.read', { path: 'package.json' }),
      toolDone('m1', 'workspace.read', 90, { path: 'package.json' }),
      toolDone('m1', 'workspace.search', 110, { pattern: 'prefers-color-scheme', path: 'src/' }),
    ],
  },
  {
    dt: 950,
    ev: [
      model('m1', 'planner', 2, 2400, 6100, 920, 4100),
      {
        type: 'gate.updated',
        minionId: 'm1',
        data: { requiredFiles: ['src/styles/dark.css', 'src/components/ThemeToggle.tsx'], protectedPaths: ['tests/**'], command: 'npm test' },
      },
      spawn('m2', 'm1', 'theme-dev', 'worker', WORKER_CAPS, ['src/styles/**', 'src/components/ThemeToggle.tsx'], '实现暗色主题：在 src/styles/tokens.css 定义亮/暗两套 CSS 变量，新增 dark.css 与 ThemeToggle.tsx。', { contacts: ['m3', 'm5'] }),
      spawn('m3', 'm1', 'mobile-fix', 'worker', WORKER_CAPS, ['src/components/**'], '修复移动端导航：<768px 改为响应式抽屉菜单；缺图标资源找 hr。', { contacts: ['m2', 'm4', 'm5'] }),
      spawn('m4', 'm1', 'hr', 'manager', HR_CAPS, [], '负责招人：按一线成员需求使用 org.spawn 招募临时专项角色（优先 worker 模型），任务完成后 org.retire 裁撤。', { start: 'standby', contacts: ['m3'] }),
      spawn('m5', 'm1', 'qa', 'manager', QA_CAPS, ['src/**', '!**/*.test.*'], '等 theme-dev 与 mobile-fix 全部落定后运行 npm test 验收；不通过则打回对应负责人返工，通过后向用户发送结果。', { waitFor: ['m2', 'm3'], contacts: ['m2', 'm3', 'user'] }),
      toolDone('m1', 'spawn', 120, { members: [
        { name: 'theme-dev', model: 'worker', instructions: '实现暗色主题。' },
        { name: 'mobile-fix', model: 'worker', instructions: '修复移动端导航。' },
        { name: 'hr', model: 'manager', instructions: '按需招募成员。', start: 'standby' },
        { name: 'qa', model: 'manager', instructions: '验收并向用户发送结果。', waitFor: ['theme-dev', 'mobile-fix'], contacts: ['user'] },
      ], stepBack: true }),
      endWake('m1', 'stepped_back'),
      wake('m2'),
      wake('m3'),
    ],
  },
  {
    dt: 800,
    ev: [
      model('m2', 'worker', 1, 1400, 3200, 220, 1800),
      toolStart('m2', 'workspace.read', { path: 'src/styles/tokens.css' }),
      toolDone('m2', 'workspace.read', 60, { path: 'src/styles/tokens.css' }),
      model('m3', 'worker', 1, 1500, 3100, 190, 1700),
      toolDone('m3', 'workspace.read', 75, { path: 'src/components/Nav.tsx', startLine: 1, endLine: 60 }),
    ],
  },
  {
    dt: 650,
    ev: [send('m3', 'm2', '导航栏右上角已留出切换按钮的位置，请在 ThemeToggle 同步支持系统偏好监听。')],
  },
  {
    dt: 950,
    ev: [
      toolStart('m2', 'workspace.write', { path: 'src/styles/dark.css' }),
      model('m2', 'worker', 2, 1900, 4400, 1100, 3600),
      toolDone('m2', 'workspace.write', 140, { path: 'src/styles/dark.css' }),
      toolStart('m3', 'workspace.edit', { path: 'src/components/Nav.tsx' }),
      model('m3', 'worker', 2, 2100, 4600, 1350, 3800),
      toolDone('m3', 'workspace.edit', 130, { path: 'src/components/Nav.tsx' }),
      send('m3', 'm4', '导航抽屉需要一套 24px 单色 SVG 暗色切换图标（moon / sun / menu / close），放 public/icons/。'),
      wake('m4'),
    ],
  },
  {
    dt: 850,
    ev: [
      model('m4', 'manager', 1, 1600, 2900, 420, 1900),
      spawn('m6', 'm4', 'icon-maker', 'worker', [g('workspace.read'), g('workspace.write'), g('org.send'), g('sleep')], ['public/icons/**'], '在 public/icons/ 绘制 moon.svg、sun.svg、menu.svg、close.svg（24x24 currentColor）。', { contacts: ['m4'] }),
      toolDone('m4', 'spawn', 80, { members: [{ name: 'icon-maker', model: 'worker', instructions: '绘制导航图标。' }] }),
      { type: 'minion.wait', minionId: 'm4', data: { pending: ['m6'] } },
      endWake('m4', 'waiting_on_peers'),
      wake('m6'),
    ],
  },
  {
    dt: 900,
    ev: [
      { type: 'model.retry', minionId: 'm3', model: 'worker', data: { attempt: 1, maxRetries: 2, delayMs: 2000, status: 429, kind: 'rate_limit', error: 'HTTP 429 rate limit' } },
      model('m6', 'worker', 1, 1700, 2200, 950),
      { type: 'workspace.denied', minionId: 'm6', data: { path: 'src/logo.svg', writablePaths: ['public/icons/**'] } },
      toolDone('m6', 'workspace.write', 95, { path: 'public/icons/moon.svg' }),
      toolDone('m6', 'workspace.write', 85, { path: 'public/icons/sun.svg' }),
    ],
  },
  {
    dt: 950,
    ev: [
      model('m2', 'worker', 3, 1600, 5200, 680, 4500),
      toolDone('m2', 'workspace.write', 120, { path: 'src/components/ThemeToggle.tsx' }),
      sleep('m2'),
      { type: 'minion.wait', minionId: 'm5', data: { pending: ['m3'], targets: ['m2', 'm3'], reported: ['m2'], mode: 'all' } },
      model('m6', 'worker', 2, 1100, 3100, 180, 2200),
      sleep('m6'),
      { type: 'wait.settled', minionId: 'm4', data: { settledBy: ['m6'], mode: 'all' } },
      wake('m4'),
    ],
  },
  {
    dt: 800,
    ev: [
      model('m4', 'manager', 2, 1300, 3600, 210, 2900),
      send('m4', 'm3', '4 个 SVG 图标已在 public/icons/ 就绪（currentColor 自适应主题）。'),
      toolDone('m4', 'retire', 60, { member: 'icon-maker' }),
      { type: 'minion.retire', minionId: 'm6', data: { actorId: 'm4' } },
      sleep('m4'),
      model('m3', 'worker', 3, 2200, 5600, 540, 4900),
      toolDone('m3', 'workspace.edit', 110, { path: 'src/components/Nav.tsx' }),
      sleep('m3'),
      { type: 'wait.settled', minionId: 'm5', data: { settledBy: ['m2', 'm3'], mode: 'all' } },
      wake('m5'),
    ],
  },
  {
    dt: 1050,
    ev: [
      toolStart('m5', 'workspace.shell', { command: 'npm test' }),
      model('m5', 'manager', 1, 2000, 4100, 260, 2800),
      toolDone('m5', 'workspace.shell', 850, { command: 'npm test' }),
      { type: 'gate.rejected', minionId: 'm5', data: { count: 1, failures: ['Nav.test.tsx: mobile drawer toggle button missing aria-label'] } },
      send('m5', 'm3', '验收打回：Nav.test.tsx 失败 1 项——移动端抽屉按钮缺少 aria-label="Toggle navigation"。'),
      { type: 'minion.wait', minionId: 'm5', data: { pending: ['m3'] } },
      endWake('m5', 'waiting_on_peers'),
      wake('m3'),
    ],
  },
  {
    dt: 850,
    ev: [
      model('m3', 'worker', 4, 1400, 6200, 280, 5600),
      toolDone('m3', 'workspace.edit', 95, { path: 'src/components/Nav.tsx' }),
      sleep('m3'),
      { type: 'wait.settled', minionId: 'm5', data: { settledBy: ['m3'], mode: 'all' } },
      wake('m5'),
    ],
  },
  {
    dt: 950,
    ev: [
      toolStart('m5', 'workspace.shell', { command: 'npm test' }),
      model('m5', 'manager', 2, 1800, 4800, 520, 4100),
      toolDone('m5', 'workspace.shell', 780, { command: 'npm test' }),
      { type: 'gate.passed', minionId: 'm5' },
      ...toUser('m5', [
        '已完成官网暗色模式与移动端导航修复（全部验收门禁通过）：',
        '1. 主题系统：在 `src/styles/tokens.css` 与 `src/styles/dark.css` 建立双色语义令牌，默认监听 `prefers-color-scheme`，右上角新增 `ThemeToggle.tsx` 持久化用户偏好。',
        '2. 移动端导航：`<768px` 自动切换为抽屉菜单，接入 `public/icons/` 新绘 SVG 图标并补全 `aria-label` 无障碍属性。',
        '3. 客观校验：`npm test` 全部用例通过，`tests/**` 受保护目录零篡改。',
      ].join('\n')),
      sleep('m5'),
      { type: 'runtime.complete' },
    ],
  },
];

function buildFollowUpSteps(followUpGoal: string): Step[] {
  return [
    {
      dt: 300,
      ev: [
        { type: 'runtime.start', minionId: 'm1', data: { goal: followUpGoal, continuedFromPhase: 'completed' } },
        wake('m1'),
      ],
    },
    {
      dt: 800,
      ev: [
        model('m1', 'planner', 3, 1500, 7200, 310, 6800),
        send('m1', 'm2', `新需求：${followUpGoal}（在你已有的 ThemeToggle.tsx 上改）`),
        { type: 'minion.configure', minionId: 'm5', data: { actorId: 'm1', fields: ['waitFor'] } },
        { type: 'minion.wait', minionId: 'm5', data: { pending: ['m2'] } },
        sleep('m1'),
        wake('m2'),
      ],
    },
    {
      dt: 900,
      ev: [
        toolStart('m2', 'workspace.edit', { path: 'src/components/ThemeToggle.tsx' }),
        model('m2', 'worker', 4, 1300, 6400, 420, 5950),
        toolDone('m2', 'workspace.edit', 95, { path: 'src/components/ThemeToggle.tsx' }),
        sleep('m2'),
        { type: 'wait.settled', minionId: 'm5', data: { settledBy: ['m2'], mode: 'all' } },
        wake('m5'),
      ],
    },
    {
      dt: 850,
      ev: [
        model('m5', 'manager', 3, 1400, 5600, 380, 5100),
        toolDone('m5', 'workspace.shell', 620, { command: 'npm test' }),
        { type: 'gate.passed', minionId: 'm5' },
        ...toUser('m5', `已完成：「${followUpGoal}」\n- theme-dev 增量更新了 \`src/components/ThemeToggle.tsx\`。\n- \`qa\` 复测 \`npm test\` 通过。`),
        sleep('m5'),
        { type: 'runtime.complete' },
      ],
    },
  ];
}

export class MockSource implements RunSource {
  readonly label = 'mock';
  readonly workspace: string;
  readonly hosted = false;
  readonly prices = {
    planner: { description: '规划', inputCostPerMillion: 3.0, cachedInputCostPerMillion: 0.3, outputCostPerMillion: 15.0 },
    manager: { description: '协调与验收', inputCostPerMillion: 2.0, cachedInputCostPerMillion: 0.2, outputCostPerMillion: 10.0 },
    worker: { description: '一线执行', inputCostPerMillion: 0.3, cachedInputCostPerMillion: 0.03, outputCostPerMillion: 2.5 },
  };
  private steps: Step[] = [...ROUND_1];
  private timer?: NodeJS.Timeout;
  private index = 0;
  private simTime = Date.now();
  private readonly wakes = new Map<string, number>();
  private messageSeq = 0;
  private onEvent?: (e: RawEvent) => void;

  constructor(private readonly opts: { speed?: number; workspace?: string } = {}) {
    this.workspace = opts.workspace ?? process.cwd();
  }

  async start(onEvent: (e: RawEvent) => void): Promise<void> {
    this.onEvent = onEvent;
    this.next();
  }

  followUp(goal: string): void {
    if (this.index < this.steps.length) return;
    this.steps.push(...buildFollowUpSteps(goal));
    this.next();
  }

  sendNote(content: string, targetId = 'm1'): void {
    const timestamp = new Date(this.simTime).toISOString();
    this.onEvent?.({
      runId: 'mock-claw-01',
      timestamp,
      type: 'mailbox.send',
      minionId: 'user',
      data: { from: 'user', to: targetId, content, messageId: `mock-${++this.messageSeq}` },
    });
  }

  stop(): void {
    clearTimeout(this.timer);
    this.index = this.steps.length;
  }

  private next(): void {
    const step = this.steps[this.index];
    if (!step) return;
    this.timer = setTimeout(() => {
      this.index++;
      this.simTime += Math.round(step.dt * 1.3);
      const timestamp = new Date(this.simTime).toISOString();
      for (const event of step.ev) {
        const id = event.minionId;
        let data = event.data;
        if (id && event.type === 'minion.wake') {
          const wakeId = (this.wakes.get(id) ?? 0) + 1;
          this.wakes.set(id, wakeId);
          data = { wakeId, messageCount: 1 };
        } else if (id && (event.type === 'minion.sleep' || event.type === 'minion.wake.end')) {
          data = { ...data, wakeId: this.wakes.get(id), normal: event.type === 'minion.sleep' };
        } else if (event.type === 'mailbox.send') {
          data = { ...data, messageId: `mock-${++this.messageSeq}` };
        } else if (event.type === 'user.message') {
          data = { ...data, messageId: `mock-${this.messageSeq}` };
        }
        this.onEvent?.({ runId: 'mock-claw-01', timestamp, ...event, data });
      }
      this.next();
    }, step.dt / (this.opts.speed ?? 1));
  }
}
