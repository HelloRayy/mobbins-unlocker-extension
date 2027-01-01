const BRIDGE_WS_URL = 'ws://127.0.0.1:41999';
const KEEP_ALIVE_ALARM = 'mobbin-mcp-keepalive';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SCREEN_CACHE_TTL_MS = 30 * 60 * 1000;
const APP_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CONCURRENCY = 4;

const screenInfoCache = new Map();
const screenInfoInflight = new Map();
const appScreensCache = new Map();

let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;

function scheduleReconnect(delayMs = 3000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delayMs);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    }
  }, 20000);
}

function connectBridge() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    ws = new WebSocket(BRIDGE_WS_URL);
  } catch (_) {
    scheduleReconnect(5000);
    return;
  }

  ws.addEventListener('open', () => {
    startHeartbeat();
    ws.send(JSON.stringify({ type: 'hello', client: 'mobbin-unlocker-extension', version: '0.3.0' }));
  });

  ws.addEventListener('message', async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    if (!msg || msg.type !== 'request' || !msg.id) return;

    try {
      const result = await handleRpc(msg.method, msg.params || {});
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
      }
    } catch (err) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: false,
            error: err && err.message ? err.message : String(err)
          })
        );
      }
    }
  });

  ws.addEventListener('close', () => {
    stopHeartbeat();
    ws = null;
    scheduleReconnect(3000);
  });

  ws.addEventListener('error', () => {
    stopHeartbeat();
    try {
      if (ws) ws.close();
    } catch (_) {}
    ws = null;
    scheduleReconnect(5000);
  });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 1 });
  connectBridge();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 1 });
  connectBridge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEP_ALIVE_ALARM) {
    connectBridge();
  }
});

connectBridge();

async function mobbinApi(path, body) {
  for (let attempt = 0; ; attempt++) {
    let res;
    let json = null;
    try {
      res = await fetch(`https://mobbin.com${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      try {
        json = await res.json();
      } catch (_) {}
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      throw err;
    }
    const msg = (json && json.error && json.error.message) || `HTTP ${res.status}`;
    if (res.ok && !(json && json.error)) return json ? json.value : null;
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      continue;
    }
    throw new Error(msg);
  }
}

function pickUrl(sources, mode) {
  if (!sources) return null;
  const srcs = sources.srcSet || [];
  if (!srcs.length) return sources.src || null;
  const order =
    mode === 'thumb'
      ? ['360w', '720w', '1920w']
      : mode === 'mid'
        ? ['720w', '360w', '1920w']
        : ['1920w', '720w', '360w'];
  for (const desc of order) {
    const hit = srcs.find((x) => x.descriptor === desc);
    if (hit && hit.url) return hit.url;
  }
  return srcs[srcs.length - 1].url || sources.src || null;
}

function extractScreenTags(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const out = [];
  const add = (v) => {
    if (!v) return;
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
    else if (typeof v === 'object') {
      const label = v.name || v.title || v.label || v.patternName || v.elementName;
      if (typeof label === 'string' && label.trim()) out.push(label.trim());
    }
  };
  [obj.screenPatterns, obj.uiElements, obj.tags, obj.patterns, obj.elements].forEach((arr) => {
    if (Array.isArray(arr)) arr.forEach(add);
  });
  add(obj.flowName || obj.title || obj.label || obj.pagePattern);
  return Array.from(new Set(out));
}

function parseAppInput(input) {
  if (!input) throw new Error('appUrl or appId is required');
  if (UUID_RE.test(input) && !input.includes('/')) {
    return { appId: input.match(UUID_RE)[0], versionId: null };
  }
  let pathname = input;
  try {
    pathname = new URL(input).pathname;
  } catch (_) {}
  const m = pathname.match(/\/apps\/([^/]+)(?:\/([0-9a-f-]{36}))?/i);
  if (!m) {
    const rawId = input.match(UUID_RE);
    if (rawId) return { appId: rawId[0], versionId: null };
    throw new Error('Invalid Mobbin app URL or appId');
  }
  const slug = decodeURIComponent(m[1]);
  const versionId = m[2] || null;
  const idMatch = slug.match(UUID_RE);
  if (!idMatch) throw new Error('Could not extract appId from URL');
  return { appId: idMatch[0], versionId };
}

function extractRscChunksFromHtml(html) {
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,([\s\S]*?)\]\)/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    try {
      parts.push(JSON.parse(match[1]));
    } catch (_) {}
  }
  return parts.join('');
}

function extractAppsFromRsc(rscText, limit = 15) {
  const apps = [];
  const seen = new Set();
  const marker = '"appName":';
  let idx = 0;
  while ((idx = rscText.indexOf(marker, idx)) !== -1 && apps.length < limit) {
    const start = rscText.lastIndexOf('{', idx);
    if (start !== -1) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let i = start; i < Math.min(rscText.length, start + 8000); i++) {
        const c = rscText[i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
        } else if (c === '"') {
          inStr = true;
        } else if (c === '{') {
          depth += 1;
        } else if (c === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end !== -1) {
        try {
          const obj = JSON.parse(rscText.slice(start, end));
          const appId = obj.id || obj.appId;
          const appName = obj.appName || obj.name;
          if (appId && appName && UUID_RE.test(appId) && !seen.has(appId)) {
            seen.add(appId);
            const platform = obj.platform || 'ios';
            const versionId = obj.appVersionId || obj.latestAppVersionId || null;
            const slugBase = String(appName)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '');
            const url = versionId
              ? `https://mobbin.com/apps/${slugBase}-${platform.toLowerCase()}-${appId}/${versionId}/screens`
              : `https://mobbin.com/apps/${slugBase}-${platform.toLowerCase()}-${appId}`;
            apps.push({
              appId,
              versionId,
              appName,
              platform,
              tagline: obj.appTagline || obj.tagline || '',
              category: obj.appCategory || obj.category || '',
              url
            });
          }
        } catch (_) {}
      }
    }
    idx += marker.length;
  }
  return apps;
}

