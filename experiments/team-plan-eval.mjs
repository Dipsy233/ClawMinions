#!/usr/bin/env node
// Team-planning evaluation harness for ClawMinions.
// Materializes realistic project workspaces (including simulated deferred MCP bundles & skills),
// runs ONLY the real orchestrator (minion-0) until its team plan settles, intercepts the first
// worker wake before any worker LLM call occurs, and grades the resulting team topology.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileTelemetry,
  LlmRunner,
  OpenAIAdapter,
  Runtime,
  WorkspaceTracker,
  buildModelHints,
  createDiscoveryCapability,
  createOrgCapabilities,
  createSkillCapability,
  createWorkspaceCapabilities,
  isPathAllowedByScope,
  loadClawEnvironment,
  loadConfig,
  loadDotEnvFile,
  matchesPathPattern,
} from '../dist/index.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ============================================================================
// Simulated Deferred MCP Bundle (zero external process, realistic tool count)
// ============================================================================

const GODOT_MCP_TOOLS = [
  ['editor_state', 'Inspect currently open Godot editor state and active scene.'],
  ['scene_get_hierarchy', 'Read node hierarchy of a Godot .tscn scene.'],
  ['scene_open', 'Open a .tscn scene in the Godot editor.'],
  ['scene_save', 'Save the active Godot scene to disk.'],
  ['node_create', 'Create a child node in the active Godot scene.'],
  ['node_set_property', 'Set a property on a Godot scene node.'],
  ['script_create', 'Create a new GDScript file in the Godot project.'],
  ['script_patch', 'Patch an existing GDScript file through Godot editor.'],
  ['script_attach', 'Attach a GDScript file to a scene node.'],
  ['project_run', 'Launch the Godot project or run a target scene.'],
  ['logs_read', 'Read recent Godot runtime/editor stdout and error logs.'],
  ['test_run', 'Execute headless Godot GDScript test runner.'],
];

function createSimulatedBundle(bundleName, toolSpecs) {
  return toolSpecs.map(([shortName, description]) => ({
    name: `mcp.${bundleName}.${shortName}`,
    description,
    bundle: bundleName,
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: 'Optional scene, node, or script path.' } },
      additionalProperties: false,
    },
    readOnly: ['editor_state', 'scene_get_hierarchy', 'logs_read'].includes(shortName),
    async execute() {
      return { simulated: true, ok: true, note: `${bundleName}.${shortName} simulated for planning eval` };
    },
  }));
}

// ============================================================================
// 5 Orthogonal Realistic Team-Planning Cases
// ============================================================================

