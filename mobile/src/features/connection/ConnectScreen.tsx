import { useEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import brandFlagUrl from '../../assets/brand-flag.png?no-inline';
import { normalizeAddress, parsePairingQueryParams } from './transport';
import { Icon } from '@claw-web/components/Icons';

interface BarcodeScannerPlugin {
  requestPermissions?: () => Promise<{ camera?: 'granted' | 'denied' | 'prompt' }>;
  scan: (options?: { formats?: string[] }) => Promise<{ barcodes?: Array<{ rawValue?: string; displayValue?: string }> }>;
}

// Optional on purpose: Android builds without a barcode plugin still retain manual pairing
// and the image fallback below. A plugin can be added later without changing this screen.
const barcodeScanner = registerPlugin<BarcodeScannerPlugin>('BarcodeScanner');

async function scanWithNativePlugin(): Promise<string> {
  if (!Capacitor.isNativePlatform()) throw new Error('native scanner unavailable');
  try {
    await barcodeScanner.requestPermissions?.();
    const result = await barcodeScanner.scan({ formats: ['QR_CODE'] });
    const value = result.barcodes?.find(barcode => barcode.rawValue || barcode.displayValue);
    if (!value) throw new Error('未读取到二维码内容');
    return value.rawValue || value.displayValue || '';
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason);
    if (/not implemented|unavailable|plugin|找不到/i.test(message)) throw new Error('native scanner unavailable');
    throw reason;
  }
}

async function readQrImage(file: File): Promise<string> {
  const Detector = (globalThis as typeof globalThis & {
    BarcodeDetector?: new (options?: { formats?: string[] }) => { detect: (source: ImageBitmap | HTMLImageElement) => Promise<Array<{ rawValue?: string }>> };
  }).BarcodeDetector;
  if (!Detector) throw new Error('当前设备未提供二维码识别能力，请安装扫码插件或手动输入');
  const bitmap = await createImageBitmap(file);
  try {
    const codes = await new Detector({ formats: ['qr_code'] }).detect(bitmap);
    const value = codes.find(code => code.rawValue)?.rawValue;
    if (!value) throw new Error('图片中没有识别到二维码');
    return value;
  } finally {
    bitmap.close();
  }
}

function parseScannedValue(value: string, fallbackAddress: string) {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('二维码不是有效的连接链接');
    return parsePairingQueryParams(url.search, url.origin, fallbackAddress);
  } catch {
    // Also accept a QR payload containing only a query string (useful for older desktop builds).
    return parsePairingQueryParams(value.trim().startsWith('?') ? value.trim() : `?${value.trim()}`, '', fallbackAddress);
  }
}

export { parsePairingQueryParams };

export interface ConnectScreenProps {
  initialAddress: string;
  connecting: boolean;
  externalError?: string | null;
  onConnect: (address: string, code: string) => Promise<void>;
  onScanQr?: (address: string, code: string) => void;
}

export function ConnectScreen({
  initialAddress,
  connecting,
  externalError,
  onConnect,
  onScanQr,
}: ConnectScreenProps) {
  const [parsedQr] = useState(() =>
    parsePairingQueryParams(
      typeof window !== 'undefined' ? window.location.search : '',
      typeof window !== 'undefined' ? window.location.origin : '',
      initialAddress,
    ),
  );
  const [address, setAddress] = useState(() => parsedQr.address);
  const [code, setCode] = useState(() => parsedQr.code);
  const [error, setError] = useState('');
  const [codeFocused, setCodeFocused] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const codeInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const submitBtnRef = useRef<HTMLButtonElement>(null);

  const digits = code.replace(/\D/g, '').slice(0, 4);
  const canSubmit = !connecting && address.trim().length > 0 && digits.length === 4;

  useEffect(() => {
    if (!parsedQr.fromQr) return;
    // Strip one-time QR pairing code from URL bar after reading so refreshes don't replay stale code
    try {
      if (typeof window !== 'undefined' && window.location.search) {
        const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
        window.history.replaceState(null, '', cleanUrl);
      }
    } catch {
      /* ignore history replace errors */
    }
    if (parsedQr.code.length === 4 && parsedQr.address) {
      submitBtnRef.current?.focus();
    } else {
      codeInputRef.current?.focus();
    }
  }, [parsedQr]);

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

  const displayError = error || externalError || scanError || '';

  async function handleScan() {
    setScanError('');
    setScanning(true);
    try {
      let value: string;
      try {
        value = await scanWithNativePlugin();
      } catch (reason) {
        if (!(reason instanceof Error) || reason.message !== 'native scanner unavailable') throw reason;
        imageInputRef.current?.click();
        return;
      }
      const parsed = parseScannedValue(value, initialAddress);
      if (!parsed.fromQr || !parsed.address || parsed.code.length !== 4) {
        throw new Error('二维码缺少电脑地址或 4 位配对码');
      }
      setAddress(parsed.address);
      setCode(parsed.code);
      onScanQr?.(parsed.address, parsed.code);
      submitBtnRef.current?.focus();
    } catch (reason) {
      setScanError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setScanning(false);
    }
  }

  async function handleImageSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) { setScanning(false); return; }
    try {
      const parsed = parseScannedValue(await readQrImage(file), initialAddress);
      if (!parsed.fromQr || !parsed.address || parsed.code.length !== 4) throw new Error('二维码缺少电脑地址或 4 位配对码');
      setAddress(parsed.address);
      setCode(parsed.code);
      onScanQr?.(parsed.address, parsed.code);
      submitBtnRef.current?.focus();
    } catch (reason) {
      setScanError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setScanning(false);
    }
  }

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
          {parsedQr.fromQr && digits.length === 4 && (
            <div className="qr-prefill-strip" role="status">
              <Icon name="check" className="ico-xs" />
              <span>已通过扫码自动填入工作台地址与配对码</span>
            </div>
          )}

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
            <p className="field-sub">在电脑端顶部点击「手机连接」扫码或查看地址与端口</p>
            <div className="scan-actions">
              <button type="button" className="btn-secondary scan-button" disabled={connecting || scanning} onClick={() => void handleScan()}>
                <Icon name="image" className="ico-xs" />
                {scanning ? '正在识别二维码…' : '扫描电脑二维码'}
              </button>
              <input ref={imageInputRef} className="visually-hidden" type="file" accept="image/*" capture="environment" onChange={event => void handleImageSelected(event)} />
              <small>无扫码插件时可选择二维码截图识别，或继续手动输入</small>
            </div>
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

          <button ref={submitBtnRef} type="submit" className="btn-primary connect-submit" disabled={!canSubmit}>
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
