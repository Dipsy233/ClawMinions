import React, { useEffect, useState } from 'react';
import { Icon } from './Icons';
import { FetchedModelPickerDialog } from './FetchedModelPickerDialog';
import { transport } from '../lib/transport';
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
  globalModelsDir: string;
  projectModelsDir: string;
  tauriAvailable: boolean;
  onClose: () => void;
  onSwitchProfile: (id: string) => Promise<void>;
  onReloadResources: () => Promise<void>;
  onNotify: (msg: string, err?: boolean) => void;
}

export function ModelConfigModal({
  open,
  profiles,
  globalModelsDir,
  projectModelsDir,
  tauriAvailable,
  onClose,
  onSwitchProfile,
  onReloadResources,
  onNotify,
}: ModelConfigModalProps) {
  const [subView, setSubView] = useState<'list' | 'form'>('list');
  const [draft, setDraft] = useState<ProfileFormDraft>(() => makeBlankForm());
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string>('');

  // Remote fetched models state
  const [fetchedModels, setFetchedModels] = useState<FetchedRemoteModel[]>([]);
  const [fetchedEndpoint, setFetchedEndpoint] = useState<string>('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setSubView('list');
      setConfirmDeleteId(null);
      setFormError('');
      setPickerOpen(false);
    }
  }, [open]);

  if (!open) return null;

  const openCreateForm = () => {
    setDraft(makeBlankForm());
    setFetchedModels([]);
    setFetchedEndpoint('');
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
      const res = await transport.getModelProfileRaw(profile.id);
      const scope = res.source === 'project' ? 'project' : 'global';
      setDraft(rawToFormDraft(res.id, scope, res.raw, asCopy));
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
    setFetchingModels(true);
    setFormError('');
    try {
      let parsedHeaders: Record<string, string> | undefined;
      try {
        parsedHeaders = parseOptionalStringMap(draft.headersJson, '全局请求头');
      } catch {
        parsedHeaders = undefined;
      }
      const res = await transport.fetchRemoteModels({
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.keyMode === 'key' ? draft.apiKey.trim() : undefined,
        apiKeyEnv: draft.keyMode === 'env' ? draft.apiKeyEnv.trim() : undefined,
        headers: parsedHeaders,
      });
      setFetchedModels(res.models);
      setFetchedEndpoint(res.endpointUsed);
      if (res.models.length === 0) {
        onNotify(`连接成功（${res.endpointUsed}），但上游未返回模型条目`, true);
      } else {
        onNotify(`已拉取 ${res.models.length} 个模型，可在下拉框直接选择`);
        if (openDialogAfter) setPickerOpen(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFormError(`获取模型列表失败：${msg}`);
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

  const handleSaveForm = async (activate: boolean) => {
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

    setBusy(true);
    try {
      await transport.saveModelProfile({
        id: built.id,
        scope: draft.scope,
        profile: built.payload,
        activate,
        previousId: draft.previousId,
        previousScope: draft.previousScope,
      });
      onNotify(activate ? `已保存并启用「${built.payload.name}」` : `已保存配置「${built.payload.name}」`);
      setSubView('list');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    setBusy(true);
    try {
      await transport.deleteModelProfile(id);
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
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card model-mgr-card" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="modal-head">
          {subView === 'form' && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setSubView('list')}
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
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <Icon name="x" />
          </button>
        </div>

        {subView === 'list' ? (
          <ProfileListView
            profiles={profiles}
            globalModelsDir={globalModelsDir}
            projectModelsDir={projectModelsDir}
            tauriAvailable={tauriAvailable}
            busy={busy}
            confirmDeleteId={confirmDeleteId}
            onSwitchProfile={async (id) => {
              setBusy(true);
              try {
                await onSwitchProfile(id);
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
            draft={draft}
            setDraft={setDraft}
            formError={formError}
            busy={busy}
            showKey={showKey}
            onToggleKey={() => setShowKey((v) => !v)}
            fetchedModels={fetchedModels}
            fetchingModels={fetchingModels}
            onFetchModels={() => void handleFetchModels(true)}
            onOpenPicker={() => setPickerOpen(true)}
            onSave={(activate) => void handleSaveForm(activate)}
            onCancel={() => setSubView('list')}
            onUpdateAlias={updateAlias}
            onRemoveAlias={removeAlias}
            onProtocolChange={handleProtocolChange}
          />
        )}
      </div>

      <FetchedModelPickerDialog
        open={pickerOpen}
        models={fetchedModels}
        endpointUsed={fetchedEndpoint}
        existingModelIds={draft.aliases.map((a) => a.model)}
        fetching={fetchingModels}
        onRefresh={() => void handleFetchModels(false)}
        onApply={handleApplyPickedModels}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}
