// Deterministic therapy candidate generator for autonomous scheduled goals.
// Uses verified Profile parameters, CGM facts, trend forecast, configured AAPS
// relay status, and this Agent's own active commands to compute bounded,
// safety-checked action candidates across multiple therapy modalities.

const round = (value, step = 0.05) => Math.round(value / step) * step;
const round2 = value => Math.round(value * 100) / 100;
const round1 = value => Math.round(value * 10) / 10;

function toMgdl(value, unit) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (typeof unit === 'string' && /mmol/i.test(unit)) return value * 18;
  return value;
}

const isExpiredOperation = item => Boolean(
  item && item.status === 'failed' &&
  (item.expired === true || item.reason === 'command_expired_unfetched' || item.commandEvidence?.expired === true)
);

function detectPollChannelStatus(previous, relayData, nowMs) {
  if (relayData?.command_channel_online === false) {
    return {
      stale: true,
      reason: 'relay_reported_command_channel_offline',
      lastPollAt: typeof relayData.last_poll_at === 'string' ? relayData.last_poll_at : null,
      consecutiveExpiredCount: 0,
    };
  }
  if (!Array.isArray(previous) || !previous.length) {
    return {stale: false, reason: 'ok', consecutiveExpiredCount: 0};
  }
  const windowMs = 90 * 60000;
  const backoffMs = 20 * 60000;
  const recentTerminal = [...previous]
    .filter(item => item && ['succeeded', 'failed'].includes(item.status) && item.reason !== 'device_preflight_failed')
    .map(item => ({
      item,
      atMs: Date.parse(item.commandEvidence?.executed_at ?? item.commandEvidence?.auditAt ?? item.submittedAt ?? ''),
    }))
    .filter(entry => Number.isFinite(entry.atMs) && entry.atMs <= nowMs + 60000 && nowMs - entry.atMs <= windowMs)
    .sort((a, b) => b.atMs - a.atMs);

  let consecutiveExpiredCount = 0;
  for (const entry of recentTerminal) {
    if (isExpiredOperation(entry.item)) consecutiveExpiredCount++;
    else break;
  }
  if (consecutiveExpiredCount >= 2) {
    const latestExpiredMs = recentTerminal[0].atMs;
    const elapsedMs = Math.max(0, nowMs - latestExpiredMs);
    if (elapsedMs < backoffMs) {
      return {
        stale: true,
        reason: 'consecutive_expired_commands',
        consecutiveExpiredCount,
        backoffRemainingMinutes: round1((backoffMs - elapsedMs) / 60000),
      };
    }
    return {
      stale: false,
      reason: 'backoff_elapsed_probe_allowed',
      consecutiveExpiredCount,
    };
  }
  return {stale: false, reason: 'ok', consecutiveExpiredCount};
}

function findActiveAgentActions(previous, nowMs) {
  const active = {tempBasal: null, extendedBolus: null, tempTarget: null, recentBolusMinutesAgo: null};
  if (!Array.isArray(previous)) return active;
  // Walk chronologically so later cancellations or replacements supersede earlier ones.
  const ordered = [...previous]
    .filter(item => {
      if (!item || !['succeeded', 'accepted'].includes(item.status)) return false;
      if (item.status === 'accepted') {
        const expMs = Date.parse(item.commandEvidence?.expiresAt ?? item.commandEvidence?.expires_at ?? '');
        if (Number.isFinite(expMs) && expMs <= nowMs) return false;
      }
      return true;
    })
    .sort((a, b) => Date.parse(a.submittedAt ?? 0) - Date.parse(b.submittedAt ?? 0));
  for (const item of ordered) {
    const startMs = Date.parse(item.commandEvidence?.executed_at ?? item.commandEvidence?.auditAt ?? item.submittedAt ?? '');
    if (!Number.isFinite(startMs) || startMs > nowMs + 60000) continue;
    const elapsedMin = (nowMs - startMs) / 60000;
    const params = item.requestedParameters ?? {};
    if (item.action === 'aaps_bolus') {
      if (elapsedMin >= 0 && (active.recentBolusMinutesAgo === null || elapsedMin < active.recentBolusMinutesAgo)) {
        active.recentBolusMinutesAgo = round1(elapsedMin);
      }
    } else if (item.action === 'aaps_temp_basal_percent' || item.action === 'aaps_temp_basal_absolute') {
      const duration = Number(params.durationMinutes);
      if (Number.isFinite(duration) && elapsedMin >= 0 && elapsedMin < duration) {
        active.tempBasal = {
          action: item.action, operationId: item.operationId ?? null,
          percent: params.percent ?? null, rateUph: params.rateUph ?? null,
          durationMinutes: duration, remainingMinutes: round1(duration - elapsedMin),
          submittedAt: item.submittedAt ?? null, status: item.status,
        };
      }
    } else if (item.action === 'aaps_cancel_temp_basal') {
      active.tempBasal = null;
    } else if (item.action === 'aaps_extended_bolus') {
      const duration = Number(params.durationMinutes);
      if (Number.isFinite(duration) && elapsedMin >= 0 && elapsedMin < duration) {
        active.extendedBolus = {
          operationId: item.operationId ?? null, insulinU: params.insulinU ?? null,
          durationMinutes: duration, remainingMinutes: round1(duration - elapsedMin),
          submittedAt: item.submittedAt ?? null, status: item.status,
        };
      }
    } else if (item.action === 'aaps_cancel_extended_bolus') {
      active.extendedBolus = null;
    } else if (item.action === 'aaps_temp_target') {
      const preset = typeof params.preset === 'string' ? params.preset.toUpperCase() : null;
      if (preset === 'CANCEL') active.tempTarget = null;
      else if (preset && elapsedMin < 180) {
        active.tempTarget = {preset, operationId: item.operationId ?? null, elapsedMinutes: round1(elapsedMin), status: item.status};
      }
    }
  }
  return active;
}

