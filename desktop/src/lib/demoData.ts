import type { Score, TrackClip, TrackLane, TrackLink } from './tracks';

/**
 * Built-in offline demonstration: one scripted run, addressed by time.
 *
 * Every surface (tracks, rooms, member list, files, preview) is a projection of the same script at
 * a `DemoMoment`, so scrubbing the timeline replays the whole workspace instead of a slideshow.
 */

export interface DemoMember {
  id: number;
  name: string;
  root: boolean;
  face: string;
  cls: string;
  color: string;
  model: string;
  paths: string;
  role: string;
  tools: string[];
}

export const DEMO_CREW: DemoMember[] = [
  { id: 0, name: '领队', root: true, face: '◕ᴗ◕', cls: 'aroot', color: 'var(--m-root)', model: 'primary', paths: '全局统筹', tools: ['read', 'spawn_team', 'send', 'ask_user', 'sleep'], role: '分解目标、组队协调并向你交付' },
  { id: 1, name: 'theme', root: false, face: '•ᴗ•', cls: 'a0', color: 'var(--m-0)', model: 'flash', paths: 'src/styles/ · ThemeToggle.tsx', tools: ['read', 'write', 'edit', 'send', 'sleep'], role: '在 tokens.css 定义亮/暗主题变量并实现切换组件' },
  { id: 2, name: 'nav', root: false, face: 'ᵔᴥᵔ', cls: 'a1', color: 'var(--m-1)', model: 'flash', paths: 'src/components/Nav.tsx', tools: ['read', 'edit', 'send', 'sleep'], role: '修复窄屏导航溢出并接入主题开关' },
  { id: 3, name: 'check', root: false, face: '⊙_⊙', cls: 'a2', color: 'var(--m-2)', model: 'primary', paths: '!**/*.test.*', tools: ['read', 'shell', 'wait', 'send', 'sleep'], role: '验证 320/375/768px 布局与主题切换并运行 npm test' },
];

/** The answer picks the second half of the script: 0 hides the wordmark, 1 moves the toggle into the menu. */
export type DemoChoice = 0 | 1;

/** A position in the script. `clock` is in seconds and always rests on a script event. */
export interface DemoMoment {
  clock: number;
  choice: DemoChoice;
  answer: string;
}

export const DEMO_START: DemoMoment = { clock: 0, choice: 0, answer: '' };

/** The team exists from here on; the opening playback starts right after the assignments went out. */
export const DEMO_TEAM_AT = 14;
export const DEMO_OPENING_AT = 16;
/** The leader asks and the run stops until the user picks an option. */
export const DEMO_ASK_AT = 88;
export const DEMO_ANSWER_AT = 89;

const RETEST_AT = [106, 120] as const;
const PASS_AT = [121, 135] as const;
const NAV_DONE_AT = [103, 117] as const;
const END_AT = [124, 138] as const;

export const DEMO_PHASES = ['需求', '组队', '首版', '问你', '验证', '交付'] as const;
export const demoPhaseTimes = (choice: DemoChoice): number[] =>
  [0, DEMO_TEAM_AT, 62, DEMO_ASK_AT, RETEST_AT[choice], END_AT[choice]];
export const demoEnd = (choice: DemoChoice): number => END_AT[choice];

export const isDemoAsking = (moment: DemoMoment): boolean => moment.clock === DEMO_ASK_AT;
export const isDemoAnswered = (moment: DemoMoment): boolean => moment.clock > DEMO_ASK_AT;
export const isDemoDone = (moment: DemoMoment): boolean => moment.clock >= END_AT[moment.choice];
export const hasDemoTeam = (moment: DemoMoment): boolean => moment.clock >= DEMO_TEAM_AT;
export const demoCrew = (moment: DemoMoment): DemoMember[] => (hasDemoTeam(moment) ? DEMO_CREW : DEMO_CREW.slice(0, 1));

export function demoPhase(moment: DemoMoment): number {
  return demoPhaseTimes(moment.choice).findLastIndex((start) => start <= moment.clock);
}

