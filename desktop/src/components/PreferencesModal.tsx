import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { DEFAULT_SETTINGS_SCOPE, SettingsScope } from './SettingsScope';
import type { SettingsScopeId } from '../types/bridge';
import { useUserPreferences } from '../lib/preferences';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import { playDmChime } from '../lib/sound';
import { APPEARANCES, THEMES } from '../lib/theme';
import type {
  AvatarPreset,
  CodeFontScale,
  UiFontScale,
  UiLanguage,
  UserPreferences,
  WordStyle,
} from '../lib/preferences';

export interface PreferencesModalProps {
  workspace: string;
  onClose: () => void;
}

const WORD_STYLES: ReadonlyArray<{ id: WordStyle; label: string; hint: string }> = [
  { id: 'plain', label: '简洁工作台', hint: '领队 / 成员' },
  { id: 'ship', label: '⚓ 航海皮肤', hint: '船长 / 大副 / 虾兵蟹将' },
];

const UI_LANGUAGES: ReadonlyArray<{ id: UiLanguage; label: string }> = [
  { id: 'zh', label: '中文' },
  { id: 'en', label: 'English' },
];

const AVATAR_PRESETS: ReadonlyArray<{ id: AvatarPreset; label: string; sample: string }> = [
  { id: 'kaomoji', label: '颜文字', sample: '•ᴗ•' },
  { id: 'claw', label: '虾钳', sample: '(\\/)' },
  { id: 'minimal', label: '极简几何', sample: '◆ ●' },
];

const UI_FONT_SCALES: ReadonlyArray<{ id: UiFontScale; label: string }> = [
  { id: 'compact', label: '紧凑 13px' },
  { id: 'standard', label: '标准 14px' },
  { id: 'comfortable', label: '舒适 15px' },
];

const CODE_FONT_SCALES: ReadonlyArray<{ id: CodeFontScale; label: string }> = [
  { id: 'compact', label: '紧凑 12px' },
  { id: 'standard', label: '标准 13px' },
  { id: 'comfortable', label: '舒适 14px' },
];

