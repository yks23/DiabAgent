// Enhances assistant markdown messages into scannable clinical cards:
// 1. Extracts high-signal summary chips (action status, BG, IOB, next check, carbs)
// 2. Elevates lead takeaway paragraph & "action required / caution" callout paragraphs
// 3. Softens internal 8-hex job IDs and highlights key numeric readings

const ACTION_DONE_RE = /(?:已下发|已执行|已追加|已打|已补打|已记录|已录入|已设置临时基础率|已调整基础率|已设临时目标|已发告警|大剂量\s*\d)/;
const NO_ACTION_RE = /(?:不需要你介入|不需要你做什么|无需介入|无需操作|无需追加|暂不给新指令|暂不发新指令|暂不需要|不用吃喝|不需要吃喝|无需处理|不用动泵|继续观察即可)/;
const ALERT_RE = /(?:立刻|立即|马上|尽快|心慌|出汗|手抖|低血糖|喝半杯|补糖|换部位|渗漏|管折|堵管)/;

const LEAD_PREFIX_RE = /^(?:一句话结论|核心结论|本轮结论|结论|总结)[：:]\s*/;
const ACTION_CALLOUT_RE = /^(?:需要你做的(?:只有一件事)?|建议你现在|请(?:你|您)?(?:立刻|立即|现在|注意|帮我|先)|接下来要当心|注意事项|提醒)[：:]?/;

// Avoid matching insulin doses (e.g. "2.25U"), carb grams, hours, or rates ("每小时 2.2") as BG!
const NON_BG_UNIT_AFTER = /^(?:[\dUu%％]|单位|小时|分钟|分|秒|天|次|倍|克|g\b|kg\b|ml\b|毫升|mg)/i;
const NON_BG_PREFIX_BEFORE = /(?:每小时|目标|范围|理想|下降|上升|回落|波动|降幅|涨幅|差值|上限|下限|至少|最多|约降|可降|引起|变化|补|打|推|输注|基础率|在效|余效|胰岛素|IOB|COB|碳水|距|离)\s*$/i;

function extractBgReading(raw) {
  const candidates = [
    // 1. Explicit BG label before value: "血糖 4.9" / "当前血糖约 8.7" / "BG 9.1"
    /(?:当前血糖|最新血糖|现状血糖|实测血糖|餐后血糖|空腹血糖|血糖|BG)\s*(?:[：:=]|约|为|是|在|已|已到|降至|升至|跌至|回落到|回落至|稳定在|维持在)?\s*(\d{1,2}(?:\.\d{1,2})?)/gi,
    // 2. Explicit mmol/L unit: "9.1 mmol/L" / "4.9 毫摩尔"
    /(\d{1,2}(?:\.\d{1,2})?)\s*(?:mmol\/L|毫摩尔)/gi,
    // 3. Sentence-start status reading: "现状：9.1，" / "现在 9.1，" (must have 1 decimal and NOT insulin/other unit)
    /(?:^|[。\n；])\s*(?:现状|现在|当前|最新)[：:\s]*(?:约|为|是|在)?\s*(\d{1,2}\.\d)(?=\s*(?:$|[，,。；;\n]|mmol|毫摩尔|左右|附近|，|。|、|正在|已|仍|偏|趋))/gi,
  ];
  for (let pass = 0; pass < candidates.length; pass++) {
    const re = candidates[pass];
    for (const m of raw.matchAll(re)) {
      const fullIdx = m.index ?? 0;
      const numStr = m[1];
      const numOffset = m[0].lastIndexOf(numStr);
      const beforeNum = raw.slice(Math.max(0, fullIdx + numOffset - 16), fullIdx + numOffset);
      const afterNum = raw.slice(fullIdx + numOffset + numStr.length, fullIdx + numOffset + numStr.length + 8);
      if (pass !== 1 && NON_BG_UNIT_AFTER.test(afterNum.trimStart())) continue;
      if (pass === 1 && NON_BG_PREFIX_BEFORE.test(beforeNum)) continue;
      const val = Number(numStr);
      if (Number.isFinite(val) && val >= 1.5 && val <= 33.3) {
        return val;
      }
    }
  }
  return null;
}
const IOB_PATTERNS = [
  /(?:在效(?:胰岛素|量)?|IOB)\s*(?:约|为|还有|有)?\s*(\d+(?:\.\d{1,2})?)\s*(?:U|单位)/i,
  /(?:体内)?(?:还有|仍有|剩余)[^。\n，,]{0,6}?(\d+(?:\.\d{1,2})?)\s*(?:U|单位)\s*(?:胰岛素)?(?:在起效|余效|在效)/i,
];
const CARB_PATTERNS = [
  /(\d{1,3}(?:\.\d)?)\s*(?:g|克)\s*碳水/i,
  /(?:已录|录入|记录|摄入|吃了|喝了|碳水)[^\n。；，,]{0,12}?(\d{1,3}(?:\.\d)?)\s*(?:g|克)/i,
];
const NEXT_CHECK_PATTERN = /(\d{1,3})\s*分钟后(?:复查|再查|再看|回访|检查)/;