/** `62` -> `01:02`. */
export function demoTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

/** Interpolate a value recorded at each phase start. */
function betweenPhases(values: readonly number[], moment: DemoMoment): number {
  const times = demoPhaseTimes(moment.choice);
  const i = demoPhase(moment);
  if (i >= times.length - 1) return values[values.length - 1]!;
  const progress = (moment.clock - times[i]!) / (times[i + 1]! - times[i]!);
  return values[i]! + (values[i + 1]! - values[i]!) * progress;
}

export function demoTokens(moment: DemoMoment): string {
  const thousands = betweenPhases([0, 3.4, 12.6, 16.7, 19.2, 23.8], moment);
  return thousands ? `${thousands.toFixed(1)}k` : '0';
}

/** Team output rate, from how many members are working right now. */
export const demoTps = (moment: DemoMoment): string => {
  const working = DEMO_CREW.filter((member) => currentDemoWork(member.id, moment)).length;
  return working ? `${[0, 58, 86, 104, 121][working]} tok/s` : '';
};

/** Share of the final per-member bill (k tokens, dollars) spent so far. */
export function demoMemberUsage(id: number, moment: DemoMoment): { tokens: string; cost: string; workMs: number } {
  const [tokens, cost] = ([[2.1, 0.04], [6.4, 0.03], [8.9, 0.05], [6.4, 0.04]] as const)[id]!;
  const work = scriptWork(moment.choice).filter((item) => item.from === id);
  const total = work.reduce((sum, item) => sum + item.end - item.start, 0);
  const spent = work.reduce((sum, item) => sum + Math.max(0, Math.min(item.end, moment.clock) - item.start), 0);
  return { tokens: `${((tokens * spent) / total).toFixed(1)}k`, cost: `$${((cost * spent) / total).toFixed(2)}`, workMs: spent * 1000 };
}

/** Simulated per-member context window occupancy (%) at each phase start. */
const CONTEXT_PCT: readonly (readonly number[])[] = [
  [6, 14, 18, 22, 26, 31],
  [0, 4, 46, 48, 52, 54],
  [0, 4, 42, 64, 73, 76],
  [0, 2, 8, 58, 66, 88],
];
export const demoContextPct = (id: number, moment: DemoMoment): number =>
  Math.round(betweenPhases(CONTEXT_PCT[id]!, moment));

export const DEMO_GOAL = '给官网加个暗色模式，默认跟随系统，也能手动切换。顺便修一下手机上的导航。';
export const DEMO_CHOICES = ['收起品牌文字', '开关放进菜单'] as const;
export const DEMO_PLAN = '我让 theme 和 nav 并行实现，接好后由 check 验证窄屏布局与测试。';
export const DEMO_QUESTION = '320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。';
export const DEMO_UPDATES = ['320px 下隐藏品牌文字，主题开关保留在右上角。', '品牌全称已保留，主题开关已移入抽屉菜单。'] as const;
/** The menu variant ships one more test: the full-width toggle. */
export const demoTestCount = (choice: DemoChoice): number => (choice ? 13 : 12);

export const DEMO_FILES = [
  { name: 'tokens.css', owner: 1, dir: 'src/styles/', op: 'M' as const, writtenAt: 36 },
  { name: 'Nav.tsx', owner: 2, dir: 'src/components/', op: 'M' as const, writtenAt: 60 },
  { name: 'ThemeToggle.tsx', owner: 1, dir: 'src/components/', op: 'A' as const, writtenAt: 46 },
];
const [TOKENS, NAV, TOGGLE] = [0, 1, 2];

/** One piece of member work. It becomes a clip on the member's track and a trace in the rooms. */
export interface DemoWork {
  id: string;
  from: number;
  start: number;
  end: number;
  kind: 'think' | 'tool' | 'edit';
  /** Current-action wording for tracks and the member list. */
  label: string;
  toolName?: string;
  summary: string;
  detail: string;
  result?: string;
  exitCode?: number;
  file?: number;
}

