import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { activateMockRun, calls, emitFrame, mockBridge } from './mockBridge';

// Each palette case owns its browser context, mock bridge and screenshot directory.
test.describe.configure({ mode: 'parallel' });

const runId = 'qa-original-run';
const themes = [
  { id: 'yellow', fill: [255, 210, 63, 255] },
  { id: 'orange', fill: [255, 123, 92, 255] },
  { id: 'pink', fill: [255, 93, 162, 255] },
  { id: 'green', fill: [59, 232, 138, 255] },
] as const;
const state = {
  runId, rootId: 'root', goal: '离线验收任务', status: 'stopped', minions: [
    { id: 'root', name: '验收领队', status: 'idle', parentId: null, model: 'qa' },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `worker${index}`, name: `颜色核对成员${index + 1}`, status: 'idle', parentId: 'root', model: 'qa',
    })),
  ],
};

// An explicitly configured offline fixture, not the default mockBridge models={} setup.
// The native/model boundary is mocked; these tests never contact a real model provider.
const configured = {
  models: { qa: { model: 'offline-color-fixture', contextWindowTokens: 128000 } },
  profiles: [{
    id: 'qa-color-fixture', name: '离线颜色验证（模拟）', active: true, ready: true,
    defaultModel: 'qa', modelCount: 1,
    models: { qa: { model: 'offline-color-fixture', contextWindowTokens: 128000 } },
  }],
};

const auditResources = {
  plugins: [{
    id: 'paint-audit', name: '颜色巡检插件', source: 'global', enabled: true,
    error: '离线模拟：插件配置缺少必填字段，请核对项目配置后重试。',
    diagnostics: [{ level: 'warn', stage: 'load', message: '离线模拟：扩展加载警告详情应使用正常正文，不能整段染成深橙色。' }],
  }],
  mcp: [], skills: [], warnings: ['离线模拟：部分扩展配置需要检查，请查看下面的诊断详情。'],
};
const auditLanStatus = {
  enabled: true, addresses: ['http://192.168.10.8:53500'],
  interfaces: [{ name: 'Wi-Fi', address: '192.168.10.8' }], clients: [],
  endpoints: [{ id: 'paint-endpoint', host: '192.168.10.8', port: 53500, preferredPort: 43125,
    addresses: ['http://192.168.10.8:53500'] }],
};

type Rgba = [number, number, number, number];

function hexColor(hex: string): Rgba {
  return [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16)).concat(255) as Rgba;
}

const identities = [
  { room: 'root', cls: 'aroot', fill: '#ffd23f', ink: '#15120a' },
  { room: 'member:worker0', cls: 'a0', fill: '#b48cff', ink: '#120b1f' },
  { room: 'member:worker1', cls: 'a1', fill: '#5fb8ff', ink: '#071726' },
  { room: 'member:worker2', cls: 'a2', fill: '#3ee08f', ink: '#061c10' },
  { room: 'member:worker3', cls: 'a3', fill: '#ff9a3d', ink: '#1e0f04' },
  { room: 'member:worker4', cls: 'a4', fill: '#3fd9e0', ink: '#051c1e' },
  { room: 'member:worker5', cls: 'a5', fill: '#ff5468', ink: '#20060a' },
] as const;

async function expectIdentityPalette(page: Page, themeId: string, appearance: string, info: TestInfo) {
  for (const identity of identities) {
    const avatar = page.locator(`.crew-room[data-room="${identity.room}"] .av`);
    await expect(avatar).toBeVisible();
    await expect(avatar).toHaveClass(new RegExp(`\\b${identity.cls}\\b`));
    let fill: string = identity.fill;
    // Four pre-existing theme collision adjustments remain vivid in both appearances.
    if (themeId === 'pink' && identity.cls === 'a0') fill = '#9d8cff';
    if (themeId === 'pink' && identity.cls === 'a5') fill = '#ff5449';
    if (themeId === 'orange' && identity.cls === 'a5') fill = '#ff4d7a';
    if (themeId === 'green' && identity.cls === 'a2') fill = '#b4f05c';
    await expect.poll(() => color(avatar, 'background-color'), { message: `${identity.cls} vivid identity palette` }).toEqual(hexColor(fill));
    expect(await color(avatar, 'color'), `${identity.cls} fixed dark ink palette`).toEqual(hexColor(identity.ink));
    // Existing idle-member dimming is preserved. This ratio is the palette pairing,
    // NOT the final alpha-composited screen contrast of .av.dim (opacity .68).
    await expect(avatar).toHaveCSS('opacity', identity.cls === 'aroot' ? '1' : '0.68');
    const ratio = contrast(await color(avatar, 'color'), await color(avatar, 'background-color'));
    expect(ratio, `${identity.cls} palette-pair contrast`).toBeGreaterThanOrEqual(4.5);
    info.annotations.push({ type: 'palette-contrast', description: `${appearance} ${identity.cls}: ${ratio.toFixed(2)}; opacity=${identity.cls === 'aroot' ? '1' : '.68'}; not composited contrast` });
  }
}

/** Resolve the browser's actual CSS colors without adding a synthetic UI/fixture DOM. */
async function color(element: Locator, property: string, pseudo?: string): Promise<Rgba> {
  return element.evaluate((node, { property, pseudo }) => {
    const css = getComputedStyle(node, pseudo);
    const value = css.getPropertyValue(property).trim();
    if (!value || !CSS.supports('color', value)) throw new Error(`Invalid color ${property}: ${value}`);
    const canvas = new OffscreenCanvas(1, 1);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data) as Rgba;
  }, { property, pseudo });
}

