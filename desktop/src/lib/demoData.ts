/**
 * Built-in 6-phase interactive demonstration modeled directly on desktop_prototype_v6.2.html.
 * Lets users inspect the complete multi-agent UX immediately without configuring API keys,
 * and toggle seamlessly between Demo mode and Live ClawMinions workspaces.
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
  { id: 0, name: '领队', root: true, face: '◕ᴗ◕', cls: 'aroot', color: 'var(--y)', model: 'primary', paths: '全局统筹', tools: ['members', 'spawn', 'configure', 'retire', 'send', 'sleep', 'wait', 'read', 'write', 'edit', 'ls', 'search', 'shell'], role: '分解目标、组队协调并向你交付' },
  { id: 1, name: 'theme', root: false, face: '•ᴗ•', cls: 'a0', color: 'var(--p)', model: 'flash', paths: 'src/styles/ · ThemeToggle.tsx', tools: ['read', 'write', 'edit', 'send', 'sleep'], role: '在 tokens.css 定义亮/暗主题变量并实现切换组件' },
  { id: 2, name: 'nav', root: false, face: 'ᵔᴥᵔ', cls: 'a1', color: 'var(--b2)', model: 'flash', paths: 'src/components/Nav.tsx', tools: ['read', 'edit', 'send', 'sleep'], role: '修复窄屏导航溢出并接入主题开关' },
  { id: 3, name: 'check', root: false, face: '⊙_⊙', cls: 'a2', color: 'var(--g)', model: 'primary', paths: '!**/*.test.*', tools: ['read', 'shell', 'wait', 'send', 'sleep'], role: '验证 320/375/768px 布局与主题切换并运行 npm test' },
];

export const DEMO_PHASES = ['① 需求', '② 组队', '③ 首版', '④ 问你', '⑤ 验证', '⑥ 交付'] as const;
export const DEMO_TIMES = ['00:00', '00:14', '01:02', '01:28', '01:46', '02:04'] as const;
export const DEMO_TOKENS = ['0', '3.4k', '12.6k', '16.7k', '19.2k', '23.8k'] as const;
export const DEMO_TPS = ['--', '64 tok/s', '86 tok/s', '58 tok/s', '79 tok/s', '72 tok/s'] as const;
/** Simulated per-member context window occupancy (%) across the 6 demo phases. */
export const DEMO_CONTEXT_PCT: readonly (readonly number[])[] = [
  [6, 14, 18, 22, 26, 31],
  [0, 12, 46, 48, 52, 54],
  [0, 10, 42, 64, 73, 76],
  [0, 5, 34, 58, 82, 88],
];
export const DEMO_GOAL = '给官网加个暗色模式，默认跟随系统，也能手动切换。顺便修一下手机上的导航。';
export const DEMO_CHOICES = ['收起品牌文字', '开关放进菜单'] as const;
export const DEMO_PLAN = '我让 theme 和 nav 并行实现，接好后由 check 验证窄屏布局与测试。';
export const DEMO_QUESTION = '320px 下导航栏会溢出 12px，需要你定一下方案：收起品牌文字（切换只需点一次），或把开关移进菜单（保留全称）。';
export const DEMO_UPDATES = ['320px 下隐藏品牌文字，主题开关保留在右上角。', '品牌全称已保留，主题开关已移入抽屉菜单。'] as const;

export const DEMO_STATES: readonly (readonly string[])[] = [
  ['阅读项目结构', '正在组队', '空闲 · 团队干活中', '等你回复', '已转交你的选择', '休眠 · 本轮结束'],
  ['', '读取 styles/tokens.css', '已写入 tokens.css', '等待导航定稿', '核对主题切换', '已完成'],
  ['', '检查 Nav.tsx 结构', '已写入 Nav.tsx', '等待你的选择', '更新 Nav.tsx', '已完成'],
  ['', '等待首版就绪', '检查 320px 布局', '发现菜单溢出 12px', '运行 npm test', '12 项通过'],
];

export const DEMO_FILES = [
  { name: 'tokens.css', owner: 1, dir: 'src/styles/', op: 'M' as const },
  { name: 'Nav.tsx', owner: 2, dir: 'src/components/', op: 'M' as const },
  { name: 'ThemeToggle.tsx', owner: 1, dir: 'src/components/', op: 'A' as const },
];

export function isDemoWorking(step: number, i: number): boolean {
  if (step === 0) return i === 0;
  if (step === 1) return i === 1 || i === 2;
  if (step === 2) return i === 3;
  if (step === 3) return false;
  if (step === 4) return i === 2 || i === 3;
  return false;
}

