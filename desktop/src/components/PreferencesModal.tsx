import { useEffect, useRef, useState, type ReactNode } from 'react';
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
  { id: 'ship', label: '航海皮肤', hint: '船长 / 大副 / 虾兵蟹将' },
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

function Choices<T extends string>({ label, options, value, onChange, variant = 'settings-choices', render }: {
  label: string;
  options: ReadonlyArray<{ id: T; label: string; hint?: string; sample?: string; swatch?: string }>;
  value: T;
  onChange: (id: T) => void;
  variant?: string;
  render?: (option: typeof options[number], selected: boolean) => ReactNode;
}) {
  return <div className={variant} role="radiogroup" aria-label={label}>
    {options.map((item, index) => {
      const selected = item.id === value;
      return <button type="button" key={item.id} role="radio" aria-label={item.label} aria-checked={selected}
        tabIndex={selected ? 0 : -1} title={item.hint ?? item.label} onClick={() => onChange(item.id)}
        onKeyDown={event => {
          const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
          if (!step) return;
          event.preventDefault();
          const next = (index + step + options.length) % options.length;
          event.currentTarget.parentElement!.querySelectorAll('button')[next]!.focus();
          onChange(options[next]!.id);
        }}>
        {render ? render(item, selected) : <>{item.sample && <code>{item.sample}</code>}{item.label}</>}
      </button>;
    })}
  </div>;
}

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
  const [chat, setChat] = useState(false);
  const source = (key: keyof UserPreferences) => workspace && key in projectPreferences && (
    <small>{scope === 'project' ? '项目覆盖' : '项目另有设置'}</small>
  );
  const toggle = (key: 'dmSoundEnabled' | 'autoFollowDmTarget' | 'resetDirectedTargetAfterSend', label: string, hint: string) => (
    <label className="modal-row">
      <div className="grow">{label}{source(key)}<div className="sub">{hint}</div></div>
      <input type="checkbox" role="switch" aria-label={label} checked={preferences[key]} onChange={e => {
        onUpdate({ [key]: e.target.checked });
        if (key === 'dmSoundEnabled' && e.target.checked) playDmChime(true);
      }} />
    </label>
  );
  return (
    <><Dialog title="偏好设置" className="compact-settings preferences-modal" onClose={onClose}>
      <div className="modal-head">
        <strong>偏好设置</strong>
        <div className="pref-pages" role="group" aria-label="偏好分类">
          <button type="button" aria-pressed={!chat} onClick={() => setChat(false)}>外观与排版</button>
          <button type="button" aria-pressed={chat} onClick={() => setChat(true)}>对话与通知</button>
        </div>
        <button className="icon-btn" aria-label="关闭" onClick={onClose}><Icon name="x" /></button>
      </div>
      <div className="modal-body" key={chat ? 'chat' : 'display'}>
        <SettingsScope scope={scope} onChange={changeScope} globalFile="本机偏好 · 所有项目"
          projectFile={workspace ? `本机偏好 · ${workspace}` : undefined} overridden={Object.keys(projectPreferences).length > 0}>
          <span>修改即保存</span>
        </SettingsScope>
        {chat ? <>
          <div className="modal-row">
            <div className="grow">界面语言{source('language')}<div className="sub">影响角色、状态和系统消息</div></div>
            <Choices label="界面语言" options={UI_LANGUAGES} value={preferences.language} onChange={language => onUpdate({ language })} />
          </div>
          <div className="modal-row">
            <div className="grow">界面风格{source('wordStyle')}<div className="sub">{WORD_STYLES.find(w => w.id === preferences.wordStyle)?.hint}</div></div>
            <Choices label="界面风格" options={WORD_STYLES} value={preferences.wordStyle} onChange={wordStyle => onUpdate({ wordStyle })} />
          </div>
          <div className="modal-row">
            <div className="grow">头像风格{source('avatarPreset')}</div>
            <Choices label="头像风格" options={AVATAR_PRESETS} value={preferences.avatarPreset} onChange={avatarPreset => onUpdate({ avatarPreset })} />
          </div>
          <div className="modal-row">
            <div className="grow">成员栏样式{source('crewStyle')}</div>
            <Choices label="成员栏样式" options={[
              { id: 'stack', label: '图文', hint: '名字在头像下方' },
              { id: 'inline', label: '并排', hint: '名字在头像右侧' },
              { id: 'compact', label: '精简', hint: '仅显示当前名字' },
            ] as const} value={preferences.crewStyle} onChange={crewStyle => onUpdate({ crewStyle })} />
          </div>
          {toggle('autoFollowDmTarget', '默认回复最近发信的成员', '在「我的消息」中生效。没有合适的成员时发给领队。')}
          {toggle('resetDirectedTargetAfterSend', '发送后恢复默认收件人', '关闭后，继续发给上次手选的成员。')}
          {toggle('dmSoundEnabled', '消息提示音', '收到成员私信或提问时播放。')}
        </> : <>
          <div className="pref-appearance">
            {source('appearance')}
            <Choices label="深浅色外观" variant="pref-schemes" options={APPEARANCES} value={preferences.appearance}
              onChange={appearance => onUpdate({ appearance })} render={item => <>
                <span className={`pref-window is-${item.id}`} aria-hidden="true"><i /><i /><i /></span>
                {item.label}
              </>} />
          </div>
          <div className="modal-row">
            <div className="grow">强调色{source('theme')}</div>
            <span className="pref-color-name">{THEMES.find(item => item.id === preferences.theme)?.label}</span>
            <Choices label="强调色主题" variant="pref-colors" options={THEMES} value={preferences.theme} onChange={theme => onUpdate({ theme })}
              render={(item, selected) => <span style={{ background: item.swatch }}>{selected && <Icon name="check" />}</span>} />
          </div>
          <div className="modal-row">
            <div className="grow">界面字号{source('uiFontScale')}</div>
            <Choices label="界面字号" options={UI_FONT_SCALES} value={preferences.uiFontScale} onChange={uiFontScale => onUpdate({ uiFontScale })} />
          </div>
          <div className="modal-row">
            <div className="grow">代码字号{source('codeFontScale')}</div>
            <Choices label="代码字号" options={CODE_FONT_SCALES} value={preferences.codeFontScale} onChange={codeFontScale => onUpdate({ codeFontScale })} />
          </div>
        </>}
      </div>
      <div className="compact-actions settings-footer">
        <button type="button" className="play-btn" disabled={scope === 'project' && !Object.keys(projectPreferences).length} onClick={() => setConfirm(true)}>{action}</button>
        <span style={{ flex: 1 }} />
        <button type="button" className="send-pill" onClick={onClose}>完成</button>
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
