import { useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes } from 'react';
import type { AttachmentView } from '@claw-view';
import { Icon } from '@claw-web/components/Icons';
import { formatAttachmentBytes } from '@claw-web/lib/imageResize';
import { attachmentVersion, isSupportedAttachment, previewAttachmentText } from '@claw-web/lib/attachments';
import type { AttachmentLoader } from '../../lib/attachments';

export type LightboxGalleryItem = { att: AttachmentView; blob?: Blob };

// A thumbnail and the full-screen preview each own the URL for their mounted lifetime.
export function AttachmentImage({ blob, ...props }: { blob: Blob } & ImgHTMLAttributes<HTMLImageElement>) {
  const image = useRef<HTMLImageElement>(null);
  // Bind before paint so gallery navigation never leaves an empty preview frame.
  useLayoutEffect(() => {
    const url = URL.createObjectURL(blob);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return <img {...props} ref={image} />;
}

export function AttachmentTextPreview({ att, loader }: { att: AttachmentView; loader: AttachmentLoader }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Awaited<ReturnType<typeof previewAttachmentText>> | 'error'>();
  useEffect(() => {
    let cancelled = false;
    void loader.load(att).then(previewAttachmentText).then(
      value => { if (!cancelled) setResult(value); },
      () => { if (!cancelled) setResult('error'); },
    );
    return () => { cancelled = true; };
  }, [att, loader, attempt]);

  return (
    <div className="mobile-att-text-preview" onClick={e => e.stopPropagation()}>
      {!result ? <span role="status">加载中…</span> : result === 'error' ? (
        <button type="button" onClick={() => { setResult(undefined); setAttempt(a => a + 1); }}>加载失败，点按重试</button>
      ) : (
        <>
          <pre>{result.text || '（空文件）'}</pre>
          {result.truncated && <p>仅预览前 256 KiB，转发时仍为完整附件。</p>}
        </>
      )}
    </div>
  );
}

export function MobileAttachmentCards({ attachments, loader, onPreviewGallery }: {
  attachments: AttachmentView[];
  loader: AttachmentLoader;
  onPreviewGallery: (items: LightboxGalleryItem[], startIndex: number) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [nearby, setNearby] = useState(typeof IntersectionObserver === 'undefined');
  const [images, setImages] = useState<Record<string, Blob | 'error'>>({});

  // loading="lazy" only defers decoding for blob URLs. Delay the LAN requests themselves.
  useEffect(() => {
    const node = grid.current;
    if (!node || typeof IntersectionObserver === 'undefined' || attachments.every(att => att.mime === 'text/plain')) return;
    const observer = new IntersectionObserver(entries => {
      setNearby(Boolean(entries.at(-1)?.isIntersecting));
    }, { root: node.closest('.chat-feed'), rootMargin: '320px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [attachments]);

  useEffect(() => {
    if (!nearby) {
      setImages(previous => Object.keys(previous).length ? {} : previous);
      return;
    }
    let cancelled = false;
    for (const att of attachments) {
      if (!isSupportedAttachment(att) || att.mime === 'text/plain') continue;
      const key = attachmentVersion(att);
      void loader.load(att).then(
        blob => { if (!cancelled) setImages(prev => ({ ...prev, [key]: blob })); },
        () => { if (!cancelled) setImages(prev => ({ ...prev, [key]: 'error' })); },
      );
    }
    return () => { cancelled = true; };
  }, [attachments, loader, nearby]);

  function retry(att: AttachmentView) {
    const key = attachmentVersion(att);
    setImages(prev => { const next = { ...prev }; delete next[key]; return next; });
    void loader.load(att).then(
      blob => setImages(prev => ({ ...prev, [key]: blob })),
      () => setImages(prev => ({ ...prev, [key]: 'error' })),
    );
  }

  function openGallery(index: number) {
    const gallery: LightboxGalleryItem[] = [];
    let target = 0;
    attachments.forEach((att, i) => {
      const image = images[attachmentVersion(att)];
      if (!image || image === 'error' || att.mime === 'text/plain') return;
      if (i === index) target = gallery.length;
      gallery.push({ att, blob: image });
    });
    onPreviewGallery(gallery, target);
  }

  return (
    <div ref={grid} className="mobile-msg-att-grid">
      {attachments.map((att, idx) => {
        const key = attachmentVersion(att);
        const text = att.mime === 'text/plain';
        const supported = isSupportedAttachment(att);
        const image = !text && supported ? images[key] : undefined;
        const label = att.name || att.uri.replace(/^attachment:\/\//, '').slice(0, 16) || '附件';
        const dims = att.width && att.height ? `${att.width}×${att.height}` : '';
        const meta = [text ? 'TXT' : dims, formatAttachmentBytes(att.bytes)].filter(Boolean).join(' · ');
        const ratio = att.width && att.height ? `${att.width} / ${att.height}` : '138 / 92';
        return (
          <button
            key={`${key}_${idx}`}
            type="button"
            className={`mobile-msg-att-card${text ? ' is-text' : ''}`}
            title={label}
            disabled={!supported || (!text && !image)}
            onClick={() => {
              if (text) onPreviewGallery([{ att }], 0);
              else if (image === 'error') retry(att);
              else openGallery(idx);
            }}
          >
            <div className="mobile-msg-att-thumb" style={text ? undefined : { aspectRatio: ratio }}>
              {image && image !== 'error' ? (
                <AttachmentImage blob={image} alt={label} loading="lazy" width={att.width} height={att.height}
                  onError={() => {
                    loader.discard(att, image);
                    setImages(prev => ({ ...prev, [key]: 'error' }));
                  }} />
              ) : (
                <div className="mobile-msg-att-placeholder">
                  <Icon name={text ? 'file' : 'image'} className="ico-xs" />
                  <span>{!supported ? '无法预览此附件' : text ? '预览文本' : image === 'error' ? '加载失败，点按重试' : '加载中…'}</span>
                </div>
              )}
            </div>
            <div className="mobile-msg-att-info">
              <span className="mobile-msg-att-name">{label}</span>
              <span className="mobile-msg-att-meta">{meta}</span>
              {att.caption && <span className="mobile-msg-att-caption">{att.caption}</span>}
            </div>
          </button>
        );
      })}
    </div>
  );
}
