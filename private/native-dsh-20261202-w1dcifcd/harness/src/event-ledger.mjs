/**
 * Canonical Event Ledger & Reconciliation Core (isomorphic: Node backend + Browser UI).
 *
 * Single source of truth for:
 *  1. Cleaning food labels & merging/deduplicating carb records across Nightscout, workspace-meals,
 *     custom events, and simulator candidate scenarios.
 *  2. 1-to-1 reconciliation between Relay/Agent actions and physical-pump Nightscout deliveries
 *     (accounting for 1.5-7 min physical infusion upload lag and 180s relay callback timeouts).
 *  3. Supplementing Nightscout insulin streams with verified extended boluses omitted by Nightscout.
 */

const MINUTE = 60_000;

export function cleanFoodLabel(raw) {
  return String(raw ?? '')
    .replace(/[（(]\s*\d+(?:\.\d+)?\s*(?:g|克)\s*碳水\s*[）)]/gi, '')
    .trim();
}

function normalizeCarbRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number.isFinite(raw.at)
    ? raw.at
    : Date.parse(raw.eatenAt || raw.uploadedAt || raw.created_at || '');
  const carbsG = Math.max(0, Number(raw.carbsG ?? raw.carbs) || 0);
  const fatG = Math.max(0, Number(raw.fatG ?? raw.fat) || 0);
  const proteinG = Math.max(0, Number(raw.proteinG ?? raw.protein) || 0);
  if (!Number.isFinite(at) || (carbsG <= 0 && fatG <= 0 && proteinG <= 0)) return null;
  const food = typeof raw.food === 'string' && raw.food.trim() ? raw.food.trim() : undefined;
  const notes = typeof raw.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined;
  const absorptionType = typeof raw.absorptionType === 'string' && raw.absorptionType.trim()
    ? raw.absorptionType.trim().toLowerCase()
    : undefined;
  return {
    ...raw,
    at,
    carbsG,
    ...(fatG > 0 ? {fatG} : {}),
    ...(proteinG > 0 ? {proteinG} : {}),
    ...(food ? {food} : {}),
    ...(notes ? {notes} : {}),
    ...(absorptionType ? {absorptionType} : {}),
  };
}

/**
 * Canonical carb merger & deduplicator.
 * Deduplicates entries within `windowMinutes` (default ±5 min) and ±max(3g, 15%),
 * enriching existing records with richer metadata (`food`, `absorptionType`, `fatG`, `proteinG`, `customId`)
 * instead of discarding metadata or double-counting the same meal.
 */
export function mergeCarbSources(primary = [], secondary = [], {
  cutoffMs = -Infinity,
  maxAtMs = Infinity,
  windowMinutes = 5,
} = {}) {
  const windowMs = Math.max(1, windowMinutes) * MINUTE;
  const merged = [];

  const upsert = raw => {
    const rec = normalizeCarbRecord(raw);
    if (!rec || rec.at < cutoffMs || rec.at > maxAtMs) return;
    const tol = Math.max(3, rec.carbsG * 0.15);
    const existing = merged.find(c =>
      Math.abs(c.at - rec.at) <= windowMs &&
      Math.abs((c.carbsG ?? 0) - rec.carbsG) <= tol,
    );
    if (existing) {
      if (!existing.food && rec.food) existing.food = rec.food;
      if (!existing.notes && rec.notes) existing.notes = rec.notes;
      if (!existing.absorptionType && rec.absorptionType) existing.absorptionType = rec.absorptionType;
      if (!(Number(existing.fatG) > 0) && Number(rec.fatG) > 0) existing.fatG = rec.fatG;
      if (!(Number(existing.proteinG) > 0) && Number(rec.proteinG) > 0) existing.proteinG = rec.proteinG;
      if (!existing.customId && rec.customId) existing.customId = rec.customId;
    } else {
      merged.push(rec);
    }
  };

  for (const item of Array.isArray(primary) ? primary : []) upsert(item);
  for (const item of Array.isArray(secondary) ? secondary : []) upsert(item);
  return merged.sort((a, b) => a.at - b.at);
}

/**
 * Canonical 1-to-1 reconciliation between Relay/Agent actions and physical-pump Nightscout deliveries.
 * - Boluses: Nightscout records upload AFTER physical infusion finishes (typically +1.5 to +7 min
 *   on Equil / EOPatch 2 / Medtronic), so we match `[action.at - 1m, action.at + 9m]` within ±max(0.05U, 5%).
 * - Any matched action previously marked `failed` (180s relay callback timeout), `pending`, `accepted`,
 *   or `unverified` is upgraded to `status: 'succeeded'` with `reconciledViaNightscout: true` and `deliveredAt`.
 * - Temp basals: matched 1-to-1 within `[action.at - 1m, action.at + 3m]`.
 */
