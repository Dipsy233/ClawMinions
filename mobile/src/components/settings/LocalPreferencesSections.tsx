import type { ReactNode } from 'react';
import {
  ACCENT_THEMES,
  APPEARANCE_MODES,
  AVATAR_PRESET_OPTIONS,
  LANGUAGE_OPTIONS,
  triggerHaptic,
  WORD_STYLE_OPTIONS,
  type FontScale,
  type MobileSettings,
} from '../../lib/settings';

const FONT_OPTIONS: ReadonlyArray<{ value: FontScale; label: string; sample: string }> = [
  { value: 'compact', label: '紧凑', sample: '13px' },
  { value: 'standard', label: '标准', sample: '14px' },
  { value: 'comfortable', label: '舒适', sample: '15.5px' },
];

function SettingSwitch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`settings-switch ${checked ? 'is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span className="settings-switch-thumb" aria-hidden="true" />
    </button>
  );
}

function SwitchRow({
  title,
  description,
  checked,
  onChange,
  divider = true,
}: {
  title: string;
  description: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  divider?: boolean;
}) {
  return (
    <>
      {divider && <div className="settings-divider" />}
      <div className="settings-row">
        <div className="settings-copy">
          <strong>{title}</strong>
          <small>{description}</small>
        </div>
        <SettingSwitch checked={checked} label={title} onChange={onChange} />
      </div>
    </>
  );
}

export interface LocalPreferencesSectionsProps {
  settings: MobileSettings;
  onUpdate: (patch: Partial<MobileSettings>) => void;
}

export function LocalPreferencesSections({ settings, onUpdate }: LocalPreferencesSectionsProps) {
  return (
    <>
      <section className="settings-section">
        <div className="section-label">
          <span>外观主题</span>
        </div>
        <div className="settings-card">
          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>深浅色外观</strong>
              <small>与桌面工作台视觉配色保持 1:1 一致</small>
            </div>
            <div className="settings-seg" role="radiogroup" aria-label="深浅色外观">
              {APPEARANCE_MODES.map(mode => (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.appearance === mode.id}
                  className={`settings-seg-btn ${settings.appearance === mode.id ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ appearance: mode.id })}
                >
                  <span>{mode.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-divider" />

          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>强调色主题</strong>
              <small>琥珀黄 / 珊瑚橙 / 霓虹粉 / 翡翠绿</small>
            </div>
            <div className="theme-swatch-grid" role="radiogroup" aria-label="强调色主题">
              {ACCENT_THEMES.map(item => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.theme === item.id}
                  className={`theme-swatch-btn ${settings.theme === item.id ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ theme: item.id })}
                >
                  <span className="theme-swatch-dot" style={{ background: item.swatch }} aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-divider" />

          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>代码字号</strong>
              <small>独立调整代码与 Diff，不放大界面布局</small>
            </div>
            <div className="settings-seg" role="radiogroup" aria-label="代码字号">
              {FONT_OPTIONS.map(opt => <button key={opt.value} type="button" role="radio"
                aria-checked={settings.codeFontScale === opt.value}
                className={`settings-seg-btn ${settings.codeFontScale === opt.value ? 'is-on' : ''}`}
                onClick={() => onUpdate({ codeFontScale: opt.value })}>{opt.label}</button>)}
            </div>
          </div>
          <div className="settings-divider" />
          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>字体大小</strong>
              <small>实时调整消息正文与界面阅读密度</small>
            </div>
            <div className="settings-seg" role="radiogroup" aria-label="字体大小">
              {FONT_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={settings.fontScale === opt.value}
                  className={`settings-seg-btn ${settings.fontScale === opt.value ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ fontScale: opt.value })}
                >
                  <span>{opt.label}</span>
                  <em>{opt.sample}</em>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-divider" />

          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>角色称谓皮肤</strong>
              <small>仅作用于界面展示，绝不写入模型提示词或运行账本</small>
            </div>
            <div className="settings-seg is-two" role="radiogroup" aria-label="角色称谓皮肤">
              {WORD_STYLE_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.wordStyle === opt.id}
                  className={`settings-seg-btn ${settings.wordStyle === opt.id ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ wordStyle: opt.id })}
                >
                  <span>{opt.label}</span>
                  <em>{opt.hint}</em>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-divider" />

          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>术语语言</strong>
              <small>切换团队角色称谓与系统事件播报语言</small>
            </div>
            <div className="settings-seg is-two" role="radiogroup" aria-label="术语语言">
              {LANGUAGE_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.language === opt.id}
                  className={`settings-seg-btn ${settings.language === opt.id ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ language: opt.id })}
                >
                  <span>{opt.label}</span>
                  <em>{opt.hint}</em>
                </button>
              ))}
            </div>
          </div>

          <div className="settings-divider" />

          <div className="settings-row is-column">
            <div className="settings-copy">
              <strong>成员头像风格</strong>
              <small>实时切换颜文字、钳爪风与极简几何符号</small>
            </div>
            <div className="settings-seg" role="radiogroup" aria-label="成员头像风格">
              {AVATAR_PRESET_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={settings.avatarPreset === opt.id}
                  className={`settings-seg-btn ${settings.avatarPreset === opt.id ? 'is-on' : ''}`}
                  onClick={() => onUpdate({ avatarPreset: opt.id })}
                >
                  <span>{opt.label}</span>
                  <em>{opt.sample}</em>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-section">
        <div className="section-label">
          <span>移动交互与手感</span>
        </div>
        <div className="settings-card">
          <SwitchRow
            divider={false}
            title="默认展开执行过程"
            description={
              settings.defaultShowTraces
                ? '进入聊天室时直接展示思考与工具调用步骤'
                : '推荐关闭 · 仅显示简洁脉搏条，随时可一键展开'
            }
            checked={settings.defaultShowTraces}
            onChange={next => onUpdate({ defaultShowTraces: next })}
          />
          <SwitchRow
            title="流畅转场与微动效"
            description={
              settings.reducedMotion
                ? '已减弱动态效果，切页与列表即时响应'
                : '开启原生级推拉转场、气泡弹出与状态呼吸脉冲'
            }
            checked={!settings.reducedMotion}
            onChange={next => onUpdate({ reducedMotion: !next })}
          />
          <SwitchRow
            title="消息提示与震动反馈"
            description="团队等待你回复或交付完成时轻震提醒"
            checked={settings.hapticAlerts}
            onChange={next => {
              onUpdate({ hapticAlerts: next });
              if (next) triggerHaptic(18, true);
            }}
          />
          <SwitchRow
            title="「我的消息」默认 @ 跟随最近发言成员"
            description={
              settings.autoFollowDmTarget
                ? '默认回复最近向你发消息的存活成员，否则回退领队'
                : '始终默认回复领队，需手动点选其他成员'
            }
            checked={settings.autoFollowDmTarget}
            onChange={next => onUpdate({ autoFollowDmTarget: next })}
          />
          <SwitchRow
            title="手动定向 @ 发送后自动归位"
            description={
              settings.resetDirectedTargetAfterSend
                ? '单次定向发给指定成员后自动回到默认对象'
                : '发送后持续保持上次手动选中的发送对象'
            }
            checked={settings.resetDirectedTargetAfterSend}
            onChange={next => onUpdate({ resetDirectedTargetAfterSend: next })}
          />
          <SwitchRow
            title="Enter 键直接发送"
            description={
              settings.enterToSend
                ? '按 Enter 发送，Shift+Enter 换行（适合外接键盘 / 模拟器）'
                : '按 Enter 换行，Ctrl/Cmd+Enter 或点按钮发送'
            }
            checked={settings.enterToSend}
            onChange={next => onUpdate({ enterToSend: next })}
          />
        </div>
      </section>
    </>
  );
}
