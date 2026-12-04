const dateParts = new Intl.DateTimeFormat('en', {
  year: 'numeric', month: '2-digit', day: '2-digit'
});

export function day(value) {
  const parts = Object.fromEntries(dateParts.formatToParts(new Date(value)).map(({type,value})=>[type,value]));
  return [parts.year, parts.month, parts.day].join('-');
}
export function report(data, type, now = new Date()) {
  const today = day(now);
  const days = Array.from({length:30},(_,i)=>new Date(Date.parse(today+'T12:00:00Z')-(29-i)*86400000).toISOString().slice(0,10));
  const usage = Object.fromEntries(days.map(date=>[date,{codex:0,claude:0,unknown:0}]));
  for(const event of data.usage) {
    const row = usage[day(event.at)];
    if (!row || (type && type !== event.type)) continue;
    if(event.tokens == null) row.unknown++;
    else row[event.provider] += event.tokens;
  }
  const merges = data.prs.filter(pr=>pr.merged && days.includes(day(pr.merged)) && (!type || type===pr.type));
  return {usage,merges};
}

export function capacityTone(used, minutesUntilReset, windowMinutes) {
  if (!Number.isFinite(used) || minutesUntilReset <= 0) return 'neutral';
  if (used >= 100) return minutesUntilReset <= 15 ? 'watch' : 'critical';
  if (minutesUntilReset <= 15) return 'healthy';

  // Raise the warning threshold as the reset approaches, with a three-hour cap.
  const horizon = Math.min(windowMinutes * 0.2, 180);
  const urgency = Math.min(1, (minutesUntilReset - 15) / (horizon - 15));
  if (used >= 100 - 5 * urgency) return 'critical';
  if (used >= 100 - 15 * urgency) return 'watch';
  return 'healthy';
}