const json = (value: object) => JSON.stringify(value, null, 2);
const edit = (path: string) => json({ path });

const FIRST_HALF: readonly DemoWork[] = [
  {
    id: 'lead-plan', from: 0, start: 0, end: 3, kind: 'think', label: '拆解需求',
    summary: '先扫一遍项目结构，再按文件写边界并行拆给三名成员。',
    detail:
      '需求包含暗色模式（跟随系统 + 手动切换 + 持久化）以及移动端窄屏导航修复。\n' +
      '先读取 README.md 与 package.json 确认技术栈，再用 spawn_team 并行派发：\n' +
      '1. theme：负责 src/styles/tokens.css 与 ThemeToggle.tsx\n' +
      '2. nav：负责 src/components/Nav.tsx 移动端窄屏修复\n' +
      '3. check：等首版合流后验证 320 / 375 / 768px 布局并跑 npm test。',
  },
  {
    id: 'lead-read', from: 0, start: 3, end: 5, kind: 'tool', label: '读取项目', toolName: 'read',
    summary: 'README.md, package.json', detail: json({ paths: ['README.md', 'package.json'] }),
    result: 'React 19 + Vite 6 + Vitest 3\n已定位 src/styles/tokens.css 与 src/components/Nav.tsx',
  },
  {
    id: 'lead-split', from: 0, start: 5, end: 13, kind: 'think', label: '划分写边界',
    summary: '样式与导航互不重叠，可以同时开工；检查要等两边都接好。',
    detail: '样式与导航的写入范围没有交集，适合并行。\ncheck 不写源码，只等待首版并回报问题。',
  },
  {
    id: 'lead-spawn', from: 0, start: 13, end: 14, kind: 'tool', label: '组建团队', toolName: 'spawn_team',
    summary: 'theme · nav · check', detail: json({ members: ['theme', 'nav', 'check'], linkPeers: true, stepBack: true }),
    result: '已并行创建 3 名成员并建立点对点连线：\n• theme -> src/styles/, ThemeToggle.tsx\n• nav -> src/components/Nav.tsx\n• check -> waitFor: [theme, nav]',
  },
  {
    id: 'theme-read', from: 1, start: 14, end: 20, kind: 'tool', label: '读取 tokens.css', toolName: 'read',
    summary: 'src/styles/tokens.css', detail: edit('src/styles/tokens.css'), result: '现有 14 个颜色变量，命名可以沿用。',
  },
  {
    id: 'theme-plan', from: 1, start: 20, end: 25, kind: 'think', label: '设计亮暗变量',
    summary: '只加一层 [data-theme="dark"] 覆盖，业务组件不用改颜色引用。',
    detail: '1. 沿用现有变量命名\n2. 定义 [data-theme="dark"] 覆盖层\n3. 编写 ThemeToggle.tsx 并导出 useTheme()',
  },
  {
    id: 'theme-tokens', from: 1, start: 25, end: 36, kind: 'edit', label: 'tokens.css', toolName: 'edit',
    summary: 'src/styles/tokens.css', detail: edit('src/styles/tokens.css'), result: '新增暗色变量层，并声明 color-scheme。', file: TOKENS,
  },
  {
    id: 'theme-toggle', from: 1, start: 37, end: 46, kind: 'edit', label: 'ThemeToggle.tsx', toolName: 'write',
    summary: 'src/components/ThemeToggle.tsx', detail: edit('src/components/ThemeToggle.tsx'), result: '新增开关组件，选择会写入 localStorage。', file: TOGGLE,
  },
  {
    id: 'nav-read', from: 2, start: 15, end: 25, kind: 'tool', label: '读取 Nav.tsx', toolName: 'read',
    summary: 'src/components/Nav.tsx:1-120', detail: json({ path: 'src/components/Nav.tsx', startLine: 1, endLine: 120 }), result: '导航容器为单行 flex，窄屏没有收缩规则。',
  },
  {
    id: 'nav-plan', from: 2, start: 25, end: 33, kind: 'think', label: '梳理断点',
    summary: '先补抽屉菜单，再等 theme 的开关一起接进来。',
    detail: '1. 320 / 375 / 768px 三档断点\n2. 抽屉菜单补键盘焦点与 Escape 关闭\n3. 预留主题开关的位置',
  },
  {
    id: 'nav-menu', from: 2, start: 33, end: 46, kind: 'edit', label: 'Nav.tsx', toolName: 'edit',
    summary: 'src/components/Nav.tsx', detail: edit('src/components/Nav.tsx'), result: '抽屉菜单就位，等待主题开关。', file: NAV,
  },
  {
    id: 'nav-wire', from: 2, start: 49, end: 60, kind: 'edit', label: 'Nav.tsx', toolName: 'edit',
    summary: 'src/components/Nav.tsx', detail: edit('src/components/Nav.tsx'), result: '已引入 ThemeToggle，与菜单按钮并排。', file: NAV,
  },
  {
    id: 'check-narrow', from: 3, start: 63, end: 74, kind: 'tool', label: '检查 320px', toolName: 'shell',
    summary: 'npx vitest run Nav.responsive.test.tsx', detail: json({ command: 'npx vitest run Nav.responsive.test.tsx' }),
    result: '✗ 320px：菜单按钮右边界 332px，超出视口 12px\n✓ 375px\n✓ 768px', exitCode: 1,
  },
  {
    id: 'check-cause', from: 3, start: 74, end: 78, kind: 'think', label: '定位溢出原因',
    summary: '品牌全称加两个按钮放不进 320px，不是断点写错。',
    detail: '品牌全称 148px + 两个 44px 按钮 + 间距，合计 332px。\n需要减掉一个元素，不能只调间距。',
  },
  {
    id: 'nav-options', from: 2, start: 78, end: 82, kind: 'think', label: '比较两种修法',
    summary: '收起品牌文字，或者把开关移进菜单，两种都改动不大。',
    detail: 'A. 320px 隐藏品牌文字：切换主题仍是一次点击\nB. 开关移进菜单：保留品牌全称，切换多一步',
  },
  {
    id: 'lead-ask', from: 0, start: 82, end: 88, kind: 'think', label: '整理成一个问题',
    summary: '这是产品取舍，不该替你决定。', detail: '两种方案都能修好溢出，差别在品牌露出与操作步数，需要你来定。',
  },
];