async function expectToken(element: Locator, property: string, token: string, pseudo?: string) {
  const expected = await color(element, token);
  await expect.poll(() => color(element, property, pseudo), { message: `${property} must use ${token}` }).toEqual(expected);
}

// Transparent edges keep layout metrics. The shorthand checks all four sides.
async function expectFlatSurface(element: Locator, token: string, canvas?: Locator) {
  await expect(element).toBeVisible();
  await expectToken(element, 'background-color', token);
  await expect(element).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  await expect(element).toHaveCSS('box-shadow', 'none');
  if (canvas) {
    const surface = await color(element, 'background-color');
    expect(surface[3]).toBe(255);
    expect(surface, `${token} must differ from its canvas`).not.toEqual(await color(canvas, 'background-color'));
  }
}

function contrast(foreground: Rgba, background: Rgba) {
  const luminance = (rgba: Rgba) => rgba.slice(0, 3).map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }).reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function expectPrimary(button: Locator, fill: readonly number[], info: TestInfo, label: string) {
  await expect(button).toBeEnabled();
  await expectToken(button, 'background-color', '--accent-fill');
  await expect.poll(() => color(button, 'background-color')).toEqual(fill);
  await expectToken(button, 'color', '--accent-fill-ink');
  const background = await color(button, 'background-color');
  const ink = await color(button, 'color');
  expect(ink[3], 'primary label must be opaque').toBe(255);
  expect(contrast(ink, background), `${label} default contrast`).toBeGreaterThanOrEqual(4.5);
  await button.hover();
  await expectToken(button, 'background-color', '--accent-fill-hover');
  await expectToken(button, 'color', '--accent-fill-ink');
  const hover = await color(button, 'background-color');
  expect(hover[3], 'primary hover fill must be opaque').toBe(255);
  expect(hover, 'hover must visibly differ from the default fill').not.toEqual(background);
  const hoverContrast = contrast(await color(button, 'color'), hover);
  expect(hoverContrast, `${label} hover contrast`).toBeGreaterThanOrEqual(4.5);
  info.annotations.push({ type: 'contrast', description: `${label}: default=${contrast(ink, background).toFixed(2)}, hover=${hoverContrast.toFixed(2)}` });
}

/** Opaque sRGB mixes on real surfaces: catches a deep text token reused as a graphic source. */
async function expectMix(element: Locator, property: string, fill: string, base: string, percent: number) {
  const foreground = await color(element, fill);
  const background = await color(element, base);
  const actual = await color(element, property);
  expect(actual[3], `${property} must stay opaque`).toBe(255);
  for (let channel = 0; channel < 3; channel++) {
    const expected = foreground[channel]! * percent / 100 + background[channel]! * (1 - percent / 100);
    expect(Math.abs(actual[channel]! - expected), `${property} must mix ${fill}, not its deep text counterpart`).toBeLessThanOrEqual(1);
  }
}