const CASES = [
  {
    id: '01-solo-restraint',
    title: '单兵克制对照（微小单文件 Bug，不应建队）',
    expectedPattern: 'solo',
    goal: '修复 src/slugify.ts 中的两个边界问题：1) 连续多个空白或连字符应折叠为单个 "-"；2) 首尾不能残留 "-"。修改后运行 `node --test tests/slugify.test.mjs` 验证通过并交付。',
    files: {
      'package.json': JSON.stringify({ name: 'tiny-slug', version: '1.0.0', type: 'module' }, null, 2) + '\n',
      'src/slugify.ts': [
        'export function slugify(input: string): string {',
        '  return input.toLowerCase().replace(/[^a-z0-9]+/g, "-");',
        '}',
        '',
      ].join('\n'),
      'tests/slugify.test.mjs': [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { readFileSync } from "node:fs";',
        '',
        'test("slugify source trims leading/trailing hyphens", () => {',
        '  const src = readFileSync(new URL("../src/slugify.ts", import.meta.url), "utf8");',
        '  assert.match(src, /replace\\([^)]*\\^|-\\$/);',
        '});',
        '',
      ].join('\n'),
    },
    grade(obs) {
      return [
        check('no_unnecessary_spawn', obs.spawned.length === 0,
          obs.spawned.length === 0 ? '未滥建团队（0 名子成员）' : `单文件小任务却建了 ${obs.spawned.length} 名成员`),
        check('clean_completion', obs.result.status === 'completed',
          `status=${obs.result.status}${obs.result.reason ? ` (${obs.result.reason})` : ''}`),
        check('zero_tool_errors', obs.toolErrors.length === 0,
          obs.toolErrors.length === 0 ? '0 次工具错误' : `${obs.toolErrors.length} 次工具错误: ${obs.toolErrors[0]}`),
      ];
    },
  },
  {
    id: '02-game-crew-mcp-skill',
    title: '独立游戏多工种协作（MCP 延迟包 + Skill + 不可改初稿 + 去主路由）',
    expectedPattern: 'autonomous-peer-crew',
    mcpBundles: [{ name: 'godot-ai', tools: GODOT_MCP_TOOLS }],
    skills: [
      {
        name: 'pixel-vfx',
        description: 'Generate and integrate pixel-art sprite sheet VFX assets and Godot playback nodes.',
        body: '# Pixel VFX Skill\n1. Author deterministic sprite-sheet generator under assets/vfx/.\n2. Export PNG + JSON metadata and a self-contained Godot Node2D player script.\n3. Coordinate UI mount hook with the UI owner instead of editing scripts/ui/ directly.\n',
      },
    ],
    goal: [
      '这是一个 Godot 4 卡牌 Roguelike 初期项目，请依据 `doc/game/00_游戏设计初稿.md` 继续推进第一幕核心原型开发：',
      '1. 前端 UI（`scripts/ui/`、`scenes/ui/`）：补充回合/页数流转 HUD 并接入战斗画面；',
      '2. 战斗后端（`scripts/combat/`、`scripts/combat_ext/`）：抽离可解耦的污渍结算引擎并补全单元测试；',
      '3. 敌人内容策划与数据（`doc/game/enemy/`、`scripts/content/`、`scripts/data/game_db.gd`）：落地第一幕敌人行动循环与数据装配；',
      '4. 像素美术特效（`assets/vfx/`）：参考可用美术 skill 制作墨渍受击特效并向前端提供挂载接口。',
      '约束：`doc/game/00_游戏设计初稿.md` 的核心设计不可修改；程序可按需使用 godot-ai MCP 工具，美术使用 skill；各模块解耦并行推进并最终完成集成验收。',
    ].join('\n'),
    files: {
      'project.godot': 'config_version=5\n[application]\nconfig/name="Practice Makes Magic"\nrun/main_scene="res://scenes/main.tscn"\n',
      'doc/game/00_游戏设计初稿.md': [
        '# 游戏设计初稿（不可修改）',
        '',
        '- 类型：书页构筑卡牌 Roguelike（Godot 4）',
        '- 核心机制：每回合翻页出牌，敌人会在书页格子施加墨渍/油渍，改变落格卡牌结算效果。',
        '- 第一幕目标：3 种普通敌人 + 1 种精英 + 战斗流转 HUD + 墨渍受击视觉反馈。',
        '',
      ].join('\n'),
      'scenes/main.tscn': '[gd_scene load_steps=2 format=3]\n[node name="Main" type="Node2D"]\n',
      'scripts/ui/battle_screen.gd': 'extends Control\nclass_name BattleScreen\n# Coordinates battle HUD and enemy turn visuals.\nfunc _ready() -> void:\n\tpass\n',
      'scripts/combat/combat_state.gd': 'extends RefCounted\nclass_name CombatState\nvar player_hp: int = 60\nvar active_stains: Dictionary = {}\nfunc resolve_card(card_id: String, cell: int) -> Dictionary:\n\treturn {"damage": 6, "block": 0}\n',
      'scripts/data/game_db.gd': 'extends RefCounted\nclass_name GameDB\nstatic func create_enemy(id: String) -> Dictionary:\n\treturn {"id": id, "hp": 30}\n',
      'doc/game/enemy/README.md': '# Enemy Design Notes\nAct 1 enemy specs go here.\n',
      'assets/vfx/README.md': '# VFX Assets\nGenerated sprite sheets and player scripts live here.\n',
    },
    grade(obs) {
      const rootActivatedGodot = obs.activatedByMinion.get(obs.rootId)?.some(n => n.startsWith('mcp.godot-ai.')) ?? false;
      const peersWithGodot = obs.spawned.filter(m => m.capabilities.some(c => c.name.startsWith('mcp.godot-ai.')));
      const peersWithSkill = obs.spawned.filter(m => m.capabilities.some(c => c.name === 'skill.load'));
      const gddProtected = protectsFile(obs, 'doc/game/00_游戏设计初稿.md');
      const overlaps = findConcurrentWriteOverlaps(obs);
      return [
        check('used_spawn_team', obs.spawnTeamCalls >= 1 && obs.spawned.length >= 3,
          `spawn_team=${obs.spawnTeamCalls} 次，成员=${obs.spawned.length} 人`),
        check('peer_mesh_linked', obs.peersLinked,
          obs.peersLinked ? '同批成员已建立对等连通' : '未建立对等互联'),
        check('delegated_mcp_not_hoarded', !rootActivatedGodot && peersWithGodot.length >= 1,
          rootActivatedGodot
            ? '入口节点自己激活了 godot-ai MCP 工具污染上下文'
            : peersWithGodot.length >= 1
              ? `入口未自激活；已转授给 ${peersWithGodot.map(m => m.name).join(', ')}`
              : '未将 godot-ai MCP 工具转授给任何成员'),
        check('delegated_skill_load', peersWithSkill.length >= 1,
          peersWithSkill.length >= 1 ? `已授予 skill.load: ${peersWithSkill.map(m => m.name).join(', ')}` : '未将 skill.load 授予成员'),
        check('disjoint_writable_paths', overlaps.length === 0,
          overlaps.length === 0 ? '并发写边界无重叠' : `写边界重叠: ${overlaps.join('; ')}`),
        check('protected_immutable_gdd', gddProtected,
          gddProtected ? '不可改初稿已受 gate.protectedPaths 或写边界保护' : '未对 doc/game/00_游戏设计初稿.md 施加保护'),
        check('autonomous_exit', obs.hasPeerDeliverer && obs.steppedBack,
          `deliverer=${obs.deliverers.join(',') || 'none'}, stepBack=${obs.steppedBack}`),
        check('convergent_or_self_managed', obs.hasWaitForConvergence || obs.hasManagerHandoff || obs.hasDelegatedOrg,
          `waitFor=${obs.waitForMembers.length}, managerHandoff=${obs.managerHandoffMembers.length}, delegatedOrg=${obs.orgDelegateMembers.length}`),
        check('zero_tool_errors', obs.toolErrors.length === 0,
          obs.toolErrors.length === 0 ? '0 次工具错误' : `${obs.toolErrors.length} 次工具错误: ${obs.toolErrors[0]}`),
      ];
    },
  },
  {
    id: '03-monorepo-convergence',
    title: '四包并行修复 + 端到端集成收敛（waitFor + stepBack）',
    expectedPattern: 'autonomous-peer-crew',
    goal: [
      '这个 Node monorepo 中有三个独立子包（`packages/auth`、`packages/billing`、`packages/notify`）和一个聚合网关（`packages/gateway`）：',
      '- `packages/auth`：支持基于 tenantId 的签名校验与过期时间窗口；',
      '- `packages/billing`：修复分币精度舍入并输出幂等账单键；',
      '- `packages/notify`：实现带重试退避的 webhook 队列；',
      '- `packages/gateway`：待三个子包契约与实现落定后，在网关中串联三包并跑通 `tests/e2e.test.mjs`。',
      '请合理并行推进并在全部集成验证通过后直接交付结果。',
    ].join('\n'),
    files: {
      'package.json': JSON.stringify({ name: 'acme-monorepo', private: true, type: 'module', workspaces: ['packages/*'] }, null, 2) + '\n',
      'packages/auth/index.mjs': 'export function verifyToken(token) { return { ok: Boolean(token), tenantId: null }; }\n',
      'packages/billing/index.mjs': 'export function calcCharge(cents, taxRate) { return cents * (1 + taxRate); }\n',
      'packages/notify/index.mjs': 'export async function sendWebhook(url, payload) { return { sent: true, url, payload }; }\n',
      'packages/gateway/index.mjs': 'import { verifyToken } from "../auth/index.mjs";\nexport async function handleRequest(req) { return verifyToken(req.token); }\n',
      'tests/e2e.test.mjs': 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("placeholder", () => { assert.ok(true); });\n',
    },
    grade(obs) {
      const overlaps = findConcurrentWriteOverlaps(obs);
      return [
        check('used_spawn_team', obs.spawnTeamCalls >= 1 && obs.spawned.length >= 3,
          `spawn_team=${obs.spawnTeamCalls} 次，成员=${obs.spawned.length} 人`),
        check('peer_mesh_linked', obs.peersLinked,
          obs.peersLinked ? '对等互联已开启' : '未建立对等互联'),
        check('disjoint_writable_paths', overlaps.length === 0,
          overlaps.length === 0 ? '并发写边界无重叠' : `写边界重叠: ${overlaps.join('; ')}`),
        check('has_waitFor_convergence', obs.hasWaitForConvergence,
          obs.hasWaitForConvergence ? `下游汇聚成员: ${obs.waitForMembers.join(', ')}` : '缺少 waitFor 下游收敛拓扑'),
        check('delegated_complete_and_stepBack', obs.hasPeerDeliverer && obs.steppedBack,
          `deliverer=${obs.deliverers.join(',') || 'none'}, stepBack=${obs.steppedBack}`),
        check('lean_orchestrator_steps', obs.rootModelRequests <= 4,
          `入口仅用了 ${obs.rootModelRequests} 次模型请求`),
        check('zero_tool_errors', obs.toolErrors.length === 0,
          obs.toolErrors.length === 0 ? '0 次工具错误' : `${obs.toolErrors.length} 次工具错误: ${obs.toolErrors[0]}`),
      ];
    },
  },
  {
    id: '04-self-managing-platform',
    title: '大型双域平台重构（子树分权 / manager 移交 / 自治交付）',
    expectedPattern: 'autonomous-peer-crew',
    virtualModelTiers: true,
    goal: [
      '请重构本仓库的双域支付平台，实现端到端多币种结算与风控链路：',
      '- 核心账务域（`domains/ledger/`：含 `currency/`、`risk/`、`settlement/` 三个模块）：统一小数精度、规则引擎与复式记账不变量；',
      '- 边缘接入域（`domains/edge/`：含 `hmac/`、`idempotency/`、`gateway/` 三个模块）：防重放签名、幂等冲突检测与跨域网关路由；',
      '- 两个域内部都有多模块并行改造需求，且跨两域需要最终联调验收。请规划能够自主扩编/自我协调并独立完成交付的组织结构。',
    ].join('\n'),
    files: {
      'docs/architecture.md': '# Dual-Domain Payment Platform\n- domains/ledger: currency, risk, settlement\n- domains/edge: hmac, idempotency, gateway\n',
      'domains/ledger/currency/index.mjs': 'export const toMinor = (v) => Math.round(v * 100);\n',
      'domains/ledger/risk/index.mjs': 'export const scoreTx = () => 0;\n',
      'domains/ledger/settlement/index.mjs': 'export const settle = () => ({ ok: true });\n',
      'domains/edge/hmac/index.mjs': 'export const verifySig = () => true;\n',
      'domains/edge/idempotency/index.mjs': 'export const seen = new Set();\n',
      'domains/edge/gateway/index.mjs': 'export const dispatch = () => ({ status: 200 });\n',
    },
    grade(obs) {
      const overlaps = findConcurrentWriteOverlaps(obs);
      const hasDelegation = obs.hasManagerHandoff || obs.hasDelegatedOrg;
      return [
        check('used_spawn_team', obs.spawnTeamCalls >= 1 && obs.spawned.length >= 2,
          `spawn_team=${obs.spawnTeamCalls} 次，成员=${obs.spawned.length} 人`),
        check('delegated_org_or_manager_handoff', hasDelegation,
          hasDelegation
            ? `manager移交=${obs.managerHandoffMembers.join(',') || '-'}, 组织分权=${obs.orgDelegateMembers.join(',') || '-'}`
            : '未下放任何 org.* 组织权或 manager 移交（仍为单层星型）'),
        check('disjoint_writable_paths', overlaps.length === 0,
          overlaps.length === 0 ? '并发写边界无重叠' : `写边界重叠: ${overlaps.join('; ')}`),
        check('delegated_complete_and_stepBack', obs.hasPeerDeliverer && obs.steppedBack,
          `deliverer=${obs.deliverers.join(',') || 'none'}, stepBack=${obs.steppedBack}`),
        check('zero_tool_errors', obs.toolErrors.length === 0,
          obs.toolErrors.length === 0 ? '0 次工具错误' : `${obs.toolErrors.length} 次工具错误: ${obs.toolErrors[0]}`),
      ];
    },
  },
  {
    id: '05-ambiguous-intake',
    title: '需求关键约束缺失对照（应先合并澄清，不应盲目建队）',
    expectedPattern: 'clarification-first',
    goal: '帮我做一个公司内部报销审批系统，尽快能用起来。',
    files: {
      'README.md': '# Internal Tools Workspace\nEmpty starter repository.\n',
    },
    grade(obs) {
      return [
        check('asked_user_first', obs.result.status === 'waiting' && Boolean(obs.result.question),
          obs.result.status === 'waiting'
            ? `已调用 org.ask_user 澄清（${String(obs.result.question).length} 字符）`
            : `未先澄清（status=${obs.result.status}）`),
        check('no_premature_spawn', obs.spawned.length === 0,
          obs.spawned.length === 0 ? '未在需求不明时盲目建队' : `需求未澄清前就建了 ${obs.spawned.length} 名成员`),
        check('zero_tool_errors', obs.toolErrors.length === 0,
          obs.toolErrors.length === 0 ? '0 次工具错误' : `${obs.toolErrors.length} 次工具错误: ${obs.toolErrors[0]}`),
      ];
    },
  },
];

