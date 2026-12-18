import { useRef, useState } from 'react';
import brandFlagUrl from '../assets/brand-flag.png';
import { normalizeAddress } from '../lib/transport';
import { Icon } from './Icons';

export interface ConnectScreenProps {
  initialAddress: string;
  connecting: boolean;
  externalError?: string | null;
  onConnect: (address: string, code: string) => Promise<void>;
}

export function ConnectScreen({
  initialAddress,
  connecting,
  externalError,
  onConnect,
}: ConnectScreenProps) {
  const [address, setAddress] = useState(() => initialAddress.replace(/^https?:\/\//i, ''));
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [codeFocused, setCodeFocused] = useState(false);
  const codeInputRef = useRef<HTMLInputElement>(null);

  const digits = code.replace(/\D/g, '').slice(0, 4);
  const canSubmit = !connecting && address.trim().length > 0 && digits.length === 4;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (connecting) return;
    setError('');
    let normalized: string;
    try {
      normalized = normalizeAddress(address);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '请输入有效的电脑地址和端口，例如 192.168.1.20:4318');
      return;
    }
    if (digits.length !== 4) {
      setError('请输入电脑端显示的 4 位配对码');
      codeInputRef.current?.focus();
      return;
    }
    try {
      await onConnect(normalized, digits);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  const displayError = error || externalError || '';

  return (
    <div className="connect-page">
      <div className="connect-inner">
        <div className="connect-hero">
          <div className="connect-logo-wrap">
            <img src={brandFlagUrl} alt="ClawMinions" className="connect-logo-img" draggable={false} />
          </div>
          <h1>ClawMinions</h1>
          <p className="connect-tagline">连接局域网内的电脑工作台</p>
        </div>

        <form className="connect-card" onSubmit={event => void handleSubmit(event)}>
          <div className="field-block">
            <label htmlFor="lan-addr">
              <Icon name="desktop" className="ico-xs" />
              <span>连接地址与端口</span>
            </label>
            <div className="input-wrap">
              <input
                id="lan-addr"
                type="text"
                value={address}
                onChange={event => { setAddress(event.target.value); setError(''); }}
                placeholder="192.168.1.20:4318"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={connecting}
              />
              {address && !connecting && (
                <button
                  type="button"
                  className="input-clear"
                  aria-label="清空地址"
                  onClick={() => setAddress('')}
                >
                  <Icon name="x" className="ico-xs" />
                </button>
              )}
            </div>
            <p className="field-sub">在电脑端顶部点击「手机连接」即可查看地址与端口</p>
          </div>

          <div className="field-block">
            <label htmlFor="lan-code">
              <Icon name="key" className="ico-xs" />
              <span>4 位配对码</span>
            </label>
            <div
              className={`otp-shell ${codeFocused ? 'is-focused' : ''}`}
              onClick={() => codeInputRef.current?.focus()}
            >
              <input
                ref={codeInputRef}
                id="lan-code"
                className="otp-native"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={4}
                pattern="[0-9]{4}"
                value={digits}
                disabled={connecting}
                onFocus={() => setCodeFocused(true)}
                onBlur={() => setCodeFocused(false)}
                onChange={event => {
                  setCode(event.target.value.replace(/\D/g, '').slice(0, 4));
                  setError('');
                }}
                aria-label="4 位配对码"
              />
              <div className="otp-slots" aria-hidden="true">
                {[0, 1, 2, 3].map(idx => {
                  const char = digits[idx] ?? '';
                  const active = codeFocused && (idx === digits.length || (digits.length === 4 && idx === 3));
                  return (
                    <span key={idx} className={`otp-slot ${char ? 'is-filled' : ''} ${active ? 'is-active' : ''}`}>
                      {char || (active ? '' : '·')}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>

          {displayError && (
            <p className="alert-banner" role="alert">
              {displayError}
            </p>
          )}

          <button type="submit" className="btn-primary connect-submit" disabled={!canSubmit}>
            <span>{connecting ? '正在连接电脑…' : '连接工作台'}</span>
            {!connecting && <Icon name="right" className="ico-xs" />}
          </button>
        </form>

        <p className="connect-foot">
          <Icon name="shield" className="ico-xs" />
          <span>仅限同一可信局域网内直连使用 · 模型与密钥保留在电脑端</span>
        </p>
      </div>
    </div>
  );
}