/** Representative reachable production paths, not a browser crawl of every dynamic state. */
async function expectReachablePaint(page: Page, info: TestInfo) {
  let sequence = 0;
  const event = (type: string, minionId: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    emitFrame(page, { type: 'event', event: { type, runId, minionId, timestamp: new Date(Date.now() + sequence++ * 1000).toISOString(), data, ...extra } });
  await page.locator('[data-room="team"]').click();
  for (const identity of identities) {
    const id = identity.room === 'root' ? 'root' : identity.room.slice('member:'.length);
    await event('mailbox.send', id, { to: 'user', content: `颜色里程碑 ${id}` });
    await event('model.complete', id, {}, { model: 'qa', durationMs: 500,
      usage: { inputTokens: id === 'root' ? 32000 : id === 'worker0' ? 83200 : 115200, outputTokens: 10, totalTokens: 115210 } });
  }
  const message = '> [@验收领队]: 普通引用内容\n\n正文提及 @颜色核对成员2\n\n- [x] 已核对只读任务控件';
  await event('mailbox.send', 'worker0', { to: 'user', content: message });
  const report = page.locator('.chat-msg').filter({ hasText: '正文提及' });
  await expect(report).toBeVisible();
  await expectToken(report.locator('.chat-msg-name'), 'color', '--fg');
  for (const chip of [report.locator('.chat-msg-recipient'), report.locator('.reply-quote-chip'), report.locator('.mention-chip')]) {
    await expect(chip).toBeVisible();
    await expectToken(chip, 'background-color', '--elev');
    await expectToken(chip, 'border-top-color', '--line2');
    await expectToken(chip, 'color', '--fg');
  }
  const task = report.getByRole('checkbox');
  await expect(task).toBeChecked();
  await expectToken(task, 'accent-color', '--accent-fill');
  await report.hover();
  await report.getByRole('button', { name: '引用回复 @颜色核对成员1', exact: true }).click();
  const reply = page.locator('.composer-reply-bar');
  await expect(reply).toBeVisible();
  await expect(reply).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  await expect(reply).toHaveCSS('border-left-width', '3px');
  const replyAuthor = reply.locator('.reply-bar-chip');
  await expect(replyAuthor).toBeVisible();
  await expectToken(replyAuthor, 'color', '--fg');
  await expectToken(replyAuthor, 'background-color', '--elev');
  await expectToken(replyAuthor, 'border-top-color', '--line2');
  for (const [room, level, token] of [
    ['root', 'is-ok', '--g-fill'], ['member:worker0', 'is-warn', '--o-fill'], ['member:worker1', 'is-high', '--r-fill'],
  ]) {
    const ring = page.locator(`.crew-room[data-room="${room}"] .ctx-ring`);
    await expect(ring).toHaveClass(new RegExp(level!));
    await expectToken(ring.locator('.ctx-ring-fill'), 'stroke', token!);
    await expectToken(ring.locator('.ctx-ring-track'), 'stroke', '--line2');
  }
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath('reachable-chips-reply-context.png') });
  await reply.getByRole('button', { name: /取消引用/ }).click();

  // Real reducer events drive model/identity, successful tool and failed tool segments.
  for (const [id, failed] of [['worker0', false], ['worker1', true]] as const) {
    const data = { name: 'workspace.shell', toolCallId: `paint-${id}`, arguments: '{"command":"offline-paint-check"}' };
    await event('tool.start', id, data);
    await event(failed ? 'tool.error' : 'tool.complete', id, { ...data, result: '离线模拟输出', error: failed ? '离线模拟错误' : undefined }, { durationMs: 500 });
  }
  await expectToken(page.locator('.trace-agent').first(), 'color', '--fg');
  const runningDot = page.locator('.crew-room[data-room="member:worker0"] .member-dot');
  await expect(runningDot).toHaveClass(/tone-running/);
  await expectToken(runningDot, 'border-top-color', '--g-fill');
  await page.locator('.foot-bar .ledger-link').click();
  const work = page.locator('#work');
  await work.getByRole('button', { name: '执行时间线与统计', exact: true }).click();
  await expect(work.locator('.lane-abs-seg.is-model')).toHaveCount(7);
  const identityTokens = ['--y-fill', '--p-fill', '--b2-fill', '--g-fill', '--o-fill', '--c-fill', '--r-fill'];
  for (let index = 0; index < identityTokens.length; index++) {
    await expectToken(work.locator('.lane-row').nth(index).locator('.lane-abs-seg.is-model'), 'background-color', identityTokens[index]!);
    const milestone = work.locator('.trace').filter({ hasText: `颜色里程碑 ${index ? `worker${index - 1}` : 'root'}` });
    await expect(milestone).toBeVisible();
    await expectToken(milestone.locator('p'), 'color', '--fg');
    // Marker uses identity paint without brightening the milestone's body text.
    await expect.poll(() => color(milestone, 'background-color', '::before')).toEqual(
      await color(page.locator(`.crew-room[data-room="${identities[index]!.room}"] .av`), 'background-color'));
  }
  await expectToken(work.locator('.lane-row').nth(1).locator('.lane-abs-seg.is-tool'), 'background-color', '--b2-fill');
  await expectToken(work.locator('.lane-row').nth(2).locator('.lane-abs-seg.is-tool'), 'background-color', '--r-fill');
  await page.screenshot({ path: info.outputPath('reachable-ledger-timeline.png') });
  const userMilestone = work.locator('.trace.is-user').first();
  await expect(userMilestone).toBeVisible();
  await expectToken(userMilestone, 'background-color', '--accent-fill', '::before');
  await event('minion.configure', 'worker0', { writablePaths: ['desktop/src/**', '!desktop/src/secrets/**'], fields: ['writablePaths'] });
  await event('minion.wait', 'worker0', { targets: ['worker1'], pending: ['worker1'], mode: 'all' });
  await event('minion.wait', 'worker1', { targets: ['worker0'], pending: ['worker0'], mode: 'all' });
  const waitingDot = page.locator('.crew-room[data-room="member:worker0"] .member-dot');
  await expect(waitingDot).toHaveClass(/tone-peer-wait/);
  await expectToken(waitingDot, 'border-top-color', '--p-fill');
  await expectToken(waitingDot, 'background-color', '--p-fill');
  await work.getByRole('button', { name: '团队拓扑与等待链', exact: true }).click();
  await expectToken(work, 'background-color', '--bg');
  const card = work.locator('.topo-node:not(.is-running, .is-waiting, .is-cycle, .is-retired)').first();
  await expectFlatSurface(card, '--elev', work);
  for (const mark of await work.locator('.topo-cycle-alert').all()) {
    await expect(mark).toBeVisible();
    await expectToken(mark, 'background-color', '--r-fill');
    await expectToken(mark, 'color', '--r-fill-ink');
    expect(contrast(await color(mark, 'color'), await color(mark, 'background-color'))).toBeGreaterThanOrEqual(4.5);
  }
  await expect(work.locator('.topo-cycle-alert')).toHaveCount(2);
  for (const [scope, token] of [['is-writable', '--g'], ['is-exclude', '--o']]) {
    const chip = work.locator(`.topo-scope-chip.${scope}`);
    await expect(chip).toBeVisible();
    await expectToken(chip, 'color', token!);
    const background = await color(chip, 'background-color');
    const fill = await color(chip, `${token}-fill`);
    expect(background[3], 'scope keeps its original 10% alpha').toBe(26);
    // Canvas stores premultiplied 8-bit channels; round-trip the expected 10% fill
    // identically instead of adding an arbitrary unpremultiplied RGB tolerance.
    const expected = await chip.evaluate((_node, fill) => {
      const ctx = new OffscreenCanvas(1, 1).getContext('2d')!;
      ctx.fillStyle = `rgba(${fill[0]}, ${fill[1]}, ${fill[2]}, 0.1)`;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    }, fill);
    expect(background).toEqual(expected);
  }
  await page.screenshot({ path: info.outputPath('reachable-topology.png') });
  await page.keyboard.press('Control+j');

  await page.locator('.nav-dock').getByRole('button', { name: '插件 / MCP / 技能' }).click();
  const extensions = page.getByRole('dialog', { name: '扩展、插件与技能中心' });
  const warning = extensions.locator('.ext-warnings-bar');
  await expect(warning).toBeVisible();
  await expectToken(warning.locator('span'), 'color', '--fg');
  await expectMix(warning, 'background-color', '--o-fill', '--paper', 9);
  const warningIcon = warning.locator(':scope > svg');
  await expectToken(warningIcon, 'background-color', '--o-fill');
  await expectToken(warningIcon, 'color', '--o-fill-ink');
  await expectToken(warningIcon, 'stroke', '--o-fill-ink');
  expect(contrast(await color(warningIcon, 'color'), await color(warningIcon, 'background-color'))).toBeGreaterThanOrEqual(4.5);
  for (const [level, token] of [['warn', '--o'], ['error', '--r']]) {
    const diagnostic = extensions.locator(`.ext-diag-row.is-${level}`);
    await expect(diagnostic).toBeVisible();
    await expectToken(diagnostic.locator('.ext-diag-msg'), 'color', '--fg');
    await expectToken(diagnostic.locator('.ext-diag-badge'), 'color', token!);
    await expectMix(diagnostic, 'background-color', `${token}-fill`, '--paper', 7);
  }
  await page.screenshot({ path: info.outputPath('reachable-extension-diagnostics.png') });
  await page.keyboard.press('Escape');
  await expect(extensions).toHaveCount(0);

  await page.getByRole('button', { name: '手机连接', exact: true }).click();
  const lan = page.locator('.lan-access-dialog');
  const portHint = lan.getByText(/端口 43125 被占用/);
  await expect(portHint).toBeVisible();
  // This existing compact-note is neutral supplementary text, not an orange badge.
  await expectToken(portHint, 'color', '--dim');
  await page.screenshot({ path: info.outputPath('reachable-lan-port-warning.png') });
  await page.getByRole('button', { name: '关闭手机连接', exact: true }).click();

  await page.locator('.nav-dock').getByRole('button', { name: '上下文压缩', exact: true }).click();
  const compact = page.getByRole('dialog', { name: '上下文压缩', exact: true });
  const autoCompact = compact.getByRole('switch', { name: '自动压缩', exact: true });
  await expect(autoCompact).toBeChecked();
  await expectToken(autoCompact, 'background-color', '--accent-fill');
  await expectToken(autoCompact, 'background-color', '--accent-fill-ink', '::before');
  expect(contrast(await color(autoCompact, 'background-color', '::before'), await color(autoCompact, 'background-color'))).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({ path: info.outputPath('reachable-compact-switch.png') });
  await compact.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.locator('.corner-attention-pill, .choices, .answer-send')).toHaveCount(0);
}

