import { Dialog } from './Dialog';
import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons';
import { FetchedModelPickerDialog } from './FetchedModelPickerDialog';
import { transport } from '../lib/transport';
import { useWorkspaceSession } from '../hooks/WorkspaceSessionContext';
import type { ModelSettings, SettingsScopeId } from '../types/bridge';
import type { FetchedRemoteModel, ModelProfileInfo, ModelProtocol, RawModelProfileDocument } from '../types/bridge';
import {
  defaultBaseUrl,
  formDraftToPayload,
  makeBlankForm,
  makeEmptyAlias,
  parseOptionalStringMap,
  rawToFormDraft,
  type AliasDraft,
  type ProfileFormDraft,
} from './model-form/draft';
import { ProfileListView } from './model-form/ProfileListView';
import { ProfileFormView } from './model-form/ProfileFormView';
import { DEFAULT_SETTINGS_SCOPE } from './SettingsScope';

/**
 * Model profile manager modal.
 *
 * Owns the single source of truth for the dialog: which sub-view is shown, the
 * in-progress draft, busy/confirm flags and the fetched-remote-model cache.
 * Rendering is delegated to `model-form/ProfileListView` and
 * `model-form/ProfileFormView`; all pure conversions live in `model-form/draft`.
 */
export interface ModelConfigModalProps {
  open: boolean;
  profiles: ModelProfileInfo[];
  loadingProfiles?: boolean;
  globalModelsDir: string;
  projectModelsDir: string;
  tauriAvailable: boolean;
  syncAllModels?: boolean;
  onToggleSyncAllModels?: (next: boolean) => void;
  onClose: () => void;
  onSwitchProfile: (id: string, scope: SettingsScopeId | 'inherit') => Promise<void>;
  onReloadResources: () => Promise<void>;
  onNotify: (msg: string, err?: boolean) => void;
}