export function getDemoMessages(step: number, answerText: string): Array<[number, number, number, string, string]> {
  const all: Array<[number, number, number, string, string]> = [
    [1, 0, 1, '00:14', '做两套颜色变量和主题开关，把组件接口发给 nav。'],
    [1, 0, 2, '00:15', '修复移动端导航，接入 theme 的开关。'],
    [1, 0, 3, '00:16', '等首版就绪后检查窄屏布局和主题切换。'],
    [2, 1, 2, '00:48', '开关做好了，直接引入 ThemeToggle 就行，它自己持久化用户选择。'],
    [2, 2, 3, '01:02', '抽屉菜单接好了。请帮我检查一下 320px 最窄屏。'],
    [3, 3, 2, '01:18', '320px 下品牌全称和两个按钮挤在一起，菜单按钮超出右边界 12px。'],
    [3, 2, 0, '01:22', '有两个方案：收起品牌文字，或者把主题开关移进菜单。'],
    [4, 0, 2, '01:29', `用户选择：${answerText}`],
    [4, 2, 3, '01:43', '导航已更新，请复测。'],
    [5, 3, 0, '02:01', '320、375 和 768px 均无横向溢出，12 项测试全部通过。'],
  ];
  return all.filter((a) => a[0] <= step);
}

export function getDemoPatch(idx: number, step: number, opted: number): string[] {
  const patches: string[][] = [
    [
      ' :root {',
      '-  --bg: #faf6ed;',
      '+  --bg: #faf6ed; color-scheme: light;',
      ' }',
      '+[data-theme="dark"] {',
      '+  --bg: #161b21;',
      '+  --fg: #f4eee3;',
      '+  color-scheme: dark;',
      '+}',
    ],
    [
      ' <nav>',
      '   <Logo />',
      '-  <Wordmark />',
      step >= 4 && !opted ? '+  {!compact && <Wordmark />}' : '+  <Wordmark />',
      ...(step >= 4 && opted
        ? ['+  <Menu>', '+    <ThemeToggle />', '+  </Menu>']
        : ['+  <ThemeToggle />', '+  <Menu />']),
      ' </nav>',
    ],
    [
      '+export function ThemeToggle() {',
      '+  const { dark, toggle } = useTheme()',
      '+  return (',
      '+    <button onClick={toggle} aria-label="切换主题">',
      '+      {dark ? <Sun /> : <Moon />}',
      '+    </button>',
      '+  )',
      '+}',
    ],
  ];
  return patches[idx] ?? patches[0]!;
}

export interface DemoTraceItem {
  step: number;
  kind: 'think' | 'tool';
  from: number;
  time: string;
  status: 'running' | 'done' | 'error';
  toolName?: string;
  summary: string;
  detailText: string;
  resultText?: string;
  exitCode?: number;
  durationMs?: number;
  fileIdx?: number;
}

export const DEMO_MAIN_TRACES: readonly DemoTraceItem[] = [
  {
    step: 0,
    kind: 'think',
    from: 0,
    time: '00:02',
    status: 'done',
    summary: '先快速扫描项目结构，再按文件写边界并行拆给 theme、nav、check 三名成员…',
    detailText:
      '需求包含暗色模式（跟随系统 + 手动切换 + localStorage 持久化）以及移动端窄屏导航修复。\n' +
      '先读取 README.md 与 package.json 确认技术栈，再用 spawn 并行派发：\n' +
      '1. theme：负责 src/styles/tokens.css 与 ThemeToggle.tsx\n' +
      '2. nav：负责 src/components/Nav.tsx 移动端窄屏修复\n' +
      '3. check：等首版合流后验证 320 / 375 / 768px 布局并跑 npm test。',
    durationMs: 2100,
  },
  {
    step: 0,
    kind: 'tool',
    from: 0,
    time: '00:04',
    status: 'done',
    toolName: 'read',
    summary: 'README.md, package.json',
    detailText: JSON.stringify({ paths: ['README.md', 'package.json'] }, null, 2),
    resultText: 'React 19 + Vite 6 + Vitest 3\n已定位 src/styles/tokens.css 与 src/components/Nav.tsx',
    durationMs: 120,
  },
  {
    step: 1,
    kind: 'tool',
    from: 0,
    time: '00:14',
    status: 'done',
    toolName: 'spawn',
    summary: 'theme · nav · check (stepBack)',
    detailText: JSON.stringify({
      members: DEMO_CREW.filter(m => !m.root).map(({ name, model, role, tools }) => ({
        name, model, instructions: role,
        capabilities: tools.filter(tool => tool !== 'send' && tool !== 'sleep'),
        ...(name === 'check' ? { waitFor: ['theme', 'nav'] } : {}),
      })),
      stepBack: true,
    }, null, 2),
    resultText: '已并行创建 3 名成员并建立点对点连线：\n• theme -> src/styles/, ThemeToggle.tsx\n• nav -> src/components/Nav.tsx\n• check -> waitFor: [theme, nav]',
    durationMs: 180,
  },
  {
    step: 5,
    kind: 'tool',
    from: 3,
    time: '02:01',
    status: 'done',
    toolName: 'shell',
    summary: 'npm test',
    detailText: JSON.stringify({ command: 'npm test' }),
    resultText:
      '✓ src/components/__tests__/ThemeToggle.test.tsx (5 tests) 42ms\n' +
      '✓ src/components/__tests__/Nav.responsive.test.tsx (7 tests) 96ms\n\n' +
      'Test Files  2 passed (2)\n     Tests  12 passed (12)\n  Duration  1.81s',
    exitCode: 0,
    durationMs: 1810,
  },
];