for (const theme of themes) {
  for (const appearance of ['dark', 'light'] as const) {
    test(`${theme.id} ${appearance}: normal conversation, identity palette and action colors`, async ({ page }, info) => {
      test.setTimeout(45000);
      await page.setViewportSize({ width: 1600, height: 1000 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.addInitScript(preferences => {
        localStorage.setItem('clawminions.desktop.theme', preferences.theme);
        localStorage.setItem('clawminions.desktop.appearance', preferences.appearance);
      }, { theme: theme.id, appearance });
      await mockBridge(page, {
        readyOverrides: { ...configured, resources: auditResources },
        rpcResults: { getLanStatus: auditLanStatus },
      });
      await page.goto('/');
      if (theme.id === 'yellow') await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      else await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
      await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance);
      await activateMockRun(page);
      await emitFrame(page, { type: 'state', state });

      // The brand mask keeps its dimensions: dark ship on vivid fill in light
      // appearance, vivid ship on the existing nav-dock surface in dark appearance.
      const logo = page.locator('.dock-logo');
      const brandMask = logo.locator('.brand-ship-mask');
      await expect(brandMask).toBeVisible();
      await expect(brandMask).toHaveCSS('width', '32px');
      await expect(brandMask).toHaveCSS('height', '32px');
      await expect(logo).toHaveCSS('opacity', '1');
      await expect(brandMask).toHaveCSS('opacity', '1');
      const brandToken = appearance === 'light' ? '--accent-fill-ink' : '--accent-fill';
      await expectToken(logo, 'color', brandToken);
      await expectToken(brandMask, 'background-color', brandToken);
      if (appearance === 'light') {
        await expectToken(logo, 'background-color', '--accent-fill');
        expect(await color(logo, 'background-color')).toEqual(theme.fill);
        const radius = await logo.evaluate(node => getComputedStyle(node).getPropertyValue('--r-s').trim());
        await expect(logo).toHaveCSS('border-radius', radius);
      } else {
        expect(await color(brandMask, 'background-color')).toEqual(theme.fill);
      }
      const brandBackground = await color(appearance === 'light' ? logo : page.locator('.nav-dock'), 'background-color');
      expect(brandBackground[3], 'brand support surface must be opaque').toBe(255);
      const brandContrast = contrast(await color(brandMask, 'background-color'), brandBackground);
      expect(brandContrast, 'brand mask against its actual opaque support surface').toBeGreaterThanOrEqual(4.5);
      info.annotations.push({ type: 'contrast', description: `brand mask/support: ${brandContrast.toFixed(2)}` });

      await expectIdentityPalette(page, theme.id, appearance, info);
      await expectPrimary(page.locator('.sr-new-btn'), theme.fill, info, 'new session');
      await page.mouse.move(0, 0);

      // A normal send-to-user conversation does not create an askUser A/B question.
      for (const [from, to, content] of [
        ['user', 'root', '请核对普通消息与七位成员的身份颜色。'],
        ['root', 'user', '普通消息已收到，成员正在待命，可继续发送补充说明。'],
      ]) {
        await emitFrame(page, { type: 'event', event: {
          type: 'mailbox.send', runId, minionId: from, data: { to, content },
        } });
      }
      await expect(page.locator('.chat-msg.is-user')).toBeVisible();
      const userAvatar = page.locator('.chat-msg.is-user .av.ayou');
      await expect(userAvatar).toBeVisible();
      await expectToken(userAvatar, 'background-color', '--elev');
      await expectToken(userAvatar, 'color', '--fg');
      await expectToken(userAvatar, 'border-top-color', '--line2');
      await expect(userAvatar).toHaveCSS('border-top-style', 'solid');
      expect(parseFloat(await userAvatar.evaluate(node => getComputedStyle(node).borderTopWidth))).toBeGreaterThan(0);
      const userIcon = userAvatar.locator('svg');
      await expect(userIcon).toBeVisible();
      await expectToken(userIcon, 'color', '--fg');
      await expectToken(userIcon, 'stroke', '--fg');
      await expect(page.locator('.chat-msg').filter({ hasText: '普通消息已收到' })).toBeVisible();
      await expect(page.locator('.corner-attention-pill, .choices, .answer-send')).toHaveCount(0);

      const chat = page.locator('#chat');
      const agentBubble = chat.locator('.chat-msg.is-agent .chat-bubble');
      await expectToken(chat, 'background-color', '--paper');
      await expectFlatSurface(agentBubble, '--card-surface', chat);
      await expectToken(agentBubble, 'background-color', appearance === 'light' ? '--bg' : '--elev');
      await expectFlatSurface(chat.locator('.chat-msg.is-user .chat-bubble'), '--accent-fill', chat);
      const room = page.locator('.crew-room.on');
      await expectFlatSurface(room, '--accent-soft');
      await expectToken(room, 'color', '--fg');
      await expect(room).toHaveCSS('outline-style', 'none');

      // A reachable normal picker, not a synthetic A/B choice, supplies selected color coverage.
      await page.locator('.composer-recipient').click();
      const menu = page.getByRole('listbox', { name: '选择发送对象' });
      const selected = menu.locator('[aria-selected="true"] .recipient-check');
      await expect(selected).toHaveCount(1);
      await expectToken(selected, 'background-color', '--accent-soft');
      await expectToken(selected, 'color', '--fg');
      await expect(selected.locator('svg')).toBeVisible();
      for (const check of [selected, menu.locator('[aria-selected="false"] .recipient-check').first()]) {
        await expectToken(check, 'border-top-color', '--dim');
        await expect(check).toHaveCSS('border', /1px solid/);
      }
      expect(await color(selected, 'background-color')).not.toEqual(theme.fill);
      const input = page.getByRole('textbox', { name: '输入消息', exact: true });
      await input.press('Escape');
      await expect(menu).toHaveCount(0);

      // Textarea focus is shown on the input shell. Tab reaches the compact actions button.
      const shell = page.locator('#reply .inbar:focus-within');
      await expect(input).toBeFocused();
      await expect(shell).toHaveCSS('border', /1px solid/);
      expect((await color(shell, 'border-top-color'))[3]).toBeGreaterThan(0);
      await page.keyboard.press('Tab');
      const more = shell.locator('.composer-tools .slash-btn:focus-visible');
      await expect(more).toHaveAccessibleName('更多操作');
      await expect(more).toBeFocused();
      await expect(more).toHaveCSS('outline-style', 'solid');
      expect(await more.evaluate(node => parseFloat(getComputedStyle(node).outlineWidth))).toBeGreaterThan(0);
      await expectToken(more, 'outline-color', '--accent-line');
      expect((await color(more, 'outline-color'))[3]).toBeGreaterThan(0);
      await page.screenshot({ path: info.outputPath('keyboard-focus.png') });
      await page.keyboard.press('Shift+Tab');
      await expect(input).toBeFocused();
      await page.screenshot({ path: info.outputPath('input-focus.png') });

      // The reachable first-use notice has neutral body/button text, not muddy
      // dark-accent labels; its independent warning mark has a vivid opaque fill.
      const notice = page.getByRole('region', { name: '首次使用引导', exact: true });
      await expect(notice).toBeVisible();
      await expect(notice).toHaveCSS('opacity', '1');
      const noticeText = notice.locator('span');
      await expect(noticeText).toHaveCSS('opacity', '1');
      await expectToken(noticeText, 'color', '--fg');
      const noticeBackground = await color(notice, 'background-color');
      expect(noticeBackground[3], 'notice background must be opaque, not layered alpha over gray').toBe(255);
      const paper = await color(notice, '--paper');
      const warningFill = hexColor('#ff9a3d');
      for (let channel = 0; channel < 3; channel++) {
        const expected = Math.round(warningFill[channel]! * 0.1 + paper[channel]! * 0.9);
        expect(Math.abs(noticeBackground[channel]! - expected), 'notice uses 10% vivid orange mixed directly with paper').toBeLessThanOrEqual(1);
      }
      const noticeContrast = contrast(await color(noticeText, 'color'), noticeBackground);
      expect(noticeContrast, 'notice body on actual opaque notice background').toBeGreaterThanOrEqual(4.5);
      for (const button of await notice.getByRole('button').all()) {
        await expectToken(button, 'color', '--fg');
        await expectToken(button, 'border-top-color', '--line2');
        expect(await color(button, 'color'), 'notice labels must not use deep accent').not.toEqual(await color(button, '--accent'));
        expect(contrast(await color(button, 'color'), noticeBackground), 'notice button label contrast').toBeGreaterThanOrEqual(4.5);
      }
      await expectToken(notice, 'background-color', '--o-fill', '::before');
      await expectToken(notice, 'color', '--o-fill-ink', '::before');
      expect(await color(notice, 'background-color', '::before')).toEqual(warningFill);
      expect(await color(notice, 'color', '::before')).toEqual(hexColor('#1e0f04'));
      const warningContrast = contrast(await color(notice, 'color', '::before'), await color(notice, 'background-color', '::before'));
      expect(warningContrast, 'warning glyph on its opaque vivid orange mark').toBeGreaterThanOrEqual(4.5);
      await expect.poll(() => notice.evaluate(node => getComputedStyle(node, '::before').content)).toContain('⚠');
      info.annotations.push({ type: 'contrast', description: `notice body/background: ${noticeContrast.toFixed(2)}; warning glyph/fill: ${warningContrast.toFixed(2)}` });

      // Exercise the stopped-run follow-up RPC, keeping the pre-existing behavior assertion.
      await input.fill('核对普通流程的主操作颜色');
      const send = page.locator('#reply .send-pill');
      await expectPrimary(send, theme.fill, info, 'normal composer send');
      await page.mouse.move(0, 0);
      await expectToken(send, 'background-color', '--accent-fill');
      await send.click();
      await expect(input).toHaveValue('');
      const sent = (await calls(page)).filter(call => ['continueRun', 'sendFromUser'].includes(call.method));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method: 'continueRun', params: { runId, followUp: '核对普通流程的主操作颜色' } });
      await expect(page.locator('.corner-attention-pill, .choices, .answer-send')).toHaveCount(0);
      await expectIdentityPalette(page, theme.id, appearance, info);
      await page.screenshot({ path: info.outputPath('conversation.png') });

      await page.getByRole('button', { name: '偏好与提示音', exact: true }).click();
      const preferences = page.getByRole('dialog', { name: '偏好设置', exact: true });
      const done = preferences.getByRole('button', { name: '完成', exact: true });
      await expectPrimary(done, theme.fill, info, 'preferences done');
      await page.mouse.move(0, 0);
      await expectToken(done, 'background-color', '--accent-fill');
      const secondary = preferences.getByRole('button', { name: '恢复默认偏好', exact: true });
      await expect(secondary).toBeEnabled();
      await expect(secondary).toHaveCSS('border-top-style', 'solid');
      expect(parseFloat(await secondary.evaluate(node => getComputedStyle(node).borderTopWidth))).toBeGreaterThan(0);
      expect((await color(secondary, 'border-top-color'))[3]).toBeGreaterThan(0);
      expect(await color(secondary, 'background-color'), 'secondary is not solid accent').not.toEqual(theme.fill);
      await secondary.hover();
      await expect(secondary).toHaveCSS('border-top-style', 'solid');
      expect((await color(secondary, 'border-top-color'))[3]).toBeGreaterThan(0);
      expect(await color(secondary, 'background-color')).not.toEqual(theme.fill);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: info.outputPath('preferences.png') });
      await done.click();
      await expect(preferences).toHaveCount(0);
      await expectReachablePaint(page, info);
    });
  }
}

