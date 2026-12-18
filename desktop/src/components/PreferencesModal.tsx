import type { CSSProperties } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import { playDmChime } from '../lib/sound';
import { APPEARANCES, THEMES } from '../lib/theme';
import type { UserPreferences } from '../lib/preferences';

export interface PreferencesModalProps {
  preferences: UserPreferences;
  onUpdate: (patch: Partial<UserPreferences>) => void;
  onReset: () => void;
  onClose: () => void;
}

export function PreferencesModal({
  preferences,
  onUpdate,
  onReset,
  onClose,
}: PreferencesModalProps) {
  return (
    <Dialog title="偏好设置" className="compact-settings preferences-modal" onClose={onClose}>
      <div className="modal-head">
        <strong>偏好设置</strong>
        <code className="d">/prefs</code>
        <span style={{ flex: 1 }} />
        <button className="icon-btn" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="modal-body">
        <div className="pref-section-label">交互与对话偏好</div>

        <label className="modal-row">
          <div className="grow">
            「我的消息」默认 @ 跟随最近发言成员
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
            手动定向 @ 发送后自动归位默认对象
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
            私聊与请示提示音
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

        <div className="pref-section-label">外观与主题</div>

        <div className="modal-row pref-stack-row">
          <div className="grow">
            深浅色外观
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
            强调色主题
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

        <div className="compact-actions" style={{ marginTop: 4 }}>
          <button type="button" className="play-btn" onClick={onReset}>
            恢复默认偏好
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="send-pill" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </Dialog>
  );
}
