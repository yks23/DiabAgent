const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;

export function checkGoalConditions(input, now) {
  const issues = [];
  const expires = Date.parse(input.expiresAt);
  if (!Number.isFinite(expires) || !/(Z|[+-]\d\d:\d\d)$/.test(input.expiresAt ?? '') || expires <= now || expires > now + 86400000) issues.push('Expiry must include a timezone and be within the next 24 hours.');
  if (!text(input.changeReason, 600)) issues.push('Explain the evidence for keeping or changing the previous conditions.');
  if (!Array.isArray(input.conditions) || input.conditions.length > 8) {
    return {valid: false, issues: [...issues, 'Provide at most eight conditions.'], commandSubmitted: false};
  }
  for (const [index, condition] of input.conditions.entries()) {
    if (!condition || !text(condition.response, 500) || !Number.isInteger(condition.priority) || condition.priority < 0 || condition.priority > 100) {
      issues.push(`Condition ${index}: response and integer priority 0–100 required.`); continue;
    }
    const keys = ['glucoseMin', 'glucoseMax', 'rateMin', 'rateMax'];
    if (!keys.some(key => condition[key] !== undefined) || keys.some(key => condition[key] !== undefined && !Number.isFinite(condition[key])) ||
        (condition.glucoseMin ?? -Infinity) > (condition.glucoseMax ?? Infinity) ||
        (condition.rateMin ?? -Infinity) > (condition.rateMax ?? Infinity)) issues.push(`Condition ${index}: invalid numeric bounds.`);
  }
  if (!issues.length) for (let i = 0; i < input.conditions.length; i++) for (let j = 0; j < i; j++) {
    const a = input.conditions[i], b = input.conditions[j];
    const overlap = ['glucose', 'rate'].every(key =>
      Math.max(a[key + 'Min'] ?? -Infinity, b[key + 'Min'] ?? -Infinity) <= Math.min(a[key + 'Max'] ?? Infinity, b[key + 'Max'] ?? Infinity));
    if (overlap && a.priority === b.priority && a.response !== b.response) issues.push(`Conditions ${j}/${i} overlap with different responses; set distinct priorities or disjoint ranges.`);
  }
  return {valid: issues.length === 0, issues, commandSubmitted: false, executionAuthorized: false,
    ...(issues.length ? {} : {conditions: [...input.conditions].sort((a, b) => a.priority - b.priority), expiresAt: input.expiresAt}),
    scope: 'Checks numeric range consistency only; does not validate treatment or natural-language response semantics.'};
}