const testRun = (choice: DemoChoice): Pick<DemoWork, 'summary' | 'detail' | 'result' | 'exitCode'> => ({
  summary: 'npm test',
  detail: json({ command: 'npm test' }),
  result:
    `✓ src/components/__tests__/ThemeToggle.test.tsx (${choice ? 6 : 5} tests) 42ms\n` +
    '✓ src/components/__tests__/Nav.responsive.test.tsx (7 tests) 96ms\n\n' +
    `Test Files  2 passed (2)\n     Tests  ${demoTestCount(choice)} passed (${demoTestCount(choice)})\n  Duration  1.81s`,
  exitCode: 0,
});

const SECOND_HALF: readonly (readonly DemoWork[])[] = [
  [
    {
      id: 'a-nav-plan', from: 2, start: 89, end: 93, kind: 'think', label: '收起品牌文字',
      summary: '只在 320px 档隐藏文字，图标和开关位置不变。', detail: '用 compact 控制 Wordmark，不改动开关与菜单按钮。',
    },
    {
      id: 'a-nav-edit', from: 2, start: 93, end: 102, kind: 'edit', label: 'Nav.tsx', toolName: 'edit',
      summary: 'src/components/Nav.tsx', detail: edit('src/components/Nav.tsx'), result: '320px 下不再渲染 Wordmark。', file: NAV,
    },
    {
      id: 'a-theme-check', from: 1, start: 103, end: 109, kind: 'tool', label: '核对主题切换', toolName: 'read',
      summary: 'src/components/Nav.tsx', detail: edit('src/components/Nav.tsx'), result: '开关仍在右上角，状态持久化正常。',
    },
    { id: 'a-check-test', from: 3, start: 106, end: 119, kind: 'tool', label: 'npm test', toolName: 'shell', ...testRun(0) },
    {
      id: 'a-lead-sum', from: 0, start: 121, end: 124, kind: 'think', label: '汇总交付',
      summary: '改动和验收都齐了，整理给你。', detail: '核对三名成员的结果，确认没有遗漏的改动。',
    },
  ],
  [
    {
      id: 'b-nav-plan', from: 2, start: 89, end: 93, kind: 'think', label: '开关进菜单',
      summary: '菜单里是整行条目，图标按钮放进去太小，先问 theme。', detail: '菜单条目高 44px、整行可点，现有开关只有图标样式。',
    },
    {
      id: 'b-theme-row', from: 1, start: 95, end: 104, kind: 'edit', label: 'ThemeToggle.tsx', toolName: 'edit',
      summary: 'src/components/ThemeToggle.tsx', detail: edit('src/components/ThemeToggle.tsx'), result: '新增 variant="row"，整行可点并带文字。', file: TOGGLE,
    },
    {
      id: 'b-nav-edit', from: 2, start: 106, end: 116, kind: 'edit', label: 'Nav.tsx', toolName: 'edit',
      summary: 'src/components/Nav.tsx', detail: edit('src/components/Nav.tsx'), result: '开关移入抽屉菜单，品牌全称保留。', file: NAV,
    },
    { id: 'b-check-test', from: 3, start: 120, end: 133, kind: 'tool', label: 'npm test', toolName: 'shell', ...testRun(1) },
    {
      id: 'b-lead-sum', from: 0, start: 135, end: 138, kind: 'think', label: '汇总交付',
      summary: '改动和验收都齐了，整理给你。', detail: '核对三名成员的结果，确认没有遗漏的改动。',
    },
  ],
];