async function fetchImageBase64(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Image fetch failed: HTTP ${res.status}`);
  const contentType = res.headers.get('content-type') || 'image/png';
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return { base64: btoa(binary), mimeType: contentType.split(';')[0].trim() };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function getAppScreensCached(appId) {
  const hit = appScreensCache.get(appId);
  if (hit && Date.now() - hit.ts < APP_CACHE_TTL_MS) {
    return hit.value;
  }
  const value = await mobbinApi('/api/app/fetch-app-versions-screens', { appId });
  appScreensCache.set(appId, { ts: Date.now(), value });
  return value;
}

async function getScreenInfoCached(screenId) {
  const hit = screenInfoCache.get(screenId);
  if (hit && Date.now() - hit.ts < SCREEN_CACHE_TTL_MS) {
    return hit.data;
  }
  if (screenInfoInflight.has(screenId)) {
    return screenInfoInflight.get(screenId);
  }
  const promise = mobbinApi('/api/screen/fetch-screen-info', { screenId })
    .then((value) => {
      const sources = value && value.screenCdnImgSources;
      const data = {
        screenId,
        tags: extractScreenTags(value),
        urls: {
          thumb: pickUrl(sources, 'thumb'),
          mid: pickUrl(sources, 'mid'),
          full: pickUrl(sources, 'full')
        }
      };
      screenInfoCache.set(screenId, { ts: Date.now(), data });
      screenInfoInflight.delete(screenId);
      return data;
    })
    .catch((err) => {
      screenInfoInflight.delete(screenId);
      throw err;
    });
  screenInfoInflight.set(screenId, promise);
  return promise;
}

async function handleRpc(method, params) {
  switch (method) {
    case 'status': {
      const res = await fetch('https://mobbin.com/browse/web', {
        credentials: 'include',
        redirect: 'manual'
      });
      return {
        connected: true,
        mobbinReachable: res.status < 400,
        status: res.status
      };
    }

    case 'search_apps': {
      const query = String(params.query || '').trim();
      const platform = String(params.platform || 'ios').toLowerCase();
      const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 30);
      if (!query) throw new Error('query is required');

      const candidates = [
        `https://mobbin.com/search?q=${encodeURIComponent(query)}&platform=${encodeURIComponent(platform)}`,
        `https://mobbin.com/browse/${encodeURIComponent(platform)}?q=${encodeURIComponent(query)}`,
        `https://mobbin.com/browse/${encodeURIComponent(platform)}`
      ];

      let lastStatus = 404;
      for (const searchUrl of candidates) {
        const res = await fetch(searchUrl, { credentials: 'include' });
        lastStatus = res.status;
        if (!res.ok) continue;
        const html = await res.text();
        const rsc = extractRscChunksFromHtml(html);
        const apps = extractAppsFromRsc(rsc, limit);
        if (apps.length) {
          return { query, platform, source: searchUrl, count: apps.length, apps };
        }
      }
      throw new Error(`Search failed: HTTP ${lastStatus} (no apps extracted)`);
    }

    case 'get_app_screens': {
      const { appId, versionId } = parseAppInput(params.appUrl || params.appId);
      const offset = Math.max(Number(params.offset) || 0, 0);
      const limit = Math.min(Math.max(Number(params.limit) || 50, 1), 200);

      const value = await getAppScreensCached(appId);
      const versions = (value && value.appVersions) || [];
      const version = (versionId && versions.find((v) => v.id === versionId)) || versions[0];
      if (!version) throw new Error('App version not found');

      const allScreens = version.appScreens || [];
      const sliced = allScreens.slice(offset, offset + limit).map((s, idx) => ({
        index: offset + idx + 1,
        screenId: s.id,
        label: s.label || s.title || null,
        tags: extractScreenTags(s)
      }));

      return {
        appId,
        versionId: version.id,
        appName: (value && value.appName) || 'App',
        platform: (value && value.platform) || '',
        totalScreens: allScreens.length,
        offset,
        limit,
        screens: sliced
      };
    }

    case 'get_screen_images': {
      const screenIds = Array.isArray(params.screenIds) ? params.screenIds.slice(0, 10) : [];
      if (!screenIds.length) throw new Error('screenIds array is required (max 10)');
      const includeImage = Boolean(params.includeImage);
      const resolution = params.resolution === 'full' ? 'full' : params.resolution === 'thumb' ? 'thumb' : 'mid';
      const inlineLimit = 4;

      const results = await mapWithConcurrency(screenIds, MAX_CONCURRENCY, async (screenId, idx) => {
        const info = await getScreenInfoCached(screenId);
        const item = {
          screenId: info.screenId,
          tags: info.tags,
          urls: info.urls
        };
        if (includeImage && idx < inlineLimit && info.urls[resolution]) {
          item.image = await fetchImageBase64(info.urls[resolution]);
        }
        return item;
      });

      return { count: results.length, screens: results };
    }

    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}