export function extractMessageHighlights(text, toolHints = []) {
  const raw = String(text || '').trim();
  if (!raw) return {status: null, chips: []};

  const chips = [];
  let status = null;

  // 1. Prefer verified tool actions from the same turn if available
  const executedTools = (toolHints || []).filter(t => t && t.kind === 'device');
  if (executedTools.length) {
    status = {tone: 'action', icon: '⚡', label: executedTools.map(t => t.label).slice(0, 2).join(' · ')};
  } else if (ACTION_DONE_RE.test(raw) && !NO_ACTION_RE.test(raw)) {
    status = {tone: 'action', icon: '⚡', label: '已执行操作'};
  } else if (NO_ACTION_RE.test(raw)) {
    status = {tone: 'calm', icon: '✓', label: '暂无需介入'};
  } else if (ALERT_RE.test(raw)) {
    status = {tone: 'warn', icon: '!', label: '需要留意'};
  }

  // 2. Extract BG reading (plausible 1.5 ~ 33.3 mmol/L, strictly excluding doses/rates/targets)
  const bgVal = extractBgReading(raw);
  if (bgVal !== null) {
    const tone = bgVal < 3.9 ? 'danger' : bgVal > 10.0 ? 'warn' : 'neutral';
    chips.push({kind: 'bg', tone, label: `${bgVal.toFixed(1)} mmol/L`});
  }

  // 3. Extract IOB
  for (const re of IOB_PATTERNS) {
    const iob = raw.match(re);
    if (iob) {
      const val = Number(iob[1]);
      if (Number.isFinite(val) && val >= 0 && val <= 40) {
        chips.push({kind: 'iob', tone: 'neutral', label: `在效 ${iob[1]} U`});
        break;
      }
    }
  }

  // 4. Extract Carbs
  for (const re of CARB_PATTERNS) {
    const carb = raw.match(re);
    if (carb) {
      const val = Number(carb[1]);
      if (Number.isFinite(val) && val > 0 && val <= 300) {
        chips.push({kind: 'carbs', tone: 'neutral', label: `碳水 ${carb[1]}g`});
        break;
      }
    }
  }

  // 5. Extract Next Check
  const next = raw.match(NEXT_CHECK_PATTERN);
  if (next) {
    const mins = Number(next[1]);
    if (Number.isFinite(mins) && mins >= 1 && mins <= 360) {
      chips.push({kind: 'wake', tone: 'muted', label: `${mins}分钟后复查`});
    }
  }

  return {status, chips: chips.slice(0, 4)};
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

export function enhanceAssistantBody(body, rawText, toolHints = []) {
  if (!body || typeof document === 'undefined') return;

  // Soften short internal hex job/wake IDs rendered as inline <code> (e.g. `8d01951b`)
  for (const code of body.querySelectorAll('code')) {
    if (code.closest('pre')) continue;
    const txt = (code.textContent || '').trim();
    if (/^[a-f0-9]{6,12}$/i.test(txt) || /^cmd_[a-zA-Z0-9_-]{6,}$/.test(txt)) {
      code.classList.add('inline-ref-id');
      code.title = '内部追踪编号：' + txt;
    }
  }

  const paragraphs = [...body.children].filter(el => el.tagName === 'P');
  if (paragraphs.length >= 2) {
    // 1. Lead takeaway styling on first paragraph if it's a concise conclusion
    const first = paragraphs[0];
    const firstText = (first.textContent || '').trim();
    if (LEAD_PREFIX_RE.test(firstText)) {
      first.classList.add('assistant-lead');
      // Replace raw "一句话结论：" prefix with a clean pill badge
      const walker = document.createTreeWalker(first, NodeFilter.SHOW_TEXT);
      const firstTextNode = walker.nextNode();
      if (firstTextNode && LEAD_PREFIX_RE.test(firstTextNode.nodeValue || '')) {
        firstTextNode.nodeValue = (firstTextNode.nodeValue || '').replace(LEAD_PREFIX_RE, '');
        first.prepend(makeEl('span', 'assistant-lead-tag', '结论'));
      }
    } else if (firstText.length <= 72 && !firstText.includes('\n')) {
      first.classList.add('assistant-lead-subtle');
    }

    // 2. Highlight "what you need to do / caution" paragraphs as gentle callouts
    for (let i = 1; i < paragraphs.length; i++) {
      const p = paragraphs[i];
      const txt = (p.textContent || '').trim();
      if (ACTION_CALLOUT_RE.test(txt)) {
        p.classList.add('assistant-callout');
        if (ALERT_RE.test(txt)) p.classList.add('is-caution');
      }
    }
  }

  // 3. Prepend scannable summary chips strip when there are useful signals
  const {status, chips} = extractMessageHighlights(rawText, toolHints);
  if (status || chips.length) {
    const strip = makeEl('div', 'assistant-highlights');
    if (status) {
      const badge = makeEl('span', `hl-chip hl-status tone-${status.tone}`);
      badge.append(makeEl('i', 'hl-icon', status.icon), document.createTextNode(status.label));
      strip.append(badge);
    }
    for (const chip of chips) {
      strip.append(makeEl('span', `hl-chip hl-${chip.kind} tone-${chip.tone}`, chip.label));
    }
    body.prepend(strip);
  }
}