for (const theme of themes) {
  for (const appearance of ['dark', 'light'] as const) {
    test(`${theme.id} ${appearance}: optional askUser compatibility fixture colors`, async ({ page }, info) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.addInitScript(preferences => {
        localStorage.setItem('clawminions.desktop.theme', preferences.theme);
        localStorage.setItem('clawminions.desktop.appearance', preferences.appearance);
      }, { theme: theme.id, appearance });
      await mockBridge(page, { readyOverrides: configured });
      await page.goto('/');
      if (theme.id === 'yellow') await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      else await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
      await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance);
      await activateMockRun(page);
      await emitFrame(page, { type: 'state', state });
      await expectPrimary(page.locator('.sr-new-btn'), theme.fill, info, 'new session');
      await page.mouse.move(0, 0);
      for (const [from, to, content] of [
        ['user', 'root', '请核对主题、主操作与警示颜色。'],
        ['root', 'user', '已整理颜色核对结果，请确认后继续。'],
      ]) {
        await emitFrame(page, { type: 'event', event: {
          type: 'mailbox.send', runId, minionId: from, data: { to, content },
        } });
      }
      await expect(page.locator('.chat-msg.is-user')).toBeVisible();
      await expect(page.locator('.chat-msg').filter({ hasText: '已整理颜色核对结果' })).toBeVisible();

      // This is the production stopped-run composer, not a rendered color swatch.
      const input = page.getByRole('textbox', { name: '输入消息', exact: true });
      await input.fill('核对主操作颜色');
      const send = page.locator('#reply .send-pill');
      await expectPrimary(send, theme.fill, info, 'composer send');
      await page.mouse.move(0, 0);
      await expectToken(send, 'background-color', '--accent-fill');
      await send.click();
      await expect(input).toHaveValue('');
      const sent = (await calls(page)).filter(call => ['continueRun', 'sendFromUser'].includes(call.method));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ method: 'continueRun', params: { runId, followUp: '核对主操作颜色' } });

      // Optional askUser compatibility only: this synthetic user.question is NOT
      // produced by the default mailbox.send/user.message conversation workflow.
      await emitFrame(page, { type: 'event', event: {
        type: 'user.question', runId, minionId: 'root', data: { question: '请确认颜色核对结果\nA. 颜色正确\nB. 需要调整' },
      } });
      const attention = page.locator('.corner-attention-pill');
      await expect(attention).toBeVisible();
      await expectToken(attention, 'color', '--o');
      const attentionMark = attention.locator('.corner-attention-mark');
      await expect(attentionMark).toHaveText('!');
      await expect(attentionMark).toBeVisible();
      await expectToken(attentionMark, 'background-color', '--o-fill');
      await expectToken(attentionMark, 'color', '--o-fill-ink');
      const warningContrast = contrast(await color(attentionMark, 'color'), await color(attentionMark, 'background-color'));
      expect(warningContrast, 'attention ! contrast').toBeGreaterThanOrEqual(4.5);
      info.annotations.push({ type: 'contrast', description: `attention !: ${warningContrast.toFixed(2)}` });
      const choice = page.locator('.choices .choice').filter({ hasText: '颜色正确' });
      await choice.click();
      await expect(choice).toHaveAttribute('aria-pressed', 'true');
      await expectFlatSurface(choice, '--accent-soft');
      await expectToken(choice, 'color', '--fg');
      const selectedKey = choice.locator('kbd');
      await expectToken(selectedKey, 'background-color', '--elev');
      await expectToken(selectedKey, 'color', '--mute');
      expect(await color(selectedKey, 'background-color')).not.toEqual(theme.fill);
      await expectPrimary(page.locator('.answer-send'), theme.fill, info, 'answer send');
      await page.mouse.move(0, 0);
      await expectToken(page.locator('.answer-send'), 'background-color', '--accent-fill');
      await page.screenshot({ path: info.outputPath('optional-question.png') });

      // In the compatibility fixture's non-asker room, the guide needs an independent warning glyph.
      await page.locator('[data-room="member:worker0"]').click();
      const pendingName = page.locator('.is-pending-guide strong');
      await expect(pendingName).toBeVisible();
      await expectToken(pendingName, 'color', '--fg');
      await expect.poll(() => pendingName.evaluate(node => getComputedStyle(node, '::before').content)).not.toMatch(/^(none|normal|""|\'\')$/);
      await expectToken(pendingName, 'background-color', '--o-fill', '::before');
      await expectToken(pendingName, 'color', '--o-fill-ink', '::before');
      expect(contrast(await color(pendingName, 'color', '::before'), await color(pendingName, 'background-color', '::before'))).toBeGreaterThanOrEqual(4.5);
      await page.getByRole('button', { name: '前往回答 →', exact: true }).click();

      await page.getByRole('button', { name: '偏好与提示音', exact: true }).click();
      const preferences = page.getByRole('dialog', { name: '偏好设置', exact: true });
      const done = preferences.getByRole('button', { name: '完成', exact: true });
      await expectPrimary(done, theme.fill, info, 'preferences done');
      await page.mouse.move(0, 0);
      await expectToken(done, 'background-color', '--accent-fill');

      const secondary = preferences.getByRole('button', { name: '恢复默认偏好', exact: true });
      await expect(secondary).toBeEnabled();
      await expect(secondary).toHaveCSS('border-top-style', 'solid');
      expect(parseFloat(await secondary.evaluate(node => getComputedStyle(node).borderTopWidth))).toBeGreaterThan(0);
      expect((await color(secondary, 'border-top-color'))[3]).toBeGreaterThan(0);
      expect(await color(secondary, 'background-color'), 'secondary must not be a solid accent action').not.toEqual(theme.fill);
      await secondary.hover();
      await expect(secondary).toHaveCSS('border-top-style', 'solid');
      expect((await color(secondary, 'border-top-color'))[3]).toBeGreaterThan(0);
      expect(await color(secondary, 'background-color')).not.toEqual(theme.fill);
      await page.mouse.move(0, 0);

      await page.screenshot({ path: info.outputPath('optional-preferences.png') });
      await done.click();
      await expect(preferences).toHaveCount(0);
    });
  }
}

