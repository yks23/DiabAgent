const DEVICE_CACHE_PREFIX = 'sweet-dev-v1:';
const DEVICE_CACHE_TTL_MS = 30 * 60_000;
const DEVICE_CACHE_MAX_ENTRIES = 6;

export function deviceDataFingerprint(data) {
  if (data == null) return '';
  if (typeof data !== 'object') return `p:${typeof data}:${String(data)}`;
  const pts = data.trend?.points;
  const lastPt = Array.isArray(pts) ? pts.at(-1) : null;
  const ins = data.trend?.insulin;
  const bas = data.trend?.basal;
  return JSON.stringify([
    data.glucoseStatus ?? null,
    data.trend?.endAt ?? null,
    Array.isArray(pts) ? pts.length : 0,
    lastPt?.at ?? null,
    lastPt?.mmolL ?? null,
    Array.isArray(ins) ? ins.length : 0,
    Array.isArray(ins) ? ins.at(-1)?.at ?? null : null,
    Array.isArray(bas) ? bas.length : 0,
    Array.isArray(bas) ? bas.at(-1)?.at ?? null : null,
    data.trend?.glucoseScore?.score ?? null,
    data.agentDose?.bolusU ?? null,
    data.agentDose?.extendedU ?? null,
    data.agentDose?.basalChanges ?? null,
    data.agentDose?.pending ?? null,
    data.estimates?.iob?.value ?? null,
    data.estimates?.cob?.value ?? null,
    data.basal?.reportedUph ?? null,
    data.basal?.reportedAt ?? null,
    data.deviceBehavior?.summary ?? null,
    data.equipment?.loop?.mode ?? null,
    data.equipment?.pump?.connected ?? null,
    Array.isArray(data.trend?.carbs) ? data.trend.carbs.length : 0,
    Array.isArray(data.trend?.customEvents) ? data.trend.customEvents.map(e => `${e.id}:${e.inferred ? 'i' : 'c'}`).join(',') : '',
    data.predictionModel?.updatedAt ?? null,
    data.predictionModel?.isfMultiplier ?? null,
    data.predictionModel?.crMultiplier ?? null,
    data.predictionModel?.basalDriftMmolPerHour ?? null,
    Array.isArray(data.trend?.priorDays?.yesterday) ? data.trend.priorDays.yesterday.length : 0,
    Array.isArray(data.trend?.priorDays?.dayBefore) ? data.trend.priorDays.dayBefore.length : 0,
    data.patchLifecycle?.status ?? null,
    data.patchLifecycle?.remainingHours ?? null,
    data.dataSourceIntegrity?.selectedNightscoutDevice ?? null,
    data.dataSourceIntegrity?.filteredVirtualTreatmentsCount ?? null,
  ]);
}

function readStoredDevice(route) {
  if (typeof localStorage === 'undefined' || !route) return null;
  try {
    const raw = localStorage.getItem(DEVICE_CACHE_PREFIX + route);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.data || !Number.isFinite(parsed.at) || Date.now() - parsed.at > DEVICE_CACHE_TTL_MS) {
      localStorage.removeItem(DEVICE_CACHE_PREFIX + route);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredDevice(route, data, at) {
  if (typeof localStorage === 'undefined' || !route || !data) return;
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(DEVICE_CACHE_PREFIX)) keys.push(k);
    }
    if (keys.length >= DEVICE_CACHE_MAX_ENTRIES && !localStorage.getItem(DEVICE_CACHE_PREFIX + route)) {
      localStorage.removeItem(keys[0]);
    }
    localStorage.setItem(DEVICE_CACHE_PREFIX + route, JSON.stringify({at, data}));
  } catch {}
}

export function watchWorkspaceDevice({read, render, fail, busy}) {
  let route, request, timer, visible = false, updatedAt;
  let renderedRoute = null;
  let renderedFingerprint = '';
  const memoryCache = new Map();

  function getCached(targetRoute) {
    if (!targetRoute) return null;
    const mem = memoryCache.get(targetRoute);
    if (mem && Date.now() - mem.at <= DEVICE_CACHE_TTL_MS) return mem;
    const stored = readStoredDevice(targetRoute);
    if (stored) {
      const entry = {data: stored.data, at: stored.at, fingerprint: deviceDataFingerprint(stored.data)};
      memoryCache.set(targetRoute, entry);
      return entry;
    }
    return null;
  }

  function schedule() {
    clearTimeout(timer);
    if (!visible || !route || request) return;
    const wait = updatedAt === undefined ? 0 : updatedAt + 30_000 - Date.now();
    if (wait > 0) timer = setTimeout(schedule, wait);
    else void refresh(false);
  }

  async function refresh(force = false) {
    if (!visible || !route) return;
    if (request) {
      if (!force) return;
      request.abort();
      request = undefined;
    }
    clearTimeout(timer);
    const activeRoute = route;
    const current = new AbortController();
    request = current;
    const hasCached = Boolean(getCached(activeRoute));
    busy(true, {hasCached, force});
    let succeeded = false;
    try {
      const result = await read(activeRoute, current.signal, {fresh: force});
      if (request === current && route === activeRoute) {
        const now = Date.now();
        const fp = deviceDataFingerprint(result);
        if (force || renderedRoute !== activeRoute || renderedFingerprint !== fp) {
          render(result, {fromCache: false});
          renderedRoute = activeRoute;
          renderedFingerprint = fp;
        }
        memoryCache.set(activeRoute, {data: result, at: now, fingerprint: fp});
        writeStoredDevice(activeRoute, result, now);
        succeeded = true;
      }
    } catch (error) {
      if (request === current && error?.name !== 'AbortError') {
        fail(error, {hasCached: renderedRoute === activeRoute});
      }
    } finally {
      if (request === current) {
        request = undefined;
        updatedAt = Date.now();
        busy(false, {hasCached: renderedRoute === activeRoute, succeeded});
        schedule();
      }
    }
  }

  return {
    peek(targetRoute = route) {
      return getCached(targetRoute)?.data ?? null;
    },
    markRendered(targetRoute, data) {
      renderedRoute = targetRoute ?? null;
      renderedFingerprint = data ? deviceDataFingerprint(data) : '';
    },
    invalidate(targetRoute = route) {
      if (targetRoute) {
        memoryCache.delete(targetRoute);
        try { if (typeof localStorage !== 'undefined') localStorage.removeItem(DEVICE_CACHE_PREFIX + targetRoute); } catch {}
      }
      updatedAt = undefined;
    },
    select(next) {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
      updatedAt = undefined;
      route = next;
      if (renderedRoute !== next) {
        renderedRoute = null;
        renderedFingerprint = '';
      }
    },
    setVisible(show) { visible = show; schedule(); },
    refresh,
  };
}