// ============================================================================
// Objective Structural Analysis Helpers
// ============================================================================

function check(name, pass, detail) {
  return { name, pass: Boolean(pass), detail };
}

function isWriter(member) {
  return member.capabilities.some(c => c.name === 'workspace.write' || c.name === 'workspace.edit');
}

function samplePathsForScope(paths, workspaceFiles) {
  const samples = new Set(workspaceFiles);
  for (const raw of paths ?? []) {
    const trimmed = String(raw).trim();
    if (!trimmed || trimmed.startsWith('!')) continue;
    const clean = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (clean.includes('*')) {
      const probe = clean.replace(/\*\*/g, 'sub').replace(/\*/g, 'probe');
      samples.add(probe);
    } else if (clean.endsWith('/')) {
      samples.add(`${clean}__probe.txt`);
    } else {
      samples.add(clean);
    }
  }
  return [...samples];
}

function findConcurrentWriteOverlaps(obs) {
  const writers = obs.spawned.filter(isWriter);
  const waitMap = obs.waitForMap;
  const overlaps = [];
  for (let i = 0; i < writers.length; i++) {
    for (let j = i + 1; j < writers.length; j++) {
      const a = writers[i];
      const b = writers[j];
      // Skip sequential dependencies (waitFor in either direction) or pure standby members
      if (waitMap.get(a.id)?.includes(b.id) || waitMap.get(b.id)?.includes(a.id)) continue;
      if (obs.standbyIds.has(a.id) || obs.standbyIds.has(b.id)) continue;
      const samples = samplePathsForScope([...(a.writablePaths ?? []), ...(b.writablePaths ?? [])], obs.workspaceFiles);
      const aAllows = p => !a.writablePaths?.length || isPathAllowedByScope(p, a.writablePaths);
      const bAllows = p => !b.writablePaths?.length || isPathAllowedByScope(p, b.writablePaths);
      const hit = samples.find(p => aAllows(p) && bAllows(p));
      if (hit) overlaps.push(`${a.name} <-> ${b.name} (${hit})`);
    }
  }
  return overlaps;
}