export const DEMO_LONG_DELIVERY =
  '暗色模式与移动端导航优化已完成，所有变更均已通过类型检查与自动化回归测试：\n\n' +
  '1. **主题变量与系统跟随（theme）**\n' +
  '   - 在 `src/styles/tokens.css` 新增 `:root` 与 `[data-theme="dark"]` 语义色板，默认跟随 `prefers-color-scheme`。\n' +
  '   - 新增 `src/components/ThemeToggle.tsx`，手动切换时写入 `localStorage` 持久化，并在首屏消除白屏闪烁。\n\n' +
  '2. **移动端窄屏导航修复（nav）**\n' +
  '   - 重构 `src/components/Nav.tsx` 在 320px / 375px / 768px 断点下的布局优先级，彻底解决菜单按钮右溢出 12px 的问题。\n' +
  '   - 抽屉菜单补齐键盘焦点与 `Escape` 关闭交互。\n\n' +
  '3. **回归验收（check）**\n' +
  '   - 320 / 375 / 768px 均无横向溢出，暗色对比度达到 WCAG AA 标准，12 项单元测试全部通过。\n\n' +
  '```bash\n✓ ThemeToggle.test.tsx (5 tests)\n✓ Nav.responsive.test.tsx (7 tests)\nTests  12 passed (12)\n```\n\n' +
  '如需继续微调色板或抽屉动画，直接在下方输入框补充即可。';

export function getDemoLiveDockTraces(step: number): DemoTraceItem[] {
  if (step === 1) {
    return [
      {
        step: 1,
        kind: 'think',
        from: 1,
        time: '00:22',
        status: 'running',
        summary: '设计亮暗双主题 CSS 语义变量，保证无需改动业务组件颜色引用…',
        detailText: '1. 读取 src/styles/tokens.css 确认现有变量命名\n2. 定义 [data-theme="dark"] 覆盖层\n3. 编写 ThemeToggle.tsx 并导出 useTheme() Hook',
        durationMs: 1400,
      },
      {
        step: 1,
        kind: 'tool',
        from: 2,
        time: '00:25',
        status: 'running',
        toolName: 'read',
        summary: 'src/components/Nav.tsx:1-120',
        detailText: JSON.stringify({ path: 'src/components/Nav.tsx', startLine: 1, endLine: 120 }, null, 2),
        resultText: '正在检查 Nav.tsx 导航容器 flex 布局…',
        durationMs: 600,
      },
    ];
  }
  if (step === 2) {
    return [
      {
        step: 2,
        kind: 'tool',
        from: 3,
        time: '01:04',
        status: 'running',
        toolName: 'shell',
        summary: 'npx vitest run Nav.responsive.test.tsx',
        detailText: JSON.stringify({ command: 'npx vitest run Nav.responsive.test.tsx' }),
        resultText: '正在验证 320px / 375px / 768px 视口布局边界…',
        durationMs: 1200,
      },
    ];
  }
  if (step === 4) {
    return [
      {
        step: 4,
        kind: 'tool',
        from: 2,
        time: '01:42',
        status: 'running',
        toolName: 'edit',
        summary: 'src/components/Nav.tsx',
        detailText: JSON.stringify({ path: 'src/components/Nav.tsx' }),
        resultText: '正在按你的选择更新 320px 窄屏断点并保存…',
        durationMs: 800,
        fileIdx: 1,
      },
      {
        step: 4,
        kind: 'tool',
        from: 3,
        time: '01:46',
        status: 'running',
        toolName: 'shell',
        summary: 'npm test',
        detailText: JSON.stringify({ command: 'npm test' }),
        resultText: '正在执行完整单元测试套件…',
        durationMs: 1500,
      },
    ];
  }
  return [];
}

export const DEMO_MEMBER_LOGS: ReadonlyArray<ReadonlyArray<[number, string, string, number?]>> = [
  [
    [0, '00:00', '读取 README.md, package.json'],
    [1, '00:14', 'spawn · 创建 theme, nav, check'],
    [3, '01:28', 'org.ask_user · 询问窄屏布局方案'],
    [5, '02:04', 'org.send · 向你发送结果'],
    [5, '02:04', 'org.sleep · 结束本轮唤醒'],
  ],
  [
    [1, '00:20', '读取 src/styles/tokens.css'],
    [2, '00:36', '✎ M src/styles/tokens.css', 0],
    [2, '00:46', '✎ A src/components/ThemeToggle.tsx', 2],
    [4, '01:44', '核对主题切换状态'],
  ],
  [
    [1, '00:25', '读取 src/components/Nav.tsx'],
    [2, '01:00', '✎ M src/components/Nav.tsx', 1],
    [4, '01:42', '✎ M src/components/Nav.tsx', 1],
  ],
  [
    [2, '01:04', '检查 320px 窄屏布局'],
    [4, '01:46', '运行 npm test'],
    [5, '01:58', '✓ 12 passed · 0 failed'],
  ],
];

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