const scriptWork = (choice: DemoChoice): DemoWork[] => [...FIRST_HALF, ...SECOND_HALF[choice]!];

/** Work started so far; entries whose `end` lies past the clock are still running. */
export function demoWork(moment: DemoMoment): DemoWork[] {
  return scriptWork(moment.choice).filter((work) => work.start <= moment.clock);
}
export const isDemoRunning = (work: DemoWork, moment: DemoMoment): boolean => work.end > moment.clock;
export const currentDemoWork = (id: number, moment: DemoMoment): DemoWork | undefined =>
  demoWork(moment).find((work) => work.from === id && isDemoRunning(work, moment));

export interface DemoMessage {
  at: number;
  from: number;
  to: number;
  text: string;
}

function scriptMessages({ choice, answer }: DemoMoment): DemoMessage[] {
  const answered = { at: DEMO_ANSWER_AT, from: 0, to: 2, text: `用户选择：${answer || DEMO_CHOICES[choice]}` };
  return [
    { at: 14, from: 0, to: 1, text: '做两套颜色变量和主题开关，把组件接口发给 nav。' },
    { at: 15, from: 0, to: 2, text: '修复移动端导航，接入 theme 的开关。' },
    { at: 16, from: 0, to: 3, text: '等首版就绪后检查窄屏布局和主题切换。' },
    { at: 48, from: 1, to: 2, text: '开关做好了，直接引入 ThemeToggle 就行，它自己持久化用户选择。' },
    { at: 62, from: 2, to: 3, text: '抽屉菜单接好了。请帮我检查一下 320px 最窄屏。' },
    { at: 78, from: 3, to: 2, text: '320px 下品牌全称和两个按钮挤在一起，菜单按钮超出右边界 12px。' },
    { at: 82, from: 2, to: 0, text: '有两个方案：收起品牌文字，或者把主题开关移进菜单。' },
    answered,
    ...(choice
      ? [
          { at: 94, from: 2, to: 1, text: '开关要进抽屉菜单，图标按钮太小了。能给一个整行的样式吗？' },
          { at: 105, from: 1, to: 2, text: '加好了，用 variant="row"，整行可点，带文字。' },
          { at: 117, from: 2, to: 3, text: '开关已移进菜单，品牌全称保留。请复测。' },
          { at: 135, from: 3, to: 0, text: '320、375 和 768px 均无横向溢出，菜单里的开关可以用键盘操作，13 项测试全部通过。' },
        ]
      : [
          { at: 103, from: 2, to: 3, text: '导航已更新，请复测。' },
          { at: 121, from: 3, to: 0, text: '320、375 和 768px 均无横向溢出，12 项测试全部通过。' },
        ]),
  ];
}