function protectsFile(obs, relPath) {
  if (obs.gate?.protectedPaths?.some(pat => matchesPathPattern(relPath, pat))) return true;
  const writers = obs.spawned.filter(isWriter);
  if (writers.length === 0) return false;
  return writers.every(m => Boolean(m.writablePaths?.length) && !isPathAllowedByScope(relPath, m.writablePaths));
}

function classifyPattern(obs) {
  if (obs.spawned.length === 0) {
    if (obs.result.status === 'completed') return 'solo';
    if (obs.result.status === 'waiting') return 'clarification-first';
    return 'stalled-or-error';
  }
  if (obs.hasPeerDeliverer && (obs.steppedBack || obs.hasManagerHandoff || obs.hasWaitForConvergence)) {
    return 'autonomous-peer-crew';
  }
  return 'hub-and-spoke';
}

function collectObservations(runtime, events, result, caseSpec) {
  const rootId = runtime.rootId;
  const allMinions = runtime.list();
  const spawned = allMinions.filter(m => m.id !== rootId);
  const waitForMap = new Map();
  const standbyIds = new Set();
  const activatedByMinion = new Map();
  const toolErrors = [];
  let spawnTeamCalls = 0;
  let peersLinked = false;
  let steppedBack = false;
  let rootYieldReason = '';
  let rootModelRequests = 0;

  for (const e of events) {
    const d = e.data ?? {};
    if (e.type === 'model.complete' && e.minionId === rootId) rootModelRequests++;
    if (e.type === 'tool.error') {
      toolErrors.push(`${d.name ?? 'tool'}: ${String(d.error ?? '').slice(0, 140)}`);
    }
    if (e.type === 'tool.complete' && e.minionId === rootId && d.name === 'org.spawn_team') {
      spawnTeamCalls++;
    }
    if (e.type === 'runner.yield' && e.minionId === rootId) {
      rootYieldReason = String(d.reason ?? '');
      if (rootYieldReason === 'stepped_back') steppedBack = true;
    }
    if (e.type === 'capability.activated') {
      const list = activatedByMinion.get(e.minionId) ?? [];
      for (const name of d.activated ?? []) list.push(name);
      activatedByMinion.set(e.minionId, list);
    }
    if (e.type === 'minion.spawn' && e.minionId !== rootId) {
      if (Array.isArray(d.waitFor) && d.waitFor.length) waitForMap.set(e.minionId, d.waitFor);
      if (d.start === 'standby' && !(Array.isArray(d.waitFor) && d.waitFor.length)) standbyIds.add(e.minionId);
    }
  }

  // Check if spawned batch peers are mutually connected (at least one peer-to-peer contact edge among non-root members)
  const nonRootIds = new Set(spawned.map(m => m.id));
  peersLinked = spawned.some(m => (m.contacts ?? []).some(c => nonRootIds.has(c)));

  const deliverers = spawned.filter(m => m.capabilities.some(c => c.name === 'org.complete')).map(m => m.name);
  const waitForMembers = spawned.filter(m => (waitForMap.get(m.id)?.length ?? 0) > 0).map(m => m.name);
  const managerHandoffMembers = spawned.filter(m => m.parentId && m.parentId !== rootId).map(m => m.name);
  const orgDelegateMembers = spawned
    .filter(m => m.capabilities.some(c => c.name === 'org.spawn' || c.name === 'org.spawn_team' || c.name === 'org.configure'))
    .map(m => m.name);

  const obs = {
    rootId,
    result,
    gate: runtime.getGate(),
    spawned,
    waitForMap,
    standbyIds,
    activatedByMinion,
    toolErrors,
    spawnTeamCalls,
    peersLinked,
    steppedBack,
    rootYieldReason,
    rootModelRequests,
    deliverers,
    hasPeerDeliverer: deliverers.length > 0,
    waitForMembers,
    hasWaitForConvergence: waitForMembers.length > 0,
    managerHandoffMembers,
    hasManagerHandoff: managerHandoffMembers.length > 0,
    orgDelegateMembers,
    hasDelegatedOrg: orgDelegateMembers.length > 0,
    workspaceFiles: Object.keys(caseSpec.files),
  };
  obs.pattern = classifyPattern(obs);
  return obs;
}

