const MUTE_KEY = 'sweet-alarm-muted';

function playGentleChime() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const notes = [[523.25, 0, 0.14], [659.25, 0.16, 0.18]];
    for (const [freq, offset, dur] of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + offset);
      gain.gain.setValueAtTime(0.001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.08, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + offset + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + dur + 0.02);
    }
    setTimeout(() => { ctx.close().catch(() => {}); }, 900);
  } catch {}
}

export function createAlarmController({bannerEl, onAck, onAckAll}) {
  // Default silent unless user explicitly enabled sound (prevents intrusive unexpected audio alarms)
  let muted = true;
  try { muted = localStorage.getItem(MUTE_KEY) !== '0'; } catch {}
  const seenWorkspaces = new Set();
  const notifiedIds = new Set();
  let currentWorkspaceId = null;
  let currentAlarms = [];
  let soundAllowed = false;

  function setMuted(next) {
    muted = Boolean(next);
    try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); } catch {}
    render();
  }

  function render() {
    if (!bannerEl) return;
    if (!currentAlarms.length) {
      bannerEl.hidden = true;
      bannerEl.replaceChildren();
      return;
    }
    const top = currentAlarms[0];
    bannerEl.hidden = false;
    bannerEl.dataset.severity = top.severity || 'high';
    const timeStr = new Date(top.at).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
    const body = document.createElement('div');
    body.className = 'alarm-banner-body';
    const head = document.createElement('strong');
    head.textContent = (top.severity === 'critical' ? '🚨 ' : '⚠️ ') + top.title + (currentAlarms.length > 1 ? `（共 ${currentAlarms.length} 条）` : '');
    const msg = document.createElement('span');
    msg.textContent = [top.actionRequired || top.message, timeStr].filter(Boolean).join(' · ');
    body.append(head, msg);

    const actions = document.createElement('div');
    actions.className = 'alarm-banner-actions';
    const ackBtn = document.createElement('button');
    ackBtn.type = 'button';
    ackBtn.className = 'btn-chip alarm-ack-btn';
    ackBtn.textContent = currentAlarms.length > 1 ? '全部忽略' : '知道了';
    ackBtn.onclick = async () => {
      ackBtn.disabled = true;
      try {
        if (currentAlarms.length > 1 && onAckAll) {
          await onAckAll(currentWorkspaceId);
          currentAlarms = [];
        } else {
          await onAck(currentWorkspaceId, top.id);
          currentAlarms = currentAlarms.filter(a => a.id !== top.id);
        }
        render();
      } catch {
        ackBtn.disabled = false;
      }
    };
    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'btn-chip';
    muteBtn.textContent = muted ? '已静音' : '静音';
    muteBtn.onclick = () => setMuted(!muted);
    actions.append(ackBtn, muteBtn);

    bannerEl.replaceChildren(body, actions);
  }

  return {
    update(workspaceId, alarms = [], allowSound = false) {
      currentWorkspaceId = workspaceId;
      soundAllowed = allowSound === true;
      currentAlarms = Array.isArray(alarms) ? alarms.filter(a => a && !a.ackAt) : [];
      const firstLoadForWs = !seenWorkspaces.has(workspaceId);
      seenWorkspaces.add(workspaceId);
      for (const alarm of currentAlarms) {
        if (!notifiedIds.has(alarm.id)) {
          notifiedIds.add(alarm.id);
          // Never chime on initial page load or for alarms older than 5 minutes
          const isBrandNew = !firstLoadForWs && (Date.now() - alarm.at < 5 * 60_000);
          if (isBrandNew && !muted && soundAllowed && alarm.severity === 'critical') {
            playGentleChime();
          }
        }
      }
      render();
    },
    clear() {
      currentAlarms = [];
      render();
    },
    async requestNotificationPermission() {
      if (typeof Notification === 'undefined') return 'unsupported';
      return Notification.requestPermission();
    },
    isMuted: () => muted,
    setMuted,
  };
}
