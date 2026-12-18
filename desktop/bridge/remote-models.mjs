/**
 * Model profile filename sanitization and remote provider model-catalog fetching helpers.
 */

export function sanitizeProfileId(rawId) {
  const cleaned = String(rawId ?? '')
    .trim()
    .replace(/\.jsonc?$/i, '')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('配置 ID 不能为空，且只能包含字母、数字、中文、点、下划线或短横线');
  }
  return cleaned;
}

export function defaultBaseUrlForProtocol(protocol) {
  switch (protocol) {
    case 'anthropic-messages':
      return 'https://api.anthropic.com/v1';
    case 'google-gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
    default:
      return 'https://api.openai.com/v1';
  }
}

export function buildModelsEndpointCandidates(protocol, rawBaseUrl, apiKey) {
  const base = (rawBaseUrl && rawBaseUrl.trim() ? rawBaseUrl.trim() : defaultBaseUrlForProtocol(protocol)).replace(/\/+$/, '');
  const list = [];
  const pushUnique = (u) => {
    if (u && !list.includes(u)) list.push(u);
  };

  if (protocol === 'google-gemini') {
    const suffix = apiKey ? `?key=${encodeURIComponent(apiKey)}` : '';
    if (/\/models$/i.test(base)) {
      pushUnique(`${base}${suffix}`);
    } else if (/\/v1(?:beta|alpha)?$/i.test(base)) {
      pushUnique(`${base}/models${suffix}`);
    } else {
      pushUnique(`${base}/v1beta/models${suffix}`);
      pushUnique(`${base}/models${suffix}`);
    }
    return list;
  }

  if (/\/models$/i.test(base)) {
    pushUnique(base);
  } else if (/\/v\d+(?:beta\d*)?$/i.test(base)) {
    pushUnique(`${base}/models`);
  } else {
    pushUnique(`${base}/models`);
    pushUnique(`${base}/v1/models`);
  }
  return list;
}

export function parseRemoteModelsPayload(protocol, payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  const seen = new Set();
  const models = [];
  for (const item of rawList) {
    if (!item) continue;
    let id = '';
    let displayName = '';
    let ownedBy = '';
    let contextWindowTokens;
    let description = '';

    if (typeof item === 'string') {
      id = item.trim();
    } else if (typeof item === 'object') {
      if (protocol === 'google-gemini' && typeof item.name === 'string') {
        id = item.name.replace(/^models\//i, '').trim();
        displayName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
        description = typeof item.description === 'string' ? item.description.trim() : '';
        if (typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0) {
          contextWindowTokens = item.inputTokenLimit;
        }
      } else {
        id = String(item.id ?? item.name ?? item.model ?? '').trim();
        displayName = typeof item.display_name === 'string'
          ? item.display_name.trim()
          : typeof item.displayName === 'string'
            ? item.displayName.trim()
            : '';
        ownedBy = typeof item.owned_by === 'string' ? item.owned_by.trim() : '';
        description = typeof item.description === 'string' ? item.description.trim() : '';
        const ctx = item.context_length ?? item.context_window ?? item.contextWindowTokens ?? item.max_input_tokens ?? item.input_token_limit;
        if (typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0) {
          contextWindowTokens = ctx;
        }
      }
    }

    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      ...(displayName && displayName !== id ? { displayName } : {}),
      ...(ownedBy ? { ownedBy } : {}),
      ...(contextWindowTokens ? { contextWindowTokens } : {}),
      ...(description ? { description: description.slice(0, 140) } : {}),
    });
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return models;
}

export async function fetchRemoteModels(params, redactSecretsFn) {
  const protocol = String(params?.protocol || 'openai-chat');
  const baseUrl = typeof params?.baseUrl === 'string' ? params.baseUrl.trim() : '';
  const inlineKey = typeof params?.apiKey === 'string' ? params.apiKey.trim() : '';
  const apiKeyEnv = typeof params?.apiKeyEnv === 'string' ? params.apiKeyEnv.trim() : '';
  const resolvedKey = inlineKey || (apiKeyEnv ? (process.env[apiKeyEnv] ?? '').trim() : '');
  const extraHeaders = params?.headers && typeof params.headers === 'object' ? params.headers : {};
  const candidates = buildModelsEndpointCandidates(protocol, baseUrl, resolvedKey);

  if (candidates.length === 0) {
    throw new Error('请先填写有效的 Base URL');
  }

  const errors = [];
  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const headers = { Accept: 'application/json', ...extraHeaders };
      if (protocol === 'google-gemini') {
        if (resolvedKey) headers['x-goog-api-key'] = resolvedKey;
      } else if (protocol === 'anthropic-messages') {
        headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
        if (resolvedKey) headers['x-api-key'] = resolvedKey;
      } else if (resolvedKey) {
        headers.Authorization = `Bearer ${resolvedKey}`;
      }

      const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        if (protocol === 'anthropic-messages' && (res.status === 401 || res.status === 403) && resolvedKey) {
          const retryHeaders = { ...headers, Authorization: `Bearer ${resolvedKey}` };
          delete retryHeaders['x-api-key'];
          const retryRes = await fetch(url, { method: 'GET', headers: retryHeaders, signal: controller.signal });
          const retryText = await retryRes.text();
          if (retryRes.ok) {
            const payload = JSON.parse(retryText);
            const models = parseRemoteModelsPayload(protocol, payload);
            return { models, endpointUsed: url.replace(/\?key=[^&]+/, '?key=***') };
          }
        }
        const safeUrl = url.replace(/\?key=[^&]+/, '?key=***');
        const snippet = text.slice(0, 180).replace(/\s+/g, ' ');
        errors.push(`${safeUrl} -> HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
        continue;
      }

      const payload = JSON.parse(text);
      const models = parseRemoteModelsPayload(protocol, payload);
      return { models, endpointUsed: url.replace(/\?key=[^&]+/, '?key=***') };
    } catch (err) {
      const safeUrl = url.replace(/\?key=[^&]+/, '?key=***');
      const msg = err?.name === 'AbortError' ? '请求超时 (12s)' : (err instanceof Error ? err.message : String(err));
      errors.push(`${safeUrl} -> ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const rawMsg = `无法获取模型列表（${errors.join(' | ')}）`;
  throw new Error(typeof redactSecretsFn === 'function' ? redactSecretsFn(rawMsg) : rawMsg);
}