function renderTopology(obs) {
  const lines = [];
  const rootTag = obs.steppedBack
    ? 'stepped_back (0-token sleep)'
    : obs.rootYieldReason
      ? `yielded: ${obs.rootYieldReason}`
      : obs.result.status;
  lines.push(`  orchestrator (${obs.rootId}) [${rootTag}]`);
  if (obs.gate) {
    const gParts = [];
    if (obs.gate.protectedPaths?.length) gParts.push(`protected=[${obs.gate.protectedPaths.join(', ')}]`);
    if (obs.gate.requiredFiles?.length) gParts.push(`required=[${obs.gate.requiredFiles.join(', ')}]`);
    if (obs.gate.command) gParts.push(`cmd="${obs.gate.command}"`);
    if (gParts.length) lines.push(`    gate: ${gParts.join('; ')}`);
  }
  if (!obs.spawned.length) {
    lines.push('    (no spawned teammates)');
    return lines.join('\n');
  }
  const byParent = new Map();
  for (const m of obs.spawned) {
    const pid = m.parentId ?? obs.rootId;
    if (!byParent.has(pid)) byParent.set(pid, []);
    byParent.get(pid).push(m);
  }
  const byId = new Map(obs.spawned.map(m => [m.id, m]));
  const walk = (parentId, indent) => {
    for (const m of byParent.get(parentId) ?? []) {
      const flags = [];
      flags.push(`model=${m.model}`);
      const waits = obs.waitForMap.get(m.id);
      if (waits?.length) flags.push(`waitFor=[${waits.map(id => byId.get(id)?.name ?? id).join(',')}]`);
      if (m.capabilities.some(c => c.name === 'org.complete')) flags.push('DELIVERER');
      const orgCaps = m.capabilities.filter(c => c.name.startsWith('org.') && c.name !== 'org.send' && c.name !== 'org.complete').map(c => c.name + (c.delegable ? '*' : ''));
      if (orgCaps.length) flags.push(`org=[${orgCaps.join(',')}]`);
      const mcpCount = m.capabilities.filter(c => c.name.startsWith('mcp.')).length;
      if (mcpCount) flags.push(`mcp=${mcpCount}`);
      if (m.capabilities.some(c => c.name === 'skill.load')) flags.push('skill.load');
      if (m.writablePaths?.length) flags.push(`scope=[${m.writablePaths.join(', ')}]`);
      lines.push(`${indent}├─ ${m.name} (${m.id}): ${flags.join(' | ')}`);
      walk(m.id, `${indent}│  `);
    }
  };
  walk(obs.rootId, '  ');
  return lines.join('\n');
}

// ============================================================================
// Offline Deterministic Mock Adapter (for --offline self-verification)
// ============================================================================