export function reconcileActionAndPumpEvents(events = [], {
  bolusWindowBeforeMs = 60_000,
  bolusWindowAfterMs = 9 * MINUTE,
  basalWindowBeforeMs = 60_000,
  basalWindowAfterMs = 3 * MINUTE,
} = {}) {
  const cloned = (Array.isArray(events) ? events : []).map(r => ({...r}));
  const actionIndices = [];
  const byOpId = new Map();
  for (let i = 0; i < cloned.length; i++) {
    const r = cloned[i];
    if (r?.kind !== 'action') continue;
    actionIndices.push(i);
    if (r.operationId) byOpId.set(r.operationId, i);
  }
  const claimedActions = new Set();
  const dropIndices = new Set();

  const markReconciled = (actionIdx, pumpRow) => {
    claimedActions.add(actionIdx);
    const a = cloned[actionIdx];
    if (a && a.status !== 'succeeded') {
      cloned[actionIdx] = {
        ...a,
        status: 'succeeded',
        reconciledViaNightscout: true,
        deliveredAt: pumpRow.at,
      };
    } else if (a && !a.deliveredAt) {
      cloned[actionIdx] = {...a, deliveredAt: pumpRow.at};
    }
  };

  for (let i = 0; i < cloned.length; i++) {
    const row = cloned[i];
    if (row?.kind !== 'insulin' && row?.kind !== 'basal') continue;

    if (row.operationId && byOpId.has(row.operationId)) {
      const aIdx = byOpId.get(row.operationId);
      if (!claimedActions.has(aIdx)) {
        markReconciled(aIdx, row);
        dropIndices.add(i);
        continue;
      }
    }

    if (row.kind === 'insulin') {
      const rowU = Number(row.insulinU);
      let bestIdx = -1;
      let bestDist = Infinity;
      for (const aIdx of actionIndices) {
        if (claimedActions.has(aIdx)) continue;
        const a = cloned[aIdx];
        if (a.tool !== 'aaps_bolus' && a.tool !== 'aaps_extended_bolus') continue;
        const aU = Number(a.parameters?.insulinU);
        if (!Number.isFinite(aU) || !Number.isFinite(rowU)) continue;
        const tolU = Math.max(0.05, aU * 0.05);
        if (Math.abs(aU - rowU) > tolU) continue;
        const deltaMs = row.at - a.at;
        if (deltaMs < -bolusWindowBeforeMs || deltaMs > bolusWindowAfterMs) continue;
        const dist = Math.abs(deltaMs);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = aIdx;
        }
      }
      if (bestIdx >= 0) {
        markReconciled(bestIdx, row);
        dropIndices.add(i);
      }
    } else if (row.kind === 'basal') {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (const aIdx of actionIndices) {
        if (claimedActions.has(aIdx)) continue;
        const a = cloned[aIdx];
        if (a.tool !== 'aaps_temp_basal_absolute' && a.tool !== 'aaps_temp_basal_percent' && a.tool !== 'aaps_cancel_temp_basal') continue;
        const deltaMs = row.at - a.at;
        if (deltaMs < -basalWindowBeforeMs || deltaMs > basalWindowAfterMs) continue;
        const dist = Math.abs(deltaMs);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = aIdx;
        }
      }
      if (bestIdx >= 0) {
        markReconciled(bestIdx, row);
        dropIndices.add(i);
      }
    }
  }

  return cloned.filter((_, idx) => !dropIndices.has(idx));
}

/**
 * Supplements Nightscout insulin rows with verified extended-bolus actions that Nightscout omits
 * (e.g. AAPS/Equil extended boluses uploaded only as temp basals or missing `insulin` fields).
 */
export function mergeMissingExtendedBoluses(nsBoluses = [], actions = []) {
  const base = Array.isArray(nsBoluses) ? nsBoluses.slice() : [];
  for (const a of Array.isArray(actions) ? actions : []) {
    if (a?.tool !== 'aaps_extended_bolus' || a.status === 'failed') continue;
    const u = Number(a.parameters?.insulinU);
    const dur = Number(a.parameters?.durationMinutes) || 60;
    if (!Number.isFinite(a.at) || !Number.isFinite(u) || u <= 0) continue;
    const exists = base.some(b =>
      b.at >= a.at - 2 * MINUTE && b.at <= a.at + 9 * MINUTE &&
      Math.abs((Number(b.insulinU) || 0) - u) <= Math.max(0.1, u * 0.08),
    );
    if (!exists) {
      base.push({
        at: a.at,
        insulinU: u,
        duration: dur,
        type: 'Combo Bolus',
        isExtended: true,
        actor: a.source === 'manual' ? 'manual' : 'agent',
      });
    }
  }
  return base.sort((a, b) => a.at - b.at);
}

/**
 * Matches a deduplicated bolus history row back to its corresponding impact event curve.
 */
export function matchBolusRowToImpactEvent(row, impactEvents = []) {
  if (!row || !Array.isArray(impactEvents) || !impactEvents.length) return null;
  const anchorAt = row.deliveredAt ?? row.at;
  const tolU = Math.max(0.08, (Number(row.insulinU) || 0) * 0.06);
  return impactEvents.find(e =>
    e?.kind === 'bolus' &&
    Math.abs((Number(e.insulinU) || 0) - (Number(row.insulinU) || 0)) <= tolU &&
    (Math.abs(e.at - anchorAt) <= 3 * MINUTE || (e.at >= row.at - 2 * MINUTE && e.at <= row.at + 9 * MINUTE)),
  ) ?? null;
}