export function PreferencesModal({
  workspace, onClose,
}: PreferencesModalProps) {
  const { preferences: effective, globalPreferences, projectPreferences, updatePreferences, resetPreferences } = useUserPreferences();
  const [scope, setScope] = useState<SettingsScopeId>(DEFAULT_SETTINGS_SCOPE);
  const initializedWorkspace = useRef<string | null>(null);
  const scopeTouched = useRef(false);
  useEffect(() => {
    if (initializedWorkspace.current !== workspace) {
      initializedWorkspace.current = workspace;
      scopeTouched.current = false;
      setScope(Object.keys(projectPreferences).length ? 'project' : DEFAULT_SETTINGS_SCOPE);
    } else if (!scopeTouched.current && Object.keys(projectPreferences).length > 0) {
      setScope('project');
    }
  }, [workspace, projectPreferences]);
  const changeScope = (next: SettingsScopeId) => { scopeTouched.current = true; setScope(next); };
  const [confirm, setConfirm] = useState(false);
  const preferences = scope === 'project' ? effective : globalPreferences;
  const onUpdate = (patch: Partial<UserPreferences>) => updatePreferences(patch, scope);
  const action = scope === 'project' ? '全部继承全局' : '恢复默认偏好';
  const source = (key: keyof UserPreferences) => workspace && (
    <small className="scope-field">{key in projectPreferences ? '项目覆盖' : '继承全局'}</small>
  );
  return (
    <><Dialog title="偏好设置" className="compact-settings preferences-modal" onClose={onClose}>
      <div className="modal-head">
        <strong>偏好设置</strong>
        <code className="d">/prefs</code>
        <span style={{ flex: 1 }} />
        <button className="icon-btn" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="modal-body">
        <SettingsScope scope={scope} onChange={changeScope} globalFile="本机偏好 · 所有项目"
          projectFile={workspace ? `本机偏好 · ${workspace}` : undefined} overridden={Object.keys(projectPreferences).length > 0}>
          <span>修改即保存</span>
        </SettingsScope>
        <div className="pref-section-label">界面语言与航海皮肤</div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            界面风格{source('wordStyle')}
            <div className="sub">
              切换简洁术语或航海称谓（船长 / 大副 / 虾兵蟹将）；仅改变前端界面展示，绝不影响模型提示词或运行账本。
            </div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="界面风格">
            {WORD_STYLES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.wordStyle === item.id}
                className={`play-btn ${preferences.wordStyle === item.id ? 'active' : ''}`}
                title={item.hint}
                onClick={() => onUpdate({ wordStyle: item.id })}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            界面语言{source('language')}
            <div className="sub">切换成员角色、系统里程碑与状态短语的展示语言。</div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="界面语言">
            {UI_LANGUAGES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.language === item.id}
                className={`play-btn ${preferences.language === item.id ? 'active' : ''}`}
                onClick={() => onUpdate({ language: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            头像风格{source('avatarPreset')}
            <div className="sub">自定义成员徽章图形，支持生动颜文字、虾钳符号或极简几何。</div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="头像风格">
            {AVATAR_PRESETS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.avatarPreset === item.id}
                className={`play-btn ${preferences.avatarPreset === item.id ? 'active' : ''}`}
                onClick={() => onUpdate({ avatarPreset: item.id })}
              >
                <span>{item.label}</span>
                <code className="pref-sample">{item.sample}</code>
              </button>
            ))}
          </div>
        </div>

        <div className="pref-section-label">字号与排版</div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            界面字号{source('uiFontScale')}
            <div className="sub">独立调节对话气泡、列表与工作台界面字号，保持布局比例稳定。</div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="界面字号">
            {UI_FONT_SCALES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.uiFontScale === item.id}
                className={`play-btn ${preferences.uiFontScale === item.id ? 'active' : ''}`}
                onClick={() => onUpdate({ uiFontScale: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            代码字号{source('codeFontScale')}
            <div className="sub">独立调节代码块、Diff 变更对比、终端命令与等宽指标字号。</div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="代码字号">
            {CODE_FONT_SCALES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.codeFontScale === item.id}
                className={`play-btn ${preferences.codeFontScale === item.id ? 'active' : ''}`}
                onClick={() => onUpdate({ codeFontScale: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="pref-section-label">外观与主题</div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            深浅色外观{source('appearance')}
            <div className="sub">控制工作台亮暗配色，可选择跟随操作系统自动切换。</div>
          </div>
          <div className="pref-seg" role="radiogroup" aria-label="深浅色外观">
            {APPEARANCES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.appearance === item.id}
                className={`play-btn ${preferences.appearance === item.id ? 'active' : ''}`}
                onClick={() => onUpdate({ appearance: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            强调色主题{source('theme')}
            <div className="sub">切换高亮强调色，与终端及移动端保持统一视觉词汇。</div>
          </div>
          <div className="pref-swatches" role="radiogroup" aria-label="强调色主题">
            {THEMES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={preferences.theme === item.id}
                className={`play-btn pref-swatch-btn ${preferences.theme === item.id ? 'active' : ''}`}
                style={{ '--swatch': item.swatch } as CSSProperties}
                onClick={() => onUpdate({ theme: item.id })}
              >
                <i className="theme-swatch" />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="pref-section-label">交互与对话偏好</div>

        <label className="modal-row">
          <div className="grow">
            「我的消息」默认 @ 跟随最近发言成员{source('autoFollowDmTarget')}
            <div className="sub">
              开启后，在「我的消息」输入框回复时默认 @ 最近一位向你发消息的存活成员；若无或已离开则回退到领队。
            </div>
          </div>
          <input
            type="checkbox"
            role="switch"
            aria-label="「我的消息」默认 @ 跟随最近发言成员"
            checked={preferences.autoFollowDmTarget}
            onChange={(e) => onUpdate({ autoFollowDmTarget: e.target.checked })}
          />
        </label>

        <label className="modal-row">
          <div className="grow">
            手动定向 @ 发送后自动归位默认对象{source('resetDirectedTargetAfterSend')}
            <div className="sub">
              开启后，手动选择其他成员发送单条消息后自动恢复默认对象，防止后续追问误唤醒其他成员；关闭则持续保持上次手动选择。
            </div>
          </div>
          <input
            type="checkbox"
            role="switch"
            aria-label="手动定向 @ 发送后自动归位默认对象"
            checked={preferences.resetDirectedTargetAfterSend}
            onChange={(e) => onUpdate({ resetDirectedTargetAfterSend: e.target.checked })}
          />
        </label>

        <div className="pref-section-label">通知与提示</div>

        <label className="modal-row">
          <div className="grow">
            私聊与请示提示音{source('dmSoundEnabled')}
            <div className="sub">收到成员发给你的私聊、请示或交付消息时播放轻柔双音提示。</div>
          </div>
          <input
            type="checkbox"
            role="switch"
            aria-label="私聊与请示提示音"
            checked={preferences.dmSoundEnabled}
            onChange={(e) => {
              const next = e.target.checked;
              onUpdate({ dmSoundEnabled: next });
              if (next) playDmChime(true);
            }}
          />
        </label>

        <div className="compact-actions" style={{ marginTop: 4 }}>
          <button type="button" className="play-btn" disabled={scope === 'project' && !Object.keys(projectPreferences).length} onClick={() => setConfirm(true)}>
            {action}
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="send-pill" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </Dialog>
    {confirm && <Dialog nested title={action} onClose={() => setConfirm(false)}>
      <div className="modal-head"><strong>{action}？</strong></div>
      <div className="modal-body">
        <p>{scope === 'project' ? '仅移除本项目的偏好覆盖，之后将跟随全局修改。' : '将恢复本机全局默认值，不影响项目单独设置的选项。'}</p>
        <div className="discard-actions">
          <button className="play-btn" data-initial-focus onClick={() => setConfirm(false)}>取消</button>
          <button className="send-pill" onClick={() => { resetPreferences(scope); setConfirm(false); }}>确认{action}</button>
        </div>
      </div>
    </Dialog>}</>
  );
}