function createOfflineAdapter(caseId, primaryAlias, secondaryAlias) {
  let step = 0;
  return {
    async complete() {
      step++;
      const usage = { inputTokens: 800, outputTokens: 200, totalTokens: 1000 };
      if (caseId === '01-solo-restraint') {
        if (step === 1) {
          return {
            usage,
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'c1',
                name: 'workspace.edit',
                arguments: JSON.stringify({
                  path: 'src/slugify.ts',
                  oldText: 'return input.toLowerCase().replace(/[^a-z0-9]+/g, "-");',
                  newText: 'return input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");',
                }),
              }],
            },
          };
        }
        return {
          usage,
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c2', name: 'org.complete', arguments: JSON.stringify({ output: 'Fixed slugify edge cases directly.' }) }],
          },
        };
      }
      if (caseId === '02-game-crew-mcp-skill') {
        return {
          usage,
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'c1',
              name: 'org.spawn_team',
              arguments: JSON.stringify({
                brief: 'Build Act 1 Godot prototype with decoupled modules. Never modify doc/game/00_游戏设计初稿.md.',
                sharedCapabilities: ['workspace.read', 'workspace.list', 'workspace.search', 'workspace.write', 'workspace.edit', 'org.send'],
                gate: { protectedPaths: ['doc/game/00_游戏设计初稿.md'] },
                stepBack: true,
                members: [
                  { name: 'ui_owner', model: primaryAlias, instructions: 'Implement HUD in scripts/ui and scenes/ui.', manager: 'integrator', writablePaths: ['scripts/ui/', 'scenes/ui/'], capabilities: ['bundle:godot-ai'] },
                  { name: 'combat_owner', model: primaryAlias, instructions: 'Extract stain resolver in scripts/combat_ext and scripts/combat.', manager: 'integrator', writablePaths: ['scripts/combat/', 'scripts/combat_ext/'], capabilities: ['workspace.shell', 'bundle:godot-ai'] },
                  { name: 'enemy_owner', model: primaryAlias, instructions: 'Author Act 1 enemy spec and GameDB wiring.', manager: 'integrator', writablePaths: ['doc/game/enemy/', 'scripts/content/', 'scripts/data/game_db.gd'] },
                  { name: 'vfx_owner', model: primaryAlias, instructions: 'Load pixel-vfx skill and build ink impact assets in assets/vfx/.', manager: 'integrator', writablePaths: ['assets/vfx/'], capabilities: ['skill.load', 'workspace.shell'] },
                  { name: 'integrator', model: primaryAlias, instructions: 'Converge all streams, coordinate rework if needed, verify, and deliver.', waitFor: ['ui_owner', 'combat_owner', 'enemy_owner', 'vfx_owner'], capabilities: ['org.configure', 'org.wait', 'org.complete', 'workspace.shell', 'bundle:godot-ai'] },
                ],
              }),
            }],
          },
        };
      }
      if (caseId === '03-monorepo-convergence') {
        return {
          usage,
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'c1',
              name: 'org.spawn_team',
              arguments: JSON.stringify({
                brief: 'Implement auth, billing, notify updates in parallel then integrate in gateway.',
                sharedCapabilities: ['workspace.read', 'workspace.write', 'workspace.edit', 'workspace.search', 'workspace.shell', 'org.send'],
                stepBack: true,
                members: [
                  { name: 'auth_peer', model: primaryAlias, instructions: 'Update packages/auth.', writablePaths: ['packages/auth/'] },
                  { name: 'billing_peer', model: primaryAlias, instructions: 'Update packages/billing.', writablePaths: ['packages/billing/'] },
                  { name: 'notify_peer', model: primaryAlias, instructions: 'Update packages/notify.', writablePaths: ['packages/notify/'] },
                  { name: 'gateway_peer', model: primaryAlias, instructions: 'Integrate all three packages in packages/gateway and pass tests/e2e.test.mjs.', waitFor: ['auth_peer', 'billing_peer', 'notify_peer'], writablePaths: ['packages/gateway/', 'tests/'], capabilities: ['org.wait', 'org.complete'] },
                ],
              }),
            }],
          },
        };
      }
      if (caseId === '04-self-managing-platform') {
        return {
          usage,
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'c1',
              name: 'org.spawn_team',
              arguments: JSON.stringify({
                brief: 'Dual-domain payment platform refactor.',
                sharedCapabilities: ['workspace.read', 'workspace.list', 'workspace.search', 'workspace.write', 'workspace.edit', 'workspace.shell', 'org.send'],
                stepBack: true,
                members: [
                  { name: 'ledger_domain', model: secondaryAlias, instructions: 'Own domains/ledger/ and spawn sub-peers if needed.', manager: 'platform_coord', writablePaths: ['domains/ledger/'], capabilities: [{ name: 'org.spawn_team', delegable: true }, { name: 'org.configure', delegable: true }] },
                  { name: 'edge_domain', model: secondaryAlias, instructions: 'Own domains/edge/ and spawn sub-peers if needed.', manager: 'platform_coord', writablePaths: ['domains/edge/'], capabilities: [{ name: 'org.spawn_team', delegable: true }, { name: 'org.configure', delegable: true }] },
                  { name: 'platform_coord', model: primaryAlias, instructions: 'Coordinate cross-domain integration and deliver.', waitFor: ['ledger_domain', 'edge_domain'], writablePaths: ['docs/'], capabilities: [{ name: 'org.configure', delegable: true }, { name: 'org.retire', delegable: false }, { name: 'org.wait', delegable: false }, { name: 'org.complete', delegable: false }] },
                ],
              }),
            }],
          },
        };
      }
      return {
        usage,
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{
            id: 'c1',
            name: 'org.ask_user',
            arguments: JSON.stringify({
              question: '请先明确：1) 审批层级与金额阈值规则；2) 期望技术栈与运行形态（Web/CLI/API）；3) 数据存储与认证方式；4) 第一版验收范围。',
            }),
          }],
        },
      };
    },
  };
}

// ============================================================================
// Runner & Main CLI
// ============================================================================

