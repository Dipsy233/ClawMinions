export const APP_VERSION = '0.1.0';
export const GITHUB_REPO = 'Dipsy233/ClawMinions';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const GITHUB_RELEASES_URL = `${GITHUB_REPO_URL}/releases`;
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

export type UpdateCheckStatus =
  | 'update-available'
  | 'up-to-date'
  | 'not-published'
  | 'error';

export interface ReleaseAssetInfo {
  name: string;
  downloadUrl: string;
  size: number;
}

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl: string;
  publishedAt?: string;
  assets: ReleaseAssetInfo[];
  checkedAt: string;
  error?: string;
}

export interface CheckForUpdatesOptions {
  currentVersion?: string;
  repo?: string;
  apiUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

export function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersion(raw).split('+')[0] ?? '';
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

/** Standard SemVer 2.0 comparison: returns 1 if a > b, -1 if a < b, 0 if equal. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const na = normalizeVersion(a);
    const nb = normalizeVersion(b);
    return na === nb ? 0 : na > nb ? 1 : -1;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  // Release without prerelease has higher precedence than prerelease.
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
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

export function isNewerVersion(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

export function shouldAutoCheckUpdates(env: Record<string, string | undefined> = process.env): boolean {
  const disabled = (env.CLAWMINIONS_NO_UPDATE_CHECK ?? '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true' || disabled === 'yes') return false;
  const ci = (env.CI ?? '').trim().toLowerCase();
  if (ci === '1' || ci === 'true') return false;
  return true;
}

export function mapPlatformTag(platform: NodeJS.Platform = process.platform, arch: string = process.arch): {
  platformName: 'windows' | 'darwin' | 'linux';
  archName: 'x64' | 'arm64';
  targetTag: string;
} {
  const platformName = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const archName = arch === 'arm64' ? 'arm64' : 'x64';
  return { platformName, archName, targetTag: `${platformName}-${archName}` };
}

export function selectReleaseAsset(
  assets: ReadonlyArray<ReleaseAssetInfo>,
  kind: 'cli' | 'desktop',
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseAssetInfo | undefined {
  if (!assets.length) return undefined;
  const { platformName, archName, targetTag } = mapPlatformTag(platform, arch);
  const archAliases = archName === 'arm64' ? ['arm64', 'aarch64'] : ['x64', 'amd64', 'x86_64'];
  const matchesArch = (name: string) => archAliases.some(alias => name.includes(alias));
  const lower = (s: string) => s.toLowerCase();

  if (kind === 'cli') {
    const ext = platformName === 'windows' ? '.zip' : '.tar.gz';
    const cliOnly = assets.filter(a => {
      const n = lower(a.name);
      return !n.includes('desktop') && !n.includes('setup') && !n.endsWith('.dmg') && !n.endsWith('.msi') && !n.endsWith('.appimage') && !n.endsWith('.deb');
    });
    return (
      cliOnly.find(a => lower(a.name).includes(targetTag) && lower(a.name).endsWith(ext)) ??
      cliOnly.find(a => lower(a.name).includes(targetTag) && (lower(a.name).endsWith('.zip') || lower(a.name).endsWith('.tar.gz'))) ??
      cliOnly.find(a => lower(a.name).includes(platformName) && matchesArch(lower(a.name)))
    );
  }

  // Desktop release assets
  if (platformName === 'windows') {
    const winAssets = assets.filter(a => {
      const n = lower(a.name);
      return n.includes('desktop') || n.includes('setup') || n.endsWith('.exe') || n.endsWith('.msi');
    });
    return (
      winAssets.find(a => matchesArch(lower(a.name)) && lower(a.name).includes('setup') && lower(a.name).endsWith('.exe')) ??
      winAssets.find(a => lower(a.name).includes('setup') && lower(a.name).endsWith('.exe')) ??
      winAssets.find(a => lower(a.name).includes(`desktop`) && lower(a.name).includes(targetTag) && !lower(a.name).includes('slim') && lower(a.name).endsWith('.zip')) ??
      winAssets.find(a => lower(a.name).includes(`desktop`) && lower(a.name).includes(targetTag) && lower(a.name).endsWith('.zip')) ??
      winAssets.find(a => lower(a.name).endsWith('.msi') || lower(a.name).endsWith('.exe'))
    );
  }
  if (platformName === 'darwin') {
    const macAssets = assets.filter(a => {
      const n = lower(a.name);
      return n.includes('desktop') || n.endsWith('.dmg') || n.includes('darwin') || n.includes('macos');
    });
    return (
      macAssets.find(a => matchesArch(lower(a.name)) && lower(a.name).endsWith('.dmg')) ??
      macAssets.find(a => lower(a.name).endsWith('.dmg')) ??
      macAssets.find(a => lower(a.name).includes('desktop') && lower(a.name).includes(targetTag) && !lower(a.name).includes('slim')) ??
      macAssets.find(a => lower(a.name).includes('desktop') && lower(a.name).includes(targetTag))
    );
  }
  const linuxAssets = assets.filter(a => {
    const n = lower(a.name);
    return n.includes('desktop') || n.endsWith('.appimage') || n.endsWith('.deb');
  });
  return (
    linuxAssets.find(a => matchesArch(lower(a.name)) && lower(a.name).endsWith('.appimage')) ??
    linuxAssets.find(a => lower(a.name).endsWith('.appimage')) ??
    linuxAssets.find(a => matchesArch(lower(a.name)) && lower(a.name).endsWith('.deb')) ??
    linuxAssets.find(a => lower(a.name).includes('desktop') && lower(a.name).includes(targetTag) && !lower(a.name).includes('slim')) ??
    linuxAssets.find(a => lower(a.name).includes('desktop') && lower(a.name).includes(targetTag))
  );
}

export async function checkForUpdates(options: CheckForUpdatesOptions = {}): Promise<UpdateCheckResult> {
  const currentVersion = normalizeVersion(options.currentVersion ?? APP_VERSION);
  const repo = options.repo ?? GITHUB_REPO;
  const fallbackReleaseUrl = `https://github.com/${repo}/releases`;
  const envApiUrl = typeof process !== 'undefined' ? process.env?.CLAWMINIONS_UPDATE_URL?.trim() : undefined;
  const apiUrl = options.apiUrl ?? (envApiUrl || `https://api.github.com/repos/${repo}/releases/latest`);
  const timeoutMs = options.timeoutMs ?? 6000;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const checkedAt = new Date().toISOString();

  if (typeof fetchFn !== 'function') {
    return {
      status: 'error',
      currentVersion,
      updateAvailable: false,
      releaseUrl: fallbackReleaseUrl,
      assets: [],
      checkedAt,
      error: 'Fetch API is unavailable in this runtime',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(apiUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ClawMinions/${currentVersion}`,
      },
      signal: controller.signal,
    });

    if (res.status === 404) {
      return {
        status: 'not-published',
        currentVersion,
        updateAvailable: false,
        releaseUrl: fallbackReleaseUrl,
        assets: [],
        checkedAt,
      };
    }

    if (!res.ok) {
      const rateRemaining = res.headers?.get?.('x-ratelimit-remaining');
      const error = res.status === 403 && rateRemaining === '0'
        ? 'GitHub API rate limit exceeded, please retry later'
        : `HTTP ${res.status} ${res.statusText || ''}`.trim();
      return {
        status: 'error',
        currentVersion,
        updateAvailable: false,
        releaseUrl: fallbackReleaseUrl,
        assets: [],
        checkedAt,
        error,
      };
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
    if (!rawTag) {
      return {
        status: 'not-published',
        currentVersion,
        updateAvailable: false,
        releaseUrl: fallbackReleaseUrl,
        assets: [],
        checkedAt,
      };
    }

    const latestVersion = normalizeVersion(rawTag);
    const updateAvailable = isNewerVersion(latestVersion, currentVersion);
    const rawAssets = Array.isArray(payload.assets) ? payload.assets : [];
    const assets: ReleaseAssetInfo[] = [];
    for (const item of rawAssets) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      const downloadUrl = typeof obj.browser_download_url === 'string' ? obj.browser_download_url.trim() : '';
      const size = typeof obj.size === 'number' && Number.isFinite(obj.size) ? obj.size : 0;
      if (name && downloadUrl) {
        assets.push({ name, downloadUrl, size });
      }
    }

    const releaseUrl = typeof payload.html_url === 'string' && payload.html_url.trim()
      ? payload.html_url.trim()
      : fallbackReleaseUrl;
    const releaseName = typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : `v${latestVersion}`;
    const releaseNotes = typeof payload.body === 'string' ? payload.body.trim() : undefined;
    const publishedAt = typeof payload.published_at === 'string' ? payload.published_at : undefined;

    return {
      status: updateAvailable ? 'update-available' : 'up-to-date',
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseName,
      releaseNotes,
      releaseUrl,
      publishedAt,
      assets,
      checkedAt,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = isAbort
      ? `Update check timed out after ${Math.round(timeoutMs / 1000)}s`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      status: 'error',
      currentVersion,
      updateAvailable: false,
      releaseUrl: fallbackReleaseUrl,
      assets: [],
      checkedAt,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}