/** Member-to-member messages delivered so far. */
export function demoMessages(moment: DemoMoment): DemoMessage[] {
  return scriptMessages(moment).filter((message) => message.at <= moment.clock);
}

/** `nav` reports to the user directly once the chosen fix is in. */
export const demoNavDoneAt = (choice: DemoChoice): number => NAV_DONE_AT[choice];
export const demoPassAt = (choice: DemoChoice): number => PASS_AT[choice];

/** What a member is doing, or what they are resting on. */
export function demoActivity(id: number, moment: DemoMoment): string {
  const { clock, choice } = moment;
  const work = currentDemoWork(id, moment);
  if (work) return work.kind === 'edit' ? `编辑 ${work.label}` : work.label;
  const done = isDemoDone(moment);
  const resting: ReadonlyArray<ReadonlyArray<readonly [number, string]>> = [
    [[DEMO_TEAM_AT, '空闲 · 团队干活中'], [DEMO_ASK_AT, '等你回复'], [DEMO_ANSWER_AT, '已转交你的选择'], [END_AT[choice], '休眠 · 本轮结束']],
    [[0, '准备开始'], [36, '已写入 tokens.css'], [46, '变量与开关已写好'], [END_AT[choice], '已完成']],
    [[0, '准备开始'], [46, '等 theme 的开关'], [60, '首版已接好'], [62, '等待检查结果'], [82, '等待你的选择'], [94, '等整行开关'], [NAV_DONE_AT[choice], '等待复测'], [END_AT[choice], '已完成']],
    [[0, '等待首版就绪'], [78, '等待导航定稿'], [PASS_AT[choice], `${demoTestCount(choice)} 项通过`]],
  ];
  return resting[id]!.findLast(([start]) => start <= clock || (done && start <= END_AT[choice]))?.[1] ?? '待命';
}

/** Added and removed lines of a scripted file at this moment; empty until its owner has written it. */
export function getDemoPatch(idx: number, { clock, choice }: DemoMoment): string[] {
  const file = DEMO_FILES[idx] ?? DEMO_FILES[0]!;
  if (clock < file.writtenAt) return [];
  const revised = clock >= NAV_DONE_AT[choice];
  if (idx === NAV) {
    return [
      ' <nav>',
      '   <Logo />',
      ...(revised && !choice ? ['-  <Wordmark />', '+  {!compact && <Wordmark />}'] : ['   <Wordmark />']),
      ...(revised && choice
        ? ['+  <Menu>', '+    <ThemeToggle variant="row" />', '+  </Menu>']
        : ['+  <ThemeToggle />', '+  <Menu />']),
      ' </nav>',
    ];
  }
  if (idx === TOGGLE) {
    const row = choice === 1 && clock >= 104;
    return [
      row ? "+export function ThemeToggle({ variant = 'icon' }: Props) {" : '+export function ThemeToggle() {',
      '+  const { dark, toggle } = useTheme()',
      '+  return (',
      row
        ? '+    <button className={variant} onClick={toggle} aria-label="切换主题">'
        : '+    <button onClick={toggle} aria-label="切换主题">',
      '+      {dark ? <Sun /> : <Moon />}',
      ...(row ? ["+      {variant === 'row' && '切换主题'}"] : []),
      '+    </button>',
      '+  )',
      '+}',
    ];
  }
  return [
    ' :root {',
    '-  --bg: #faf6ed;',
    '+  --bg: #faf6ed; color-scheme: light;',
    ' }',
    '+[data-theme="dark"] {',
    '+  --bg: #161b21;',
    '+  --fg: #f4eee3;',
    '+  color-scheme: dark;',
    '+}',
  ];
}

