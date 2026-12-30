import { transport } from '../../bridge/transport';
import type { ReleaseAssetInfo, UpdateCheckResult } from '../../bridge/types';

export const DESKTOP_APP_VERSION = '0.4.0';
export const GITHUB_REPO = 'Dipsy233/ClawMinions';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = normalizeVersion(v).split('+')[0] ?? '';
    const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ? m[4].split('.').map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) {
    const na = normalizeVersion(a);
    const nb = normalizeVersion(b);
    return na === nb ? 0 : na > nb ? 1 : -1;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    if (typeof ia === 'number' && typeof ib === 'number') return ia > ib ? 1 : -1;
    if (typeof ia === 'number') return -1;
    if (typeof ib === 'number') return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

async function checkUpdatesViaFetch(currentVersion: string): Promise<UpdateCheckResult> {
  const checkedAt = new Date().toISOString();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(GITHUB_LATEST_RELEASE_API, {
      method: 'GET',
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (res.status === 404) {
      return {
        status: 'not-published',
        currentVersion,
        updateAvailable: false,
        releaseUrl: GITHUB_RELEASES_URL,
        assets: [],
        checkedAt,
      };
    }
    if (!res.ok) {
      const rateRemaining = res.headers.get('x-ratelimit-remaining');
      const error =
        res.status === 403 && rateRemaining === '0'
          ? 'GitHub API 请求频率已达上限，请稍后再试'
          : `HTTP ${res.status} ${res.statusText || ''}`.trim();
      return {
        status: 'error',
        currentVersion,
        updateAvailable: false,
        releaseUrl: GITHUB_RELEASES_URL,
        assets: [],
        checkedAt,
        error,
      };
    }
    const data = (await res.json()) as Record<string, unknown>;
    const rawTag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
    if (!rawTag) {
      return {
        status: 'not-published',
        currentVersion,
        updateAvailable: false,
        releaseUrl: GITHUB_RELEASES_URL,
        assets: [],
        checkedAt,
      };
    }
    const latestVersion = normalizeVersion(rawTag);
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    const rawAssets = Array.isArray(data.assets) ? data.assets : [];
    const assets: ReleaseAssetInfo[] = [];
    for (const item of rawAssets) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      const downloadUrl = typeof obj.browser_download_url === 'string' ? obj.browser_download_url.trim() : '';
      const size = typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : 0;
      if (name && downloadUrl) assets.push({ name, downloadUrl, size });
    }
    return {
      status: updateAvailable ? 'update-available' : 'up-to-date',
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseName: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : `v${latestVersion}`,
      releaseNotes: typeof data.body === 'string' ? data.body.trim() : undefined,
      releaseUrl: typeof data.html_url === 'string' && data.html_url.trim() ? data.html_url.trim() : GITHUB_RELEASES_URL,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
      assets,
      checkedAt,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      status: 'error',
      currentVersion,
      updateAvailable: false,
      releaseUrl: GITHUB_RELEASES_URL,
      assets: [],
      checkedAt,
      error: isAbort ? '连接 GitHub 超时，请检查网络后重试' : err instanceof Error ? err.message : String(err),
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkDesktopUpdates(
  tauriAvailable: boolean,
  currentVersion = DESKTOP_APP_VERSION,
): Promise<UpdateCheckResult> {
  const ver = normalizeVersion(currentVersion || DESKTOP_APP_VERSION);
  if (tauriAvailable) {
    try {
      const res = await transport.checkForUpdates(ver);
      if (res && typeof res === 'object' && typeof res.status === 'string') {
        return res;
      }
    } catch {
      /* Fall back to browser fetch if bridge is not ready yet */
    }
  }
  return checkUpdatesViaFetch(ver);
}

export function pickDesktopDownloadAsset(assets: ReadonlyArray<ReleaseAssetInfo>): ReleaseAssetInfo | undefined {
  if (!assets.length) return undefined;
  const ua = typeof navigator !== 'undefined' ? `${navigator.userAgent} ${navigator.platform}`.toLowerCase() : '';
  const isMac = ua.includes('mac');
  const isLinux = !isMac && ua.includes('linux');
  const isArm = ua.includes('arm64') || ua.includes('aarch64');
  const arch = isArm ? 'arm64' : 'x64';
  const archAliases = isArm ? ['arm64', 'aarch64'] : ['x64', 'amd64', 'x86_64'];
  const matchesArch = (name: string) => archAliases.some(alias => name.includes(alias));
  const low = (s: string) => s.toLowerCase();

  if (isMac) {
    const mac = assets.filter(a => low(a.name).includes('desktop') || low(a.name).endsWith('.dmg'));
    return (
      mac.find(a => matchesArch(low(a.name)) && low(a.name).endsWith('.dmg')) ??
      mac.find(a => low(a.name).endsWith('.dmg')) ??
      mac.find(a => low(a.name).includes(`darwin-${arch}`) && !low(a.name).includes('slim')) ??
      mac.find(a => low(a.name).includes('darwin'))
    );
  }
  if (isLinux) {
    const lin = assets.filter(a => low(a.name).includes('desktop') || low(a.name).endsWith('.appimage') || low(a.name).endsWith('.deb'));
    return (
      lin.find(a => matchesArch(low(a.name)) && low(a.name).endsWith('.appimage')) ??
      lin.find(a => low(a.name).endsWith('.appimage')) ??
      lin.find(a => matchesArch(low(a.name)) && low(a.name).endsWith('.deb')) ??
      lin.find(a => low(a.name).includes(`linux-${arch}`) && !low(a.name).includes('slim')) ??
      lin.find(a => low(a.name).includes('linux'))
    );
  }
  // Windows default
  const win = assets.filter(a => low(a.name).includes('desktop') || low(a.name).includes('setup') || low(a.name).endsWith('.exe') || low(a.name).endsWith('.msi'));
  return (
    win.find(a => matchesArch(low(a.name)) && low(a.name).includes('setup') && low(a.name).endsWith('.exe')) ??
    win.find(a => low(a.name).includes('setup') && low(a.name).endsWith('.exe')) ??
    win.find(a => low(a.name).includes(`desktop`) && low(a.name).includes(`windows-${arch}`) && !low(a.name).includes('slim') && low(a.name).endsWith('.zip')) ??
    win.find(a => low(a.name).includes(`desktop`) && low(a.name).includes(`windows-${arch}`) && low(a.name).endsWith('.zip')) ??
    win.find(a => low(a.name).endsWith('.msi') || low(a.name).endsWith('.exe'))
  );
}

export function formatAssetSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