export function ModelConfigModal({
  open,
  profiles,
  loadingProfiles = false,
  globalModelsDir,
  projectModelsDir,
  tauriAvailable,
  syncAllModels = true,
  onToggleSyncAllModels,
  onClose,
  onSwitchProfile,
  onReloadResources,
  onNotify,
}: ModelConfigModalProps) {
  const { activeWorkspaceKey, activeWorkspaceKeyRef } = useWorkspaceSession();
  const [settings, setSettings] = useState<ModelSettings>();
  const autoScopeWorkspace = useRef<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [scope, setScope] = useState<SettingsScopeId>(DEFAULT_SETTINGS_SCOPE);
  useEffect(() => {
    if (!tauriAvailable || loadingProfiles) return;
    let active = true;
    transport.getModelSettings(activeWorkspaceKey).then(next => {
      if (!active) return;
      setSettings(next);
      if (autoScopeWorkspace.current !== activeWorkspaceKey) {
        autoScopeWorkspace.current = activeWorkspaceKey;
        setScope(next.projectFile !== next.globalFile && typeof next.project === 'string' && next.project.trim() !== ''
          ? 'project' : DEFAULT_SETTINGS_SCOPE);
      }
    }).catch(err => { if (active) onNotify(String(err), true); });
    return () => { active = false; };
  }, [activeWorkspaceKey, tauriAvailable, loadingProfiles, revision, onNotify]);
  const [subView, setSubView] = useState<'list' | 'form'>('list');
  const [draft, setDraft] = useState<ProfileFormDraft>(() => makeBlankForm());
  const [baseline, setBaseline] = useState('');
  const [sourceScope, setSourceScope] = useState<SettingsScopeId>();
  const [confirmSave, setConfirmSave] = useState<{ activate: boolean; overwrite: boolean; id: string }>();
  const [discard, setDiscard] = useState<'close' | 'back' | null>(null);
  const dirty = subView === 'form' && JSON.stringify(draft) !== baseline;
  const requestLeave = (action: 'close' | 'back') => {
    if (busy || fetchingModels) return;
    if (dirty) setDiscard(action);
    else if (action === 'close') onClose();
    else setSubView('list');
  };
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string>('');

  // Remote fetched models state
  const [fetchedModels, setFetchedModels] = useState<FetchedRemoteModel[]>([]);
  const [fetchedEndpoint, setFetchedEndpoint] = useState<string>('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [connectionResult, setConnectionResult] = useState('');

  useEffect(() => {
    if (!open) {
      setSubView('list');
      setConfirmDeleteId(null);
      setFormError('');
      setPickerOpen(false);
      setDiscard(null);
    }
  }, [open]);

  useEffect(() => {
    setFetchedModels([]);
    setFetchedEndpoint('');
    setFetchError('');
    setConnectionResult('');
  }, [draft.protocol, draft.baseUrl, draft.apiKey, draft.apiKeyEnv, draft.keyMode, draft.headersJson]);

  if (!open) return null;

  const openCreateForm = () => {
    const blank = { ...makeBlankForm(), scope };
    setSourceScope(undefined);
    setDraft(blank);
    setBaseline(JSON.stringify(blank));
    setFetchedModels([]);
    setFetchedEndpoint('');
    setConnectionResult('');
    setFetchError('');
    setShowKey(false);
    setFormError('');
    setSubView('form');
  };

  const openEditForm = async (profile: ModelProfileInfo, asCopy = false) => {
    if (!tauriAvailable) {
      onNotify('编辑本机配置文件需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      if (profile.source === 'config') return;
      const res = await transport.getModelProfileRaw(profile.id, profile.source, activeWorkspaceKey);
      const scope = res.source === 'project' ? 'project' : 'global';
      const next = rawToFormDraft(res.id, scope, res.raw, asCopy);
      setSourceScope(scope);
      setDraft(next);
      setBaseline(JSON.stringify(next));
      setFetchedModels([]);
      setFetchedEndpoint('');
      setShowKey(false);
      setSubView('form');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const handleFetchModels = async (openDialogAfter = true) => {
    if (!tauriAvailable) {
      onNotify('拉取远端模型列表需要在 Tauri 桌面环境中运行', true);
      return;
    }
    if (!draft.baseUrl.trim()) {
      setFormError('请先填写接口地址 (Base URL) 再获取模型列表');
      return;
    }
    if (busy || fetchingModels) return;
    setFetchingModels(true);
    setFormError('');
    setFetchError('');
    setConnectionResult('');
    if (openDialogAfter) setPickerOpen(true);
    try {
      const parsedHeaders = parseOptionalStringMap(draft.headersJson, '全局请求头');
      const res = await transport.fetchRemoteModels({
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.keyMode === 'key' ? draft.apiKey.trim() : undefined,
        apiKeyEnv: draft.keyMode === 'env' ? draft.apiKeyEnv.trim() : undefined,
        headers: parsedHeaders,
      });
      setFetchedModels(res.models);
      setFetchedEndpoint(res.endpointUsed);
      setConnectionResult(`连接成功：${res.endpointUsed} · 返回 ${res.models.length} 个模型。此测试仅验证模型列表接口，不会发起模型推理。`);
      if (res.models.length === 0) {
        onNotify(`连接成功（${res.endpointUsed}），但上游未返回模型条目`);
      } else {
        onNotify(`已拉取 ${res.models.length} 个模型，可在下拉框直接选择`);
        if (openDialogAfter) setPickerOpen(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFetchError(`连接 / 模型列表请求失败：${msg}`);
    } finally {
      setFetchingModels(false);
    }
  };

  const handleApplyPickedModels = (picked: FetchedRemoteModel[]) => {
    setDraft((prev) => {
      const nextAliases = [...prev.aliases];
      const usedAliases = new Set(nextAliases.map((a) => a.alias.trim()).filter(Boolean));

      for (const m of picked) {
        // If there's an empty first alias row (model === ''), fill it first!
        const emptySlot = nextAliases.find((a) => !a.model.trim());
        if (emptySlot) {
          emptySlot.model = m.id;
          if (m.contextWindowTokens && !emptySlot.contextWindowTokens) {
            emptySlot.contextWindowTokens = String(m.contextWindowTokens);
          }
          if (m.maxTokens && !emptySlot.maxTokens) {
            emptySlot.maxTokens = String(m.maxTokens);
          }
          continue;
        }
        // Derive a concise unique alias from model id
        const baseAlias = m.id
          .split('/')
          .pop()!
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .slice(0, 32);
        let candidate = baseAlias || 'model';
        let suffix = 2;
        while (usedAliases.has(candidate)) {
          candidate = `${baseAlias}-${suffix++}`;
        }
        usedAliases.add(candidate);
        nextAliases.push(
          makeEmptyAlias({
            alias: candidate,
            model: m.id,
            contextWindowTokens: m.contextWindowTokens ? String(m.contextWindowTokens) : '',
            maxTokens: m.maxTokens ? String(m.maxTokens) : '',
          }),
        );
      }

      const defaultStillValid = nextAliases.some((a) => a.alias.trim() === prev.defaultModel);
      return {
        ...prev,
        aliases: nextAliases,
        defaultModel: defaultStillValid ? prev.defaultModel : nextAliases[0]?.alias ?? 'default',
      };
    });
  };

  const handleSaveForm = async (activate: boolean, confirmed = false) => {
    if (busy || fetchingModels) return;
    if (!tauriAvailable) {
      onNotify('保存本机配置文件需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setFormError('');
    let built: { id: string; payload: RawModelProfileDocument };
    try {
      built = formDraftToPayload(draft);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      return;
    }

    const exists = draft.scope === 'global'
      ? settings?.globalIds.includes(built.id)
      : profiles.some(p => p.source === 'project' && p.id === built.id);
    const overwrite = Boolean(exists && (draft.previousId !== built.id || draft.previousScope !== draft.scope));
    if (confirmed && (built.id !== confirmSave?.id || (overwrite && !confirmSave.overwrite))) {
      setFormError('目标配置发生变化，请重新确认保存。');
      return;
    }
    const crossLayer = sourceScope && sourceScope !== draft.scope;
    if (!confirmed && (overwrite || crossLayer || (draft.previousId && draft.previousId !== built.id))) {
      setConfirmSave({ activate, overwrite, id: built.id });
      return;
    }
    setBusy(true);
    try {
      await transport.saveModelProfile({
        overwrite: confirmed && confirmSave?.overwrite,
        id: built.id,
        workspaceKey: activeWorkspaceKey || undefined,
        scope: draft.scope,
        profile: built.payload,
        activate,
        previousId: draft.previousId,
        previousScope: draft.previousScope,
      });
      if (activeWorkspaceKeyRef.current !== activeWorkspaceKey) return;
      setRevision(n => n + 1);
      setScope(draft.scope);
      onNotify(`已保存${draft.scope === 'project' ? '项目' : '全局'}配置「${built.payload.name}」${activate ? '并更新模型选择' : ''}`);
      setSubView('list');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async ({ id, source }: ModelProfileInfo) => {
    if (source === 'config') return;
    setBusy(true);
    try {
      await transport.deleteModelProfile(id, source, activeWorkspaceKey);
      if (activeWorkspaceKeyRef.current !== activeWorkspaceKey) return;
      setRevision(n => n + 1);
      setConfirmDeleteId(null);
      onNotify(`已删除配置 ${id}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const updateAlias = (uid: string, patch: Partial<AliasDraft>) => {
    setDraft((prev) => {
      const next = prev.aliases.map((a) => (a.uid === uid ? { ...a, ...patch } : a));
      let nextDefault = prev.defaultModel;
      if (patch.alias !== undefined) {
        const oldRow = prev.aliases.find((a) => a.uid === uid);
        if (oldRow && oldRow.alias === prev.defaultModel) {
          nextDefault = patch.alias;
        }
      }
      return { ...prev, aliases: next, defaultModel: nextDefault };
    });
  };

  const removeAlias = (uid: string) => {
    setDraft((prev) => {
      if (prev.aliases.length <= 1) return prev;
      const next = prev.aliases.filter((a) => a.uid !== uid);
      const validDefault = next.some((a) => a.alias === prev.defaultModel)
        ? prev.defaultModel
        : next[0]!.alias;
      return { ...prev, aliases: next, defaultModel: validDefault };
    });
  };

  const handleProtocolChange = (nextProto: string) => {
    const proto = nextProto as ModelProtocol;
    setDraft((prev) => {
      const oldDefault = defaultBaseUrl(prev.protocol);
      const shouldSwapUrl = !prev.baseUrl.trim() || prev.baseUrl.trim() === oldDefault;
      return {
        ...prev,
        protocol: proto,
        baseUrl: shouldSwapUrl ? defaultBaseUrl(proto) : prev.baseUrl,
      };
    });
    setFetchedModels([]);
    setFetchedEndpoint('');
    setConnectionResult('');
    setFetchError('');
  };

  return (
    <>
      <Dialog title="模型配置" className="model-mgr-card" onClose={() => requestLeave('close')}>
        {/* Header */}
        <div className="modal-head">
          {subView === 'form' && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => requestLeave('back')}
              title="返回列表"
            >
              <Icon name="back" />
            </button>
          )}
          <span className="name">{subView === 'list' ? '模型配置' : draft.mode === 'edit' ? '编辑模型组' : '新建模型组'}</span>
          <span className="meta">
            {subView === 'list'
              ? `${profiles.length} 个配置 · 保存至本机目录`
              : '修改后需保存才生效'}
          </span>
          <div className="grow" />
          <button type="button" className="icon-btn" onClick={() => requestLeave('close')} title="关闭" disabled={busy || fetchingModels}>
            <Icon name="x" />
          </button>
        </div>

        {subView === 'list' ? (
          <ProfileListView
            profiles={profiles}
            settings={settings}
            scope={scope}
            onChangeScope={next => { setScope(next); setConfirmDeleteId(null); }}
            loading={loadingProfiles}
            globalModelsDir={globalModelsDir}
            projectModelsDir={projectModelsDir}
            tauriAvailable={tauriAvailable}
            syncAllModels={syncAllModels}
            onToggleSyncAllModels={onToggleSyncAllModels}
            busy={busy}
            confirmDeleteId={confirmDeleteId}
            onSwitchProfile={async (id, targetScope) => {
              setBusy(true);
              try {
                await onSwitchProfile(id, targetScope);
                setRevision(n => n + 1);
              } finally {
                setBusy(false);
              }
            }}
            onEditProfile={(p, asCopy) => void openEditForm(p, asCopy)}
            onDeleteProfile={handleDeleteProfile}
            onConfirmDelete={setConfirmDeleteId}
            onCreate={openCreateForm}
          />
        ) : (
          <ProfileFormView
            globalModelsDir={globalModelsDir}
            projectModelsDir={projectModelsDir}
            projectOverride={profiles.some(p => p.source === 'project' && p.id === draft.id.trim())}
            draft={draft}
            setDraft={setDraft}
            formError={formError}
            busy={busy || fetchingModels}
            connectionResult={connectionResult}
            fetchError={fetchError}
            onTestConnection={() => void handleFetchModels(false)}
            showKey={showKey}
            onToggleKey={() => setShowKey((v) => !v)}
            fetchedModels={fetchedModels}
            fetchingModels={fetchingModels}
            onFetchModels={() => void handleFetchModels(true)}
            onOpenPicker={() => setPickerOpen(true)}
            onSave={(activate) => void handleSaveForm(activate)}
            onCancel={() => requestLeave('back')}
            onUpdateAlias={updateAlias}
            onRemoveAlias={removeAlias}
            onProtocolChange={handleProtocolChange}
          />
        )}
      </Dialog>
      {confirmSave && <Dialog nested title="确认保存模型文件" onClose={() => setConfirmSave(undefined)}>
        <div className="modal-body">
          <p>将{confirmSave.overwrite ? '覆盖已有' : '写入'}{draft.scope === 'project' ? '项目' : '全局'}文件 {confirmSave.id}.json。</p>
          {sourceScope && (sourceScope !== draft.scope
            ? <p>跨作用域另存保留原文件，但填写的密钥、自定义请求头也会复制到目标文件。请确认此位置可信。</p>
            : draft.previousId && draft.previousId !== confirmSave.id && <p>重命名后将移除原文件 {draft.previousId}。</p>)}
          <div className="discard-actions">
            <button className="play-btn" data-initial-focus onClick={() => setConfirmSave(undefined)}>继续编辑</button>
            <button className="play-btn" onClick={() => { setConfirmSave(undefined); void handleSaveForm(confirmSave.activate, true); }}>
              {confirmSave.overwrite ? '确认覆盖' : '确认保存'}
            </button>
          </div>
        </div>
      </Dialog>}
      {discard && <Dialog nested title="保留未保存修改" onClose={() => setDiscard(null)}>
        <div className="modal-head"><strong>有未保存的模型配置</strong></div>
        <div className="modal-body"><p>继续编辑可以保留这些修改。放弃后将恢复已保存的配置。</p>
          <div className="discard-actions"><button className="play-btn" data-initial-focus onClick={() => setDiscard(null)}>继续编辑</button><button className="play-btn" onClick={() => { const action = discard; setDiscard(null); if (action === 'close') onClose(); else setSubView('list'); }}>放弃修改</button></div>
        </div>
      </Dialog>}
      <FetchedModelPickerDialog
        open={pickerOpen}
        models={fetchedModels}
        endpointUsed={fetchedEndpoint}
        existingModelIds={draft.aliases.map((a) => a.model)}
        fetching={fetchingModels}
        error={fetchError}
        onRefresh={() => void handleFetchModels(false)}
        onApply={handleApplyPickedModels}
        onClose={() => setPickerOpen(false)}
      />
    </>
  );
}