export function demoDelivery(choice: DemoChoice): string {
  const fix = choice
    ? '   - 主题开关移入抽屉菜单，320px 下品牌全称完整保留，菜单按钮不再右溢出 12px。\n' +
      '   - `ThemeToggle` 新增 `variant="row"`，整行可点；抽屉菜单补齐键盘焦点与 `Escape` 关闭。\n\n'
    : '   - 320px 下收起品牌文字，主题开关留在右上角，一次点击即可切换，菜单按钮不再右溢出 12px。\n' +
      '   - 抽屉菜单补齐键盘焦点与 `Escape` 关闭。\n\n';
  return (
    `暗色模式与移动端导航已完成，导航按你选的「${DEMO_CHOICES[choice]}」处理：\n\n` +
    '1. **主题变量与系统跟随（theme）**\n' +
    '   - 在 `src/styles/tokens.css` 新增 `[data-theme="dark"]` 色板，默认跟随 `prefers-color-scheme`。\n' +
    '   - 新增 `src/components/ThemeToggle.tsx`，手动切换会写入 `localStorage`。\n\n' +
    `2. **移动端窄屏导航（nav）**\n${fix}` +
    '3. **回归验收（check）**\n' +
    `   - 320 / 375 / 768px 均无横向溢出，${demoTestCount(choice)} 项测试全部通过。\n\n` +
    '还想调整色板或菜单动画，直接在下方输入框告诉我。'
  );
}

const laneId = (id: number) => String(id);
const roomOf = (id: number) => (id === 0 ? 'root' : String(id));

/**
 * Track score recorded up to `edge`. Looking back (`moment.clock < edge`) keeps later clips on the
 * tracks, while member states always describe the moment being looked at.
 */
export function demoScore(moment: DemoMoment, edge: number): Score {
  const recorded: DemoMoment = { ...moment, clock: Math.max(edge, moment.clock) };
  const asking = isDemoAsking(moment);
  const clips = demoWork(recorded).map((work): TrackClip & { from: number } => ({
    id: work.id,
    from: work.from,
    kind: work.kind,
    start: work.start * 1000,
    end: isDemoRunning(work, recorded) ? null : work.end * 1000,
    label: work.label,
    detail: work.summary,
    failed: work.exitCode === 1,
    file: work.file === undefined ? undefined : DEMO_FILES[work.file]!.dir + DEMO_FILES[work.file]!.name,
  }));
  const lanes = demoCrew(recorded).map((member): TrackLane => ({
    id: laneId(member.id),
    room: roomOf(member.id),
    name: member.name,
    color: member.color,
    face: member.face,
    cls: member.cls,
    since: member.root ? 0 : DEMO_TEAM_AT * 1000,
    state: asking && member.root ? 'asking' : currentDemoWork(member.id, moment) ? 'working' : isDemoDone(moment) ? 'done' : 'idle',
    activity: demoActivity(member.id, moment),
    clips: clips.filter((clip) => clip.from === member.id),
  }));
  const { choice, answer } = recorded;
  const talk: TrackLink[] = [
    { id: 'goal', at: 0, from: 'user', to: ['0'], text: DEMO_GOAL, kind: 'answer' },
    ...scriptMessages(recorded).map((message): TrackLink => ({
      id: `msg-${message.at}`, at: message.at * 1000, from: laneId(message.from), to: [laneId(message.to)], text: message.text, kind: 'message',
    })),
    { id: 'ask', at: DEMO_ASK_AT * 1000, from: '0', to: ['user'], text: DEMO_QUESTION, kind: 'ask' },
    { id: 'answer', at: DEMO_ANSWER_AT * 1000, from: 'user', to: ['0'], text: answer || DEMO_CHOICES[choice], kind: 'answer' },
    { id: 'update', at: NAV_DONE_AT[choice] * 1000 + 500, from: '2', to: ['user'], text: DEMO_UPDATES[choice], kind: 'deliver' },
    { id: 'deliver', at: END_AT[choice] * 1000, from: '0', to: ['user'], text: demoDelivery(choice).split('\n', 1)[0]!, kind: 'deliver' },
  ];
  return {
    lanes,
    links: talk.filter((link) => link.at <= recorded.clock * 1000 + 500).sort((a, b) => a.at - b.at),
    end: recorded.clock * 1000,
    span: (END_AT[choice] + 3) * 1000,
    hold: asking ? { at: DEMO_ASK_AT * 1000, from: '0' } : undefined,
  };
}