export function computeTherapyCandidates({decisionFacts, pump, trendReview, previous, now = Date.now()}) {
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  const cgm = decisionFacts?.cgm;
  const profile = decisionFacts?.profile;
  const currentCgm = cgm?.current;
  if (!currentCgm || typeof currentCgm.value !== 'number' || !Number.isFinite(currentCgm.value)) {
    return {status: 'unavailable', reason: 'missing_cgm', candidates: []};
  }
  if (typeof currentCgm.ageMinutes === 'number' && currentCgm.ageMinutes > 15) {
    return {status: 'unavailable', reason: 'stale_cgm', cgmAgeMinutes: currentCgm.ageMinutes, candidates: []};
  }
  const relayOnline = pump?.status === 'succeeded' && pump?.connection !== 'offline';
  const relayData = pump?.data ?? {};
  const pumpConnected = relayData.pump_connected === true;
  const limits = relayData.safety_limits && typeof relayData.safety_limits === 'object' ? relayData.safety_limits : {};
  const safetyCaps = {
    maxSingleBolusU: typeof limits.max_single_bolus === 'number' && Number.isFinite(limits.max_single_bolus) ? Math.min(limits.max_single_bolus, 2.0) : 1.5,
    maxExtendedBolusU: typeof limits.max_single_bolus === 'number' && Number.isFinite(limits.max_single_bolus) ? Math.min(limits.max_single_bolus, 1.5) : 1.5,
    minBgForBolusMgdl: typeof limits.min_bg_for_bolus === 'number' && Number.isFinite(limits.min_bg_for_bolus) ? Math.max(limits.min_bg_for_bolus, 120) : 120,
    bolusCooldownMinutes: typeof limits.bolus_cooldown_minutes === 'number' && Number.isFinite(limits.bolus_cooldown_minutes) ? Math.max(limits.bolus_cooldown_minutes, 15) : 15,
  };

  const bg = currentCgm.value;
  const rateOf = minutes => {
    const row = (cgm?.rates ?? []).find(r => r.minutes === minutes && typeof r.rateMgdlPerMinute === 'number');
    return row ? row.rateMgdlPerMinute : null;
  };
  const rate5 = rateOf(5);
  const rate15 = rateOf(15);
  const rate30 = rateOf(30);
  const slope = rate15 ?? rate5 ?? rate30 ?? 0;

  const points = trendReview?.forecast?.status === 'available' ? trendReview.forecast.points : [];
  const p30 = points.find(p => p.minutes === 30)?.projectedMgdl ?? {};
  const proj30Continues = typeof p30.continues === 'number' ? p30.continues : null;
  const proj30Tapers = typeof p30.tapers === 'number' ? p30.tapers : null;

  const profileValues = profile?.status === 'available' ? profile.values ?? {} : {};
  const profileUnits = profile?.units ?? profileValues.target_low?.unit ?? 'mg/dL';
  const isfMgdl = toMgdl(profileValues.sens?.value, profileValues.sens?.unit ?? profileUnits);
  const targetLowMgdl = toMgdl(profileValues.target_low?.value, profileValues.target_low?.unit ?? profileUnits);
  const targetHighMgdl = toMgdl(profileValues.target_high?.value, profileValues.target_high?.unit ?? profileUnits);
  const targetMgdl = targetLowMgdl !== null && targetHighMgdl !== null
    ? round1((targetLowMgdl + targetHighMgdl) / 2)
    : targetLowMgdl ?? targetHighMgdl ?? 108;
  const scheduledBasalUph = typeof profileValues.basal?.value === 'number' ? profileValues.basal.value : null;

  const relayIob = typeof relayData.iob === 'number' && Number.isFinite(relayData.iob) ? relayData.iob : null;
  const relayCob = typeof relayData.cob === 'number' && Number.isFinite(relayData.cob) ? relayData.cob : null;
  const activeAgent = findActiveAgentActions(previous, nowMs);
  const pollChannelStatus = detectPollChannelStatus(previous, relayData, nowMs);

  const candidates = [];
  const addCandidate = (tool, parameters, category, priority, rationale, calculation = undefined) => {
    candidates.push({tool, parameters, category, priority, rationale, ...(calculation ? {calculation} : {})});
  };

  let regime = 'in_range_stable';
  const rapidDrop = (rate15 !== null && rate15 <= -1.5) || (rate5 !== null && rate5 <= -2.0);
  const moderateDrop = (rate15 !== null && rate15 <= -0.6) || (rate5 !== null && rate5 <= -0.8);
  const risingFast = (rate15 !== null && rate15 >= 1.2) || (rate5 !== null && rate5 >= 1.5);
  const risingMild = (rate15 !== null && rate15 >= 0.4) || (rate5 !== null && rate5 >= 0.5);
  const severeLowRisk = bg < 80 || (bg < 105 && rapidDrop) || (proj30Tapers !== null && proj30Tapers < 75) ||
    (proj30Continues !== null && proj30Continues < 70 && (rate5 ?? slope) < -0.5);
  const moderateLowRisk = !severeLowRisk && (bg < 95 || (bg < 120 && moderateDrop) ||
    (proj30Tapers !== null && proj30Tapers < 88));
  const highActionMgdl = Math.max(targetMgdl + 36, 144);
  const sustainedHigh = bg >= highActionMgdl && !rapidDrop && !moderateDrop;
  const risingAboveTarget = bg >= Math.max(targetMgdl + 27, 135) && (risingFast || risingMild);

  // 1. Check whether an active Agent-owned action is now opposing the trend and should be cancelled.
  if (activeAgent.tempBasal) {
    const isLowTemp = (activeAgent.tempBasal.percent !== null && activeAgent.tempBasal.percent < 100) ||
      (activeAgent.tempBasal.rateUph !== null && scheduledBasalUph !== null && activeAgent.tempBasal.rateUph < scheduledBasalUph);
    const isHighTemp = (activeAgent.tempBasal.percent !== null && activeAgent.tempBasal.percent > 100) ||
      (activeAgent.tempBasal.rateUph !== null && scheduledBasalUph !== null && activeAgent.tempBasal.rateUph > scheduledBasalUph);
    if (isLowTemp && bg >= targetMgdl + 20 && risingMild) {
      addCandidate('aaps_cancel_temp_basal', {}, 'reversal_cleanup', 1,
        `本 Agent 先前设置的低基础率（剩余 ${activeAgent.tempBasal.remainingMinutes} 分钟）与当前回升趋势相反（BG ${bg} mg/dL，斜率正向），建议取消恢复计划基础率。`);
    }
    if (isHighTemp && (bg <= targetMgdl + 35 || moderateDrop || severeLowRisk)) {
      addCandidate('aaps_cancel_temp_basal', {}, 'reversal_cleanup', 1,
        `本 Agent 先前设置的高基础率（剩余 ${activeAgent.tempBasal.remainingMinutes} 分钟）在当前回落/接近目标区间已不再需要，建议立即取消。`);
    }
  }
  if (activeAgent.extendedBolus && (severeLowRisk || moderateLowRisk || (bg < 140 && moderateDrop))) {
    addCandidate('aaps_cancel_extended_bolus', {}, 'reversal_cleanup', 1,
      `本 Agent 先前设置的方波大剂量（剩余 ${activeAgent.extendedBolus.remainingMinutes} 分钟）与当前下降/防低需求冲突，建议立即取消。`);
  }

  // 2. Regime-specific proactive multi-modal candidates.
  // Hardware/patch pumps (e.g. EOPatch2) reject startTempBasal with "Internal error" while
  // another temp basal is still running; avoid mid-flight overwrite unless remaining <= 2 min.
  const hasActiveTempBasal = Boolean(activeAgent.tempBasal && activeAgent.tempBasal.remainingMinutes > 2);
  if (severeLowRisk) {
    regime = 'hypo_or_rapid_fall_risk';
    const alreadyLowOrZero = hasActiveTempBasal &&
      ((activeAgent.tempBasal.percent !== null && activeAgent.tempBasal.percent <= 30) || activeAgent.tempBasal.rateUph === 0);
    if (!hasActiveTempBasal) {
      const durationMinutes = bg < 80 ? 60 : 30;
      addCandidate('aaps_temp_basal_percent', {percent: 0, durationMinutes}, 'basal_suspend', 1,
        `BG ${bg} mg/dL 伴下降/低血糖预警（30m 预测 tapers=${proj30Tapers ?? 'n/a'}），暂停基础率 ${durationMinutes} 分钟以减少后续胰岛素输入。`);
    } else if (!alreadyLowOrZero && !candidates.some(c => c.tool === 'aaps_cancel_temp_basal')) {
      addCandidate('aaps_cancel_temp_basal', {}, 'reversal_cleanup', 1,
        `当前仍有在途临时基础率（剩余 ${activeAgent.tempBasal.remainingMinutes} 分钟），需先取消旧临时基础率才能切换为 0% 暂停（避免泵端覆盖报错）。`);
    }
    if (activeAgent.tempTarget?.preset !== 'HYPO') {
      addCandidate('aaps_temp_target', {preset: 'HYPO'}, 'temp_target', 2,
        '同步启用 HYPO 防低血糖临时目标，保护下行区间。');
    }
  } else if (moderateLowRisk) {
    regime = 'gentle_fall_toward_low';
    const pct = bg < 90 ? 30 : 50;
    const alreadyReduced = hasActiveTempBasal && activeAgent.tempBasal.percent !== null && activeAgent.tempBasal.percent <= 60;
    if (!hasActiveTempBasal) {
      addCandidate('aaps_temp_basal_percent', {percent: pct, durationMinutes: 30}, 'basal_reduce', 1,
        `BG ${bg} mg/dL 缓降接近目标下沿，温和下调基础率至 Profile 的 ${pct}% 持续 30 分钟（不必一刀切停到 0%）。`);
    } else if (!alreadyReduced && !candidates.some(c => c.tool === 'aaps_cancel_temp_basal')) {
      addCandidate('aaps_cancel_temp_basal', {}, 'reversal_cleanup', 1,
        `当前仍有在途临时基础率（剩余 ${activeAgent.tempBasal.remainingMinutes} 分钟），需先取消旧临时基础率再按需下调（避免泵端覆盖报错）。`);
    }
    if (!activeAgent.tempTarget || !['HYPO', 'ACTIVITY'].includes(activeAgent.tempTarget.preset)) {
      addCandidate('aaps_temp_target', {preset: bg < 90 ? 'HYPO' : 'ACTIVITY'}, 'temp_target', 2,
        `启用 ${bg < 90 ? 'HYPO' : 'ACTIVITY'} 临时目标以缓冲下行。`);
    }
  } else if (sustainedHigh || risingAboveTarget) {
    regime = risingFast ? 'hyperglycemia_rising' : 'hyperglycemia_sustained';
    const excessMgdl = Math.max(0, bg - targetMgdl);
    const effectiveIob = Math.max(0, relayIob ?? 0);
    const rawCorrectionU = isfMgdl && isfMgdl > 0 ? excessMgdl / isfMgdl : null;
    const netNeedU = rawCorrectionU !== null ? Math.max(0, rawCorrectionU - effectiveIob) : null;
    const conservativeFraction = (bg >= 180 || risingFast) ? 0.7 : 0.55;
    const cooldownActive = activeAgent.recentBolusMinutesAgo !== null &&
      activeAgent.recentBolusMinutesAgo < safetyCaps.bolusCooldownMinutes;
    const bolusAllowed = relayOnline && pumpConnected && bg >= safetyCaps.minBgForBolusMgdl && !cooldownActive;

    // Candidate A: Conservative micro/correction bolus
    if (bolusAllowed && netNeedU !== null && netNeedU >= 0.15) {
      const dose = round2(Math.min(safetyCaps.maxSingleBolusU, Math.max(0.1, round(netNeedU * conservativeFraction, 0.05))));
      if (dose >= 0.1) {
        addCandidate('aaps_bolus', {insulinU: dose}, 'correction_bolus', risingFast || bg >= 200 ? 1 : 2,
          `BG ${bg} mg/dL（高于目标 ${targetMgdl} mg/dL，ISF=${round1(isfMgdl)} mg/dL/U），中转站 IOB=${round2(relayIob)} U 低于上限，可提交保守校正微剂量 ${dose} U。`,
          {excessMgdl: round1(excessMgdl), isfMgdlPerU: round1(isfMgdl), rawCorrectionU: round2(rawCorrectionU),
            relayIobU: round2(relayIob), netNeedU: round2(netNeedU), conservativeFraction, boundedDoseU: dose});
      }
    }

    // Candidate B: Extended (square-wave) bolus for sustained plateau or gentle rise
    if (bolusAllowed && !activeAgent.extendedBolus && netNeedU !== null && netNeedU >= 0.25) {
      const extDose = round2(Math.min(safetyCaps.maxExtendedBolusU, Math.max(0.2, round(netNeedU * 0.55, 0.05))));
      const extDuration = bg >= 200 ? 60 : 90;
      addCandidate('aaps_extended_bolus', {insulinU: extDose, durationMinutes: extDuration}, 'extended_bolus',
        !risingFast && bg >= 175 ? 1 : 2,
        `持续偏高/平台期（BG ${bg} mg/dL）适合用 ${extDose} U / ${extDuration} 分钟方波平滑纠偏，比一次性推注更不易造成后期低血糖，且趋势转跌时可随时 EXTENDED CANCEL。`,
        {netNeedU: round2(netNeedU), extendedDoseU: extDose, durationMinutes: extDuration});
    }

    // Candidate C: Elevated temp basal percent (only when no Agent temp basal is already in-flight)
    const targetPct = bg >= 210 || risingFast ? 180 : bg >= 180 ? 150 : 130;
    const durationMinutes = bg >= 195 ? 60 : 30;
    if (!hasActiveTempBasal) {
      addCandidate('aaps_temp_basal_percent', {percent: targetPct, durationMinutes}, 'basal_increase',
        bolusAllowed && netNeedU !== null && netNeedU >= 0.2 ? 2 : 1,
        `上调临时基础率至 Profile 计划值的 ${targetPct}% 持续 ${durationMinutes} 分钟，温和压制持续高血糖/上行趋势${scheduledBasalUph !== null ? `（Profile 计划段 ${scheduledBasalUph} U/h）` : ''}。`,
        {scheduledBasalUph, targetPercent: targetPct, durationMinutes});
    }

    // Candidate D: Temporary meal/lower target
    if (activeAgent.tempTarget?.preset !== 'MEAL' && (risingFast || bg >= 170)) {
      addCandidate('aaps_temp_target', {preset: 'MEAL'}, 'temp_target', 3,
        '可启用 MEAL 临时目标以收紧目标区间，配合高血糖或餐后上升期管理。');
    }
  } else {
    regime = 'in_range_stable';
    if (activeAgent.tempTarget && activeAgent.tempTarget.preset !== 'CANCEL' &&
        bg >= 95 && bg <= 155 && Math.abs(slope) < 0.6) {
      addCandidate('aaps_temp_target', {preset: 'CANCEL'}, 'reversal_cleanup', 1,
        `血糖已回到平稳区间（${bg} mg/dL），建议取消先前的 ${activeAgent.tempTarget.preset} 临时目标以恢复常规目标。`);
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  const pollBlocked = pollChannelStatus.stale === true;
  const finalCandidates = pollBlocked ? [] : candidates;
  return {
    status: 'available',
    regime,
    controlOwnership: 'primary_controller_for_configured_device',
    deviceReadyForWrite: relayOnline && pumpConnected && !pollBlocked,
    pollChannelStatus,
    inputs: {
      bgMgdl: bg, cgmAgeMinutes: currentCgm.ageMinutes ?? null,
      ratesMgdlPerMin: {m5: rate5, m15: rate15, m30: rate30},
      projected30mMgdl: {continues: proj30Continues, tapers: proj30Tapers},
      relayConnection: pump?.connection ?? 'unknown', pumpConnected,
      relayIobU: relayIob, relayCobG: relayCob,
      profileTargetMgdl: targetMgdl, profileIsfMgdlPerU: isfMgdl ? round1(isfMgdl) : null,
      profileScheduledBasalUph: scheduledBasalUph,
    },
    safetyCaps,
    activeAgentActions: activeAgent,
    candidates: finalCandidates,
    note: pollBlocked
      ? '手机端指令轮询通道疑似中断（近期连续多条指令超时未被拉取或中转站报告指令通道离线），本轮暂停生成新写入候选；请提示用户检查手机端 AAPS 轮询并继续观察血糖，待冷却窗口过后或设备恢复拉取自动解锁。'
      : 'Deterministic bounded candidates computed from verified Profile, CGM, and configured relay status. External Nightscout loop records do not represent active control on the configured device. Select at most one primary insulin action per cycle (may pair with temp_target if appropriate) and verify safety before submission.',
  };
}
