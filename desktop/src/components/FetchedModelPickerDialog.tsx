import { Dialog } from './Dialog';
import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from './Icons';
import type { FetchedRemoteModel } from '../types/bridge';

function formatCompactTokens(tokens: number): string {
  const base = tokens % 1024 === 0 ? 1024 : 1000;
  if (tokens >= base * base) return `${Number((tokens / (base * base)).toPrecision(3))}M`;
  if (tokens >= base) return `${Number((tokens / base).toPrecision(3))}K`;
  return String(tokens);
}

export interface FetchedModelPickerDialogProps {
  open: boolean;
  models: FetchedRemoteModel[];
  endpointUsed?: string;
  existingModelIds: string[];
  fetching: boolean;
  error?: string;
  onRefresh: () => void;
  onApply: (selected: FetchedRemoteModel[]) => void;
  onClose: () => void;
}

export function FetchedModelPickerDialog({
  open,
  models,
  endpointUsed,
  existingModelIds,
  fetching,
  error,
  onRefresh,
  onApply,
  onClose,
}: FetchedModelPickerDialogProps) {
  const [query, setQuery] = useState('');
  const [chatOnly, setChatOnly] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (open) { setQuery(''); setSelected(new Set()); }
  }, [open]);

  const existingSet = useMemo(
    () => new Set(existingModelIds.map((id) => id.trim()).filter(Boolean)),
    [existingModelIds],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (chatOnly && !m.isChat) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        Boolean(m.ownedBy && m.ownedBy.toLowerCase().includes(q))
      );
    });
  }, [models, query, chatOnly]);

  if (!open) return null;

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleApply = () => {
    const picked = models.filter((m) => selected.has(m.id));
    if (picked.length > 0) {
      onApply(picked);
    }
    setSelected(new Set());
    onClose();
  };

  return (
    <Dialog nested title="选择远程模型" className="picker-card" onClose={onClose}>
        <div className="modal-head">
          <strong>从上游批量选择模型</strong>
          <span className="tagv">{models.length} 个可用</span>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="icon-btn"
            disabled={fetching}
            onClick={onRefresh}
            title="重新拉取模型列表"
          >
            <Icon name="refresh" />
            <span>{fetching ? '拉取中…' : '刷新'}</span>
          </button>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭模型选择">
            <Icon name="x" />
          </button>
        </div>

        <div className="picker-toolbar">
          <div className="picker-search">
            <Icon name="search" className="ico d" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索模型 ID 或提供方…"
              data-initial-focus
              aria-label="搜索远程模型"
            />
            {query && (
              <button type="button" className="d" onClick={() => setQuery('')}>
                <Icon name="x" />
              </button>
            )}
          </div>
          <label className="picker-check">
            <input
              type="checkbox"
              checked={chatOnly}
              onChange={(e) => setChatOnly(e.target.checked)}
            />
            <span>仅对话模型</span>
          </label>
        </div>

        {endpointUsed && (
          <div className="picker-sub mono d">
            来源：{endpointUsed} · 已选 {selected.size} 项
          </div>
        )}

        <div className="picker-list" aria-busy={fetching}>
          {fetching ? <div className="dd-empty" role="status">正在连接上游并获取模型列表…</div> : error ? <div className="form-err" role="alert">{error} 可点击刷新重试。</div> : visible.length === 0 ? (
            <div className="dd-empty" style={{ padding: 28 }}>
              {models.length === 0 ? '连接成功，上游返回的模型列表为空。可手动填写模型 ID，或刷新重试。' : '未匹配到模型，可关闭「仅对话模型」或修改关键词'}
            </div>
          ) : (
            visible.map((m) => {
              const checked = selected.has(m.id);
              const already = existingSet.has(m.id);
              const caps = [
                m.contextWindowTokens ? `ctx ${formatCompactTokens(m.contextWindowTokens)}` : '',
                m.maxTokens ? `out ${formatCompactTokens(m.maxTokens)}` : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <label key={m.id} className={`picker-row ${checked ? 'on' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(m.id)}
                  />
                  <span className="picker-id mono" title={m.id}>
                    {m.id}
                  </span>
                  {already && <span className="tagv g">已配置</span>}
                  {caps && <span className="picker-meta mono">{caps}</span>}
                  {m.ownedBy && (
                    <span className="picker-owner mono" title={m.ownedBy}>
                      {m.ownedBy}
                    </span>
                  )}
                </label>
              );
            })
          )}
        </div>

        <div className="picker-foot">
          <span className="d mono" style={{ fontSize: 11.5 }}>
            勾选后自动追加为模型别名，并回填上下文/最大输出参数
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="play-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="send-pill"
              disabled={fetching || Boolean(error) || !models.some(m => selected.has(m.id))}
              onClick={handleApply}
            >
              加入已选 ({selected.size})
            </button>
          </div>
        </div>
    </Dialog>
  );
}