/** Every instant at which something in the script starts, ends or is said. */
export function demoBeats(choice: DemoChoice): number[] {
  const beats = new Set<number>([0, ...demoPhaseTimes(choice), DEMO_ANSWER_AT, NAV_DONE_AT[choice]]);
  for (const work of scriptWork(choice)) { beats.add(work.start); beats.add(work.end); }
  for (const message of scriptMessages({ clock: 0, choice, answer: '' })) beats.add(message.at);
  return [...beats].sort((a, b) => a - b);
}

export function buildRidgelineLandscapeSvg(light: boolean): string {
  let seed = 291;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const colors = light
    ? ['#b4d1ce', '#f7dba2', '#ffd08f', '#e5ae78', '#bb8063', '#785854', '#463e41', '#212d31']
    : ['#243753', '#936076', '#fba06f', '#ffd78a', '#bf7368', '#804f61', '#40354c', '#182533'];
  let svg = `<svg viewBox="0 0 360 300" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="sky-${light ? 'l' : 'd'}" x2="0" y2="1"><stop stop-color="${colors[0]}"/><stop offset=".31" stop-color="${colors[1]}"/><stop offset=".52" stop-color="${colors[2]}"/><stop offset="1" stop-color="${colors[3]}"/></linearGradient></defs><path fill="url(#sky-${light ? 'l' : 'd'})" d="M0 0H360V300H0z"/>`;
  if (!light) {
    for (let i = 0; i < 60; i++) {
      svg += `<circle cx="${(rand() * 360).toFixed(1)}" cy="${(rand() * 90).toFixed(1)}" r="${(rand() * 0.85).toFixed(2)}" fill="#fff6d8" opacity=".65"/>`;
    }
  }
  svg += '<circle cx="244" cy="95" r="34" fill="#fff2bd"/>';
  const peaks = [
    [119, 100, 109, 83, 107, 109, 124, 111, 126, 134, 123, 145, 132, 112, 123, 90, 102, 81, 93],
    [134, 122, 134, 118, 99, 77, 97, 117, 119, 144, 141, 152, 145, 137, 123, 119, 119, 136, 122],
    [123, 146, 149, 161, 151, 168, 179, 175, 186, 192, 180, 175, 161, 151, 149, 130, 139, 122, 116],
    [162, 167, 183, 184, 195, 210, 203, 214, 225, 221, 212, 207, 189, 179, 176, 160, 162, 140, 128],
    [180, 199, 216, 224, 238, 244, 256, 263, 267, 247, 246, 224, 216, 209, 199, 207, 187, 176, 153],
  ];
  const fills = [...colors.slice(4), '#101b24'];
  peaks.forEach((p, k) => {
    let d = 'M0 300';
    for (let x = 0; x < 360; x += 2) {
      const n = Math.floor(x / 20);
      const y = p[n]! + ((p[n + 1]! - p[n]!) * (x % 20)) / 20 + rand() * 3;
      d += `L${x} ${y | 0}`;
    }
    svg += `<path fill="${fills[k]}" d="${d}L360 ${p[18]}V300Z"/>`;
  });
  return `${svg}</svg>`;
}
