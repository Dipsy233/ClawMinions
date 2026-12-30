import type { ModelProfileInfo } from '../../types/lan';
import { Icon } from '@claw-web/components/Icons';
import { sourceLabel } from '@claw-web/lib/mobileModelDraft';

export interface ModelsProfileListProps {
  connected: boolean;
  loading: boolean;
  profiles: ModelProfileInfo[];
  busyId: string | null;
  confirmDeleteId: string | null;
  onCreate: () => void;
  onSwitch: (id: string) => void;
  onEdit: (profile: ModelProfileInfo) => void;
  onConfirmDelete: (id: string | null) => void;
  onDelete: (id: string) => void;
}

export function ModelsProfileList({
  connected,
  loading,
  profiles,
  busyId,
  confirmDeleteId,
  onCreate,
  onSwitch,
  onEdit,
  onConfirmDelete,
  onDelete,
}: ModelsProfileListProps) {
  return (
    <>
      <button
        type="button"
        className="btn-primary new-session-btn"
        disabled={!connected}
        onClick={onCreate}
      >
        <Icon name="plus" className="ico" />
        <span>新建模型配置</span>
      </button>

      {loading && profiles.length === 0 ? (
        <div className="empty-card"><p>正在读取电脑端模型配置…</p></div>
      ) : profiles.length === 0 ? (
        <div className="empty-card">
          <Icon name="cpu" className="empty-ico" />
          <strong>尚无可用模型配置</strong>
          <p>点击上方按钮添加一个 API 配置，立即同步到电脑端。</p>
        </div>
      ) : (
        <div className="list-group">
          {profiles.map(profile => {
            const missingEnv = Array.isArray(profile.missingEnv) ? profile.missingEnv : [];
            const isBusy = busyId === profile.id;
            const isConfirmDel = confirmDeleteId === profile.id;
            return (
              <div key={profile.id} className={`remote-card ${profile.active ? 'is-active' : ''}`}>
                <div className="remote-card-head">
                  <div className="remote-card-copy">
                    <div className="remote-card-title-row">
                      <strong>{profile.name || profile.id}</strong>
                      {profile.active && <span className="pill-tag is-accent">当前生效</span>}
                      <span className="pill-tag">{sourceLabel(profile.source)}</span>
                    </div>
                    <small className="mono">
                      默认模型：{profile.defaultModel} · {profile.aliases.length} 个别名
                    </small>
                    <small className={profile.ready ? 'text-ok' : 'text-warn'}>
                      {profile.ready
                        ? '状态：已就绪'
                        : `缺少密钥环境变量：${missingEnv.join(', ') || '未配置 API Key'}`}
                    </small>
                  </div>
                </div>
                <div className="remote-card-actions">
                  {!profile.active && (
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      disabled={!connected || isBusy}
                      onClick={() => onSwitch(profile.id)}
                    >
                      {isBusy ? '切换中…' : '设为当前'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    disabled={!connected || isBusy}
                    onClick={() => onEdit(profile)}
                  >
                    <Icon name="edit" className="ico-xs" />
                    <span>编辑</span>
                  </button>
                  {profile.source !== 'config' && (
                    isConfirmDel ? (
                      <>
                        <button
                          type="button"
                          className="btn-danger-sm"
                          disabled={!connected || isBusy}
                          onClick={() => onDelete(profile.id)}
                        >
                          {isBusy ? '删除中…' : '确认删除'}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost-sm"
                          onClick={() => onConfirmDelete(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost-sm"
                        disabled={!connected || isBusy}
                        onClick={() => onConfirmDelete(profile.id)}
                        aria-label={`删除 ${profile.name}`}
                      >
                        <Icon name="trash" className="ico-xs" />
                      </button>
                    )
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
