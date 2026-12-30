import { useEffect, useState } from 'react';
import type {
  FetchedRemoteModel,
  FetchRemoteModelsResult,
  ModelProfileInfo,
  RawModelProfileDocument,
  RawModelProfilePayload,
} from '../../types/lan';
import { Icon } from '@claw-web/components/Icons';
import {
  applyRemoteModelToForm,
  buildProfilePayload,
  makeBlankForm,
  rawToForm,
  type MobileProfileForm,
} from '@claw-web/lib/mobileModelDraft';
import { ModelsProfileForm } from './ModelsProfileForm';
import { ModelsProfileList } from './ModelsProfileList';

export interface ModelsSettingsPanelProps {
  connected: boolean;
  /** Reload project-scoped profiles when the active workspace changes. */
  scopeKey?: string;
  profiles: ModelProfileInfo[];
  onRefresh: () => Promise<ModelProfileInfo[]>;
  onGetRaw: (id: string) => Promise<RawModelProfilePayload>;
  onSwitch: (id: string) => Promise<unknown>;
  onSave: (input: {
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
    keepExistingApiKey?: boolean;
  }) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onFetchRemoteModels: (params: {
    protocol: string;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    profileId?: string;
  }) => Promise<FetchRemoteModelsResult>;
  onBack: () => void;
}

export function ModelsSettingsPanel({
  connected,
  scopeKey = '',
  profiles,
  onRefresh,
  onGetRaw,
  onSwitch,
  onSave,
  onDelete,
  onFetchRemoteModels,
  onBack,
}: ModelsSettingsPanelProps) {
  const [subView, setSubView] = useState<'list' | 'form'>('list');
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [form, setForm] = useState<MobileProfileForm>(makeBlankForm);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<FetchedRemoteModel[]>([]);
  const [fetchResult, setFetchResult] = useState('');

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setLoading(true);
    void onRefresh()
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [connected, scopeKey, onRefresh]);

  // Intercept Android back when inside create/edit form so user returns to profile list
  useEffect(() => {
    if (subView !== 'form') return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setSubView('list');
      setError('');
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [subView]);

  async function handleSwitch(id: string) {
    if (!connected || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await onSwitch(id);
      setNotice('已切换当前生效模型配置');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    if (!connected || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await onDelete(id);
      setConfirmDeleteId(null);
      setNotice(`已删除模型配置 ${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  function openCreate() {
    setForm(makeBlankForm());
    setFetchedModels([]);
    setFetchResult('');
    setShowKey(false);
    setError('');
    setNotice('');
    setSubView('form');
  }

  async function openEdit(profile: ModelProfileInfo) {
    if (!connected || busyId) return;
    setBusyId(profile.id);
    setError('');
    setNotice('');
    try {
      const payload = await onGetRaw(profile.id);
      setForm(rawToForm(payload));
      setFetchedModels([]);
      setFetchResult('');
      setShowKey(false);
      setSubView('form');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleFetchRemote() {
    if (!connected || fetching) return;
    if (!form.baseUrl.trim()) {
      setError('请先填写 Base URL 再测试连接');
      return;
    }
    setFetching(true);
    setError('');
    setFetchResult('');
    try {
      const res = await onFetchRemoteModels({
        protocol: form.protocol,
        baseUrl: form.baseUrl.trim(),
        ...(form.keyMode === 'key' && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(form.keyMode === 'env' && form.apiKeyEnv.trim() ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
        ...(form.editingId && !form.apiKey.trim() ? { profileId: form.editingId } : {}),
      });
      const list = Array.isArray(res?.models) ? res.models : [];
      setFetchedModels(list);
      setFetchResult(`连接成功 · 拉取到 ${list.length} 个远端模型（点下方模型名可直接填入）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  }

  async function handleSave(activate: boolean) {
    if (!connected || saving) return;
    setError('');
    const built = buildProfilePayload(form);
    if (!built.ok) {
      setError(built.error);
      return;
    }

    setSaving(true);
    try {
      await onSave({
        id: built.id,
        scope: form.scope,
        profile: built.payload,
        activate,
        previousId: form.editingId,
        previousScope: form.previousScope,
        keepExistingApiKey: built.keepExistingApiKey,
      });
      setNotice(activate ? `已保存并启用「${built.payload.name}」` : `已保存配置「${built.payload.name}」`);
      setSubView('list');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button
          type="button"
          className="nav-icon-btn"
          onClick={() => {
            if (subView === 'form') {
              setSubView('list');
              setError('');
            } else {
              onBack();
            }
          }}
          aria-label="返回"
        >
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>{subView === 'form' ? (form.editingId ? '编辑模型配置' : '新建模型配置') : '模型配置管理'}</strong>
          <small>
            {subView === 'form'
              ? '保存后实时同步到电脑端工作台'
              : `共 ${profiles.length} 个配置 · 点击切换或编辑`}
          </small>
        </div>
        {subView === 'list' && (
          <div className="nav-actions">
            <button
              type="button"
              className="nav-icon-btn"
              disabled={!connected || loading}
              onClick={() => {
                setLoading(true);
                setError('');
                void onRefresh()
                  .catch(err => setError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setLoading(false));
              }}
              aria-label="刷新模型配置"
            >
              <Icon name="refresh" className={`ico ${loading ? 'is-spin' : ''}`} />
            </button>
            <button
              type="button"
              className="nav-icon-btn is-on"
              disabled={!connected}
              onClick={openCreate}
              aria-label="新建模型配置"
            >
              <Icon name="plus" />
            </button>
          </div>
        )}
      </header>

      <div className="page-scroll settings-body">
        {!connected && (
          <p className="alert-banner" role="alert">
            请先连接电脑工作台后再管理模型配置。
          </p>
        )}
        {error && <p className="alert-banner" role="alert">{error}</p>}
        {notice && <p className="success-banner" role="status">{notice}</p>}

        {subView === 'list' ? (
          <ModelsProfileList
            connected={connected}
            loading={loading}
            profiles={profiles}
            busyId={busyId}
            confirmDeleteId={confirmDeleteId}
            onCreate={openCreate}
            onSwitch={id => void handleSwitch(id)}
            onEdit={profile => void openEdit(profile)}
            onConfirmDelete={setConfirmDeleteId}
            onDelete={id => void handleDelete(id)}
          />
        ) : (
          <ModelsProfileForm
            connected={connected}
            form={form}
            showKey={showKey}
            saving={saving}
            fetching={fetching}
            fetchedModels={fetchedModels}
            fetchResult={fetchResult}
            onChangeForm={setForm}
            onToggleShowKey={() => setShowKey(v => !v)}
            onFetchRemote={() => void handleFetchRemote()}
            onApplyRemoteModel={remote => setForm(prev => applyRemoteModelToForm(prev, remote))}
            onSave={activate => void handleSave(activate)}
          />
        )}
      </div>
    </div>
  );
}