for (const theme of themes) {
  test(`${theme.id}: actual plugin accent applies and clears back to built-in tokens`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.addInitScript(themeId => {
      localStorage.setItem('clawminions.desktop.theme', themeId);
      localStorage.setItem('clawminions.desktop.appearance', 'light');
    }, theme.id);
    const customFill: Rgba = [51, 136, 221, 255];
    await mockBridge(page, { readyOverrides: { ...configured, resources: {
      plugins: [{
        id: 'color-compat', name: '兼容主题插件', source: 'global', enabled: true,
        uiContributions: [{ id: 'blue', pluginId: 'color-compat', kind: 'theme', label: '兼容蓝色', accent: '#3388dd' }],
      }], mcp: [], skills: [], warnings: [],
    } } });
    await page.goto('/');
    await activateMockRun(page);
    await emitFrame(page, { type: 'state', state });
    const primary = page.locator('.sr-new-btn');
    await expect.poll(() => color(primary, 'background-color')).toEqual(theme.fill);
    const builtinHover = await color(primary, '--accent-fill-hover');
    const builtinInk = await color(primary, '--accent-fill-ink');

    const extensionsButton = page.locator('.nav-dock').getByRole('button', { name: '插件 / MCP / 技能' });
    const dialog = page.getByRole('dialog', { name: '扩展、插件与技能中心' });
    const pluginTheme = dialog.getByRole('group', { name: '插件主题强调色' }).getByRole('button', { name: /兼容蓝色/ });
    await extensionsButton.click();
    await pluginTheme.click();
    await expect(pluginTheme).toHaveClass(/active/);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.mouse.move(0, 0);
    await expect.poll(() => color(primary, 'background-color')).toEqual(customFill);
    await expectToken(primary, 'background-color', '--accent-fill');
    await expectToken(primary, 'color', '--accent-fill-ink');
    await expect.poll(() => color(page.locator('.crew-room[data-room="root"] .av.aroot'), 'background-color')).toEqual(hexColor('#ffd23f'));
    await primary.hover();
    await expectToken(primary, 'background-color', '--accent-fill-hover');
    await page.mouse.move(0, 0);

    // The real theme button toggles its accent off; no synthetic CSS/token writes.
    await extensionsButton.click();
    await expect(pluginTheme).toHaveClass(/active/);
    await pluginTheme.click();
    await expect(pluginTheme).not.toHaveClass(/active/);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.mouse.move(0, 0);
    expect(await page.locator('html').evaluate(node => (node as HTMLElement).style.getPropertyValue('--accent'))).toBe('');
    expect(await page.evaluate(() => localStorage.getItem('clawminions.desktop.customAccent'))).toBeNull();
    await expect.poll(() => color(primary, 'background-color')).toEqual(theme.fill);
    await expectToken(primary, 'color', '--accent-fill-ink');
    expect(await color(primary, '--accent-fill-ink')).toEqual(builtinInk);
    expect(await color(primary, '--accent-fill-hover')).toEqual(builtinHover);
    await primary.hover();
    await expectToken(primary, 'background-color', '--accent-fill-hover');
  });
}