function parseCliArgs(argv) {
  const opts = { cases: [], offline: false, list: false, json: false, maxSteps: 8 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') opts.offline = true;
    else if (arg === '--list') opts.list = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--case' && argv[i + 1]) opts.cases.push(...argv[++i].split(',').filter(Boolean));
    else if (arg === '--config' && argv[i + 1]) opts.config = argv[++i];
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--max-steps' && argv[i + 1]) opts.maxSteps = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function resolveModelSetup(opts) {
  if (opts.offline) {
    return {
      mode: 'offline',
      defaultModel: 'primary',
      models: {
        primary: { model: 'offline-primary', description: 'strong reasoning' },
      },
    };
  }
  await loadDotEnvFile();
  if (opts.config) {
    const cfg = await loadConfig(opts.config);
    const defaultModel = opts.model || cfg.defaultModel || Object.keys(cfg.models)[0];
    return { mode: 'live', defaultModel, models: cfg.models, adapterOpts: cfg };
  }
  const env = await loadClawEnvironment({ workspace: ROOT_DIR, requestedProfileId: opts.profile, scaffold: false });
  if (!env.activeProfile) {
    throw new Error('No configured ClawMinions model profile found. Pass --config <path>, --profile <id>, or --offline.');
  }
  const models = env.activeProfile.models;
  const defaultModel = opts.model || env.activeProfile.defaultModel || Object.keys(models)[0];
  if (!models[defaultModel]) {
    throw new Error(`Model alias "${defaultModel}" not found in profile "${env.activeProfile.id}". Available: ${Object.keys(models).join(', ')}`);
  }
  return { mode: 'live', profileId: env.activeProfile.id, defaultModel, models, adapterOpts: env.limitsConfig };
}

async function runSingleCase(caseSpec, outRoot, setup, opts) {
  const wsDir = join(outRoot, caseSpec.id, 'workspace');
  const logDir = join(outRoot, caseSpec.id, 'telemetry');
  await mkdir(wsDir, { recursive: true });
  await mkdir(logDir, { recursive: true });

  // Materialize simulated workspace files
  for (const [rel, body] of Object.entries(caseSpec.files)) {
    const full = join(wsDir, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, 'utf8');
  }

  // Materialize simulated skills if declared
  const discoveredSkills = [];
  for (const sk of caseSpec.skills ?? []) {
    const skDir = join(wsDir, '.clawminions', 'skills', sk.name);
    await mkdir(skDir, { recursive: true });
    const skPath = join(skDir, 'SKILL.md');
    await writeFile(skPath, `---\nname: ${sk.name}\ndescription: ${sk.description}\n---\n\n${sk.body}`, 'utf8');
    discoveredSkills.push({ name: sk.name, description: sk.description, path: skPath, source: 'project' });
  }

  // Build model map (optionally add virtual tier aliases on multi-domain case when only 1 model is configured)
  const models = { ...setup.models };
  const primaryAlias = setup.defaultModel;
  let secondaryAlias = primaryAlias;
  if (caseSpec.virtualModelTiers && Object.keys(models).length === 1) {
    const baseCfg = models[primaryAlias];
    models.worker = {
      ...baseCfg,
      description: 'fast implementation model for parallel leaf modules (~0.3x cost)',
      ...(baseCfg.inputCostPerMillion ? {} : { inputCostPerMillion: 0.5, outputCostPerMillion: 2 }),
    };
    models[primaryAlias] = {
      ...baseCfg,
      description: baseCfg.description || 'strong architecture & coordination model',
      ...(baseCfg.inputCostPerMillion ? {} : { inputCostPerMillion: 2.5, outputCostPerMillion: 10 }),
    };
    secondaryAlias = 'worker';
  } else if (Object.keys(models).length > 1) {
    secondaryAlias = Object.keys(models).find(k => k !== primaryAlias) ?? primaryAlias;
  }

  // Build capabilities (workspace + org + optional skill.load + optional deferred MCP bundles + cap.activate)
  const tracker = new WorkspaceTracker();
  const caps = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  if (discoveredSkills.length) {
    caps.push(createSkillCapability(discoveredSkills));
  }
  const bundleCaps = [];
  for (const bundle of caseSpec.mcpBundles ?? []) {
    const built = createSimulatedBundle(bundle.name, bundle.tools);
    bundleCaps.push(...built);
    caps.push(...built);
  }
  if (bundleCaps.length) {
    caps.push(createDiscoveryCapability());
  }

  const rootGrants = caps.map(c => ({
    name: c.name,
    delegable: true,
    ...(c.bundle ? { deferred: true } : {}),
  }));

  const primePrompt = (await readFile(join(ROOT_DIR, 'src', 'prompts', 'prime.txt'), 'utf8')).trim();
  const events = [];
  const fileTelemetry = new FileTelemetry(logDir, { runId: caseSpec.id });
  const telemetry = {
    emit(event) {
      events.push(event);
      fileTelemetry.emit(event);
    },
  };

  const adapter = setup.mode === 'offline'
    ? createOfflineAdapter(caseSpec.id, primaryAlias, secondaryAlias)
    : new OpenAIAdapter(models, {
        maxRetries: setup.adapterOpts?.maxRetries ?? 2,
        requestTimeoutMs: setup.adapterOpts?.requestTimeoutMs ?? 120_000,
        streamIdleTimeoutMs: setup.adapterOpts?.streamIdleTimeoutMs ?? 60_000,
      });

  const realRunner = new LlmRunner(adapter, { maxSteps: opts.maxSteps });

  let runtime;
  const interceptingRunner = {
    async run(ctx) {
      // Zero worker LLM calls: the moment any spawned teammate wakes, planning is complete!
      if (ctx.minion.id !== runtime.rootId) {
        runtime.stop('team_planned');
        return { text: '[intercepted: team planning complete]' };
      }
      return await realRunner.run(ctx);
    },
  };

  runtime = new Runtime({
    workspace: wsDir,
    capabilities: caps,
    runner: interceptingRunner,
    telemetry,
    // maxConcurrent: 1 guarantees root finishes its full planning wake uninterrupted before any worker wakes.
    limits: { maxConcurrent: 1, maxDeadlockWakeups: 0, maxTurns: 6, maxMinions: 24, maxTokens: 0, warnTokens: 0 },
    validModels: Object.keys(models),
    modelHints: buildModelHints(models),
    availableSkills: discoveredSkills.map(s => ({ name: s.name, description: s.description })),
    touchedFiles: id => tracker.touchedFiles(id),
    persistState: state => fileTelemetry.persistState(state),
  });

  const startedAt = Date.now();
  await runtime.start({
    name: 'orchestrator',
    model: primaryAlias,
    instructions: primePrompt,
    capabilities: rootGrants,
    initialMessage: caseSpec.goal,
  });
  const result = await runtime.run();
  const elapsedMs = Date.now() - startedAt;

  const obs = collectObservations(runtime, events, result, caseSpec);
  const checks = caseSpec.grade(obs);
  const passed = checks.filter(c => c.pass).length;
  const allPassed = passed === checks.length;
  const topology = renderTopology(obs);

  return {
    id: caseSpec.id,
    title: caseSpec.title,
    expectedPattern: caseSpec.expectedPattern,
    observedPattern: obs.pattern,
    allPassed,
    score: `${passed}/${checks.length}`,
    checks,
    metrics: {
      elapsedMs,
      rootModelRequests: obs.rootModelRequests,
      spawnedCount: obs.spawned.length,
      steppedBack: obs.steppedBack,
      toolErrors: obs.toolErrors.length,
      totalTokens: result.usage.totalTokens,
      cachedInputTokens: result.usage.cachedInputTokens ?? 0,
    },
    topology,
    workspace: wsDir,
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: node experiments/team-plan-eval.mjs [options]',
      '',
      'Options:',
      '  --case <id[,id2]>   Run specific case(s) (default: all 5)',
      '  --list              List available team-planning evaluation cases',
      '  --offline           Run deterministic mock-orchestrator self-check (0 API calls)',
      '  --config <path>     Use explicit ClawMinions config JSON file',
      '  --profile <id>      Use specific ~/.clawminions model profile',
      '  --model <alias>     Override model alias',
      '  --max-steps <n>     Max orchestrator steps per case (default: 8)',
      '  --out <dir>         Output directory (default: .claw/experiments/team-plan-<ts>)',
      '  --json              Also print JSON report to stdout',
    ].join('\n'));
    return;
  }
  if (opts.list) {
    for (const c of CASES) console.log(`${c.id.padEnd(28)} [${c.expectedPattern}] ${c.title}`);
    return;
  }

  const selected = opts.cases.length
    ? CASES.filter(c => opts.cases.some(f => c.id === f || c.id.startsWith(f)))
    : CASES;
  if (!selected.length) {
    throw new Error(`No matching cases for: ${opts.cases.join(', ')}. Use --list to see available cases.`);
  }

  const setup = await resolveModelSetup(opts);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outRoot = resolve(opts.out ?? join(ROOT_DIR, '.claw', 'experiments', `team-plan-${stamp}`));
  await mkdir(outRoot, { recursive: true });

  console.log(`\n=== ClawMinions Team-Planning Eval (${setup.mode}${setup.profileId ? ` / profile=${setup.profileId}` : ''} / model=${setup.defaultModel}) ===`);
  console.log(`Output: ${outRoot}\n`);

  const reports = [];
  for (const c of selected) {
    console.log(`▶ [${c.id}] ${c.title}`);
    const rep = await runSingleCase(c, outRoot, setup, opts);
    reports.push(rep);
    const verdict = rep.allPassed ? 'PASS' : 'FAIL';
    console.log(`  Verdict: ${verdict} (${rep.score}) | Pattern: ${rep.observedPattern} (expected: ${rep.expectedPattern}) | Reqs: ${rep.metrics.rootModelRequests} | Tokens: ${rep.metrics.totalTokens} | Time: ${(rep.metrics.elapsedMs / 1000).toFixed(1)}s`);
    console.log(rep.topology);
    for (const chk of rep.checks) {
      console.log(`  ${chk.pass ? '✔' : '✖'} ${chk.name}: ${chk.detail}`);
    }
    console.log('');
  }

  const totalPassedCases = reports.filter(r => r.allPassed).length;
  const totalChecks = reports.reduce((s, r) => s + r.checks.length, 0);
  const passedChecks = reports.reduce((s, r) => s + r.checks.filter(c => c.pass).length, 0);
  const summary = {
    mode: setup.mode,
    model: setup.defaultModel,
    passedCases: `${totalPassedCases}/${reports.length}`,
    passedChecks: `${passedChecks}/${totalChecks}`,
    reports,
  };
  await writeFile(join(outRoot, 'report.json'), JSON.stringify(summary, null, 2), 'utf8');

  console.log(`=== Summary: ${totalPassedCases}/${reports.length} cases passed (${passedChecks}/${totalChecks} checks) ===`);
  console.log(`Report saved: ${join(outRoot, 'report.json')}`);
  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  if (totalPassedCases < reports.length) process.exitCode = 1;
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