// Explicitly simulated fallback: Chromium still supports corner-shape. Removing only
// its guarded enhancement rules models an engine ignoring @supports; not WebKit proof.
test('ordinary conversation: simulated unsupported corner-shape retains base radii', async ({ page }, info) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockBridge(page, { readyOverrides: configured });
  await page.goto('/');
  await activateMockRun(page);
  await emitFrame(page, { type: 'state', state });
  await emitFrame(page, { type: 'event', event: {
    type: 'mailbox.send', runId, minionId: 'root', data: { to: 'user', content: '普通消息：不支持 corner-shape 时仍保留基础圆角。' },
  } });
  const bubble = page.locator('.chat-msg').filter({ hasText: '普通消息：不支持 corner-shape' }).locator('.chat-bubble');
  await expect(bubble).toBeVisible();
  const evidence = await page.evaluate(() => {
    const removed: string[] = [];
    const walk = (sheet: CSSStyleSheet | CSSGroupingRule) => {
      for (let index = sheet.cssRules.length - 1; index >= 0; index--) {
        const rule = sheet.cssRules[index]!;
        if (rule instanceof CSSSupportsRule && rule.conditionText.includes('corner-shape')) {
          removed.push(rule.cssText);
          sheet.deleteRule(index);
        } else if (rule instanceof CSSImportRule && rule.styleSheet) walk(rule.styleSheet);
        else if (rule instanceof CSSGroupingRule) walk(rule);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) walk(sheet);
    const css = getComputedStyle(document.documentElement);
    return {
      browser: navigator.userAgent, actualSupport: CSS.supports('corner-shape', 'squircle'), removed,
      baseRadii: ['--r-s', '--r-m', '--r-l', '--r-xl'].map(token => css.getPropertyValue(token).trim()),
    };
  });
  expect(evidence.removed.length).toBeGreaterThanOrEqual(3);
  expect(evidence.baseRadii).toEqual(['6px', '10px', '18px', '22px']);
  await expect(bubble).toHaveCSS('border-radius', '18px');
  await expect(bubble).toHaveCSS('corner-shape', /^(round|superellipse\(1\))$/);
  await expectPrimary(page.locator('.sr-new-btn'), themes[0].fill, info, 'fallback primary');
  await page.mouse.move(0, 0);
  await expect(page.locator('.corner-attention-pill, .choices, .answer-send')).toHaveCount(0);
  await info.attach('simulated-fallback-evidence.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  await page.screenshot({ path: info.outputPath('conversation-simulated-corner-fallback.png') });
});
