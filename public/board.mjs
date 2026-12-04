// Pure helpers for the Control Room: stations, cost estimates and proof parsing.

export const STATIONS = [
  {key: 'queued', label: 'Queued', color: '#86a9ec'},
  {key: 'building', label: 'Building', color: '#b6a5ff'},
  {key: 'needs', label: 'Needs you', color: '#f3bc74'},
  {key: 'blocked', label: 'Blocked', color: '#ff929c'},
  {key: 'merging', label: 'Merging', color: '#79cbb4'},
  {key: 'done', label: 'Done', color: '#8f8a9e'}
];

const statusStations = {
  'Ready for AI': 'queued', Todo: 'queued', Backlog: 'queued', New: 'queued',
  'In Progress': 'building',
  'Awaiting Approval': 'needs', 'Needs Input': 'needs',
  Blocked: 'blocked',
  'In Review': 'merging'
};

/** Returns the station key for a task, or null when the board should not show it. */
export function stationOf(task) {
  if (task.completedAt) return 'done';
  if (task.pending) return 'queued';
  if (task.commentPending) return 'building';
  if (task.status === 'Awaiting Approval' && (task.reviewQueued || task.approvalPending)) return 'merging';
  return statusStations[task.status] ?? null;
}

export function taskAttention(task) {
  const entry = [...(task.conversation || [])].reverse().find(item =>
    item.id !== task.id && (item.author === 'Factory' || item.body?.startsWith('**Factory** · ')));
  const reason = (task.attentionReason || entry?.body || '').replace(/^\*\*Factory\*\* · /, '').trim();
  const first = reason.split('\n')[0];
  if (/needs attention\./i.test(first)) return 'Factory stopped this task. Retry to run the step again.';
  if (/^(Evidence is still missing|Review evidence is incomplete)\./.test(first)) {
    return first.replace(/^Evidence is still missing\./, 'Review evidence is incomplete.');
  }
  return first || (task.status === 'Needs Input' ? 'Factory is waiting for your answer.' : 'Open the task to see what is blocking it.');
}

export function mergeStatus(task) {
  if (task.runnerRetrying) return 'Retrying';
  if (task.approvalPending) return 'Approval queued';
  if (task.mergeWait === 'failed') return 'Checks failed';
  if (task.mergeWait === 'merging') return 'Merging';
  return 'Waiting for checks';
}

// Dollars per million tokens. Claude rates are Anthropic list prices.
// The Codex rate is a placeholder: replace it with your OpenAI contract rate.
export const PRICES = {
  'claude-fable-5-2': {input: 8, output: 40},
  'claude-opus-5-5': {input: 4, output: 20},
  'claude-opus-5': {input: 5, output: 25},
  'claude-sonnet-5-5': {input: 2, output: 10},
  'claude-sonnet-5': {input: 2, output: 10},
  'claude-haiku-5-5': {input: 0.1, output: 0.5},
  'gpt-6.1-sol': {input: 2, output: 10}
};
const providerDefaults = {codex: 'gpt-6.1-sol', claude: 'claude-sonnet-5-5'};
// Agent turns are mostly input. Use this split when a reading has no breakdown.
const INPUT_SHARE = 0.85;

export function priceFor(model, provider) {
  const name = String(model || '').toLowerCase();
  const key = Object.keys(PRICES).sort((a, b) => b.length - a.length).find(id => name.includes(id));
  return PRICES[key] || PRICES[providerDefaults[provider]] || PRICES['claude-sonnet-5-5'];
}

/** Estimated dollars for usage events, or null when no event has a token count. */
export function estimateCost(events, fallbackModel) {
  let total = 0;
  let measured = false;
  for (const event of events) {
    const price = priceFor(event.model || fallbackModel, event.provider);
    const input = Number(event.breakdown?.inputTokens);
    const output = Number(event.breakdown?.outputTokens);
    if (Number.isFinite(input) && Number.isFinite(output)) {
      total += (input * price.input + output * price.output) / 1e6;
      measured = true;
    } else if (Number.isFinite(event.tokens)) {
      total += event.tokens * (INPUT_SHARE * price.input + (1 - INPUT_SHARE) * price.output) / 1e6;
      measured = true;
    }
  }
  return measured ? total : null;
}

export function formatCost(dollars, final) {
  if (!Number.isFinite(dollars)) return '';
  return (final ? '$' : '~$') + dollars.toFixed(2);
}

/** "claude-sonnet-5-5" → "Claude Sonnet 5.5", "gpt-6.1-sol" → "Codex Sol". */
export function modelLabel(model) {
  const name = String(model || '');
  const claude = name.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/i);
  if (claude) return 'Claude ' + cap(claude[1]) + ' ' + claude[2] + (claude[3] ? '.' + claude[3] : '');
  const codex = name.match(/^gpt-[\d.]+-([a-z]+)$/i);
  if (codex) return 'Codex ' + cap(codex[1]);
  return name;
}
const cap = word => word.charAt(0).toUpperCase() + word.slice(1);

const mediaHosts = ['uploads.linear.app', 'assets.linear.app'];
function mediaUrl(href) {
  if (/^\/api\/task-media\?path=factory-proof%2F[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(href)) return href;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' && mediaHosts.includes(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

export function taskTextBlocks(markdown) {
  return blocksOf(markdown, false);
}

function blocksOf(markdown, omitFooter = true) {
  const blocks = [];
  for (const raw of markdown.split(/\n{2,}/)) {
    const paragraph = raw.trim();
    if (!paragraph || (omitFooter && /^\[PR · /.test(paragraph))) continue;
    const media = paragraph.match(/^(!?)\[([^\]]*)\]\(([^\s)]+)\)$/);
    const src = media && mediaUrl(media[3]);
    if (src) {
      const caption = media[2].replace(/^watch /i, '');
      const url = new URL(src,'https://factory.invalid');
      const video = !media[1] && (/\.(mp4|webm|mov)$/i.test(url.searchParams.get('path') || url.pathname) || /^watch /i.test(media[2]));
      if (video) blocks.push({kind: 'video', src, caption});
      else if (media[1] && /^diagram\b/i.test(caption)) blocks.push({kind: 'diagram', src, label: caption.replace(/^diagram\W*/i, '')});
      else if (media[1]) blocks.push({kind: 'image', src, caption});
      else blocks.push({kind: 'attachment', src, caption});
      continue;
    }
    blocks.push({kind: 'text', text: paragraph});
  }
  return blocks;
}

/**
 * Splits the factory's proof comment into a summary and before/after block lists.
 * The runner writes "## Before" and "## After" headings when it has a baseline.
 */
export function parseProof(body, summary = '') {
  const text = String(body || '').replace(/^\*\*Factory\*\* · /, '');
  const parts = text.split(/^##\s+(Before|After)\s*$/im);
  const lead = blocksOf(parts[0]);
  const sections = {before: [], after: []};
  for (let i = 1; i < parts.length; i += 2) sections[parts[i].toLowerCase()].push(...blocksOf(parts[i + 1] || ''));
  const intro = summary.trim() || lead.find(block => block.kind === 'text')?.text || '';
  const rest = lead.filter(block => !(block.kind === 'text' && block.text === intro));
  sections.after.unshift(...rest);
  return {summary: intro, before: sections.before, after: sections.after};
}

export function taskLabel(task) {
  return task.shortIdentifier || legacyTaskLabel(task);
}

function legacyTaskLabel(task) {
  const identifier = task.identifier || task.id;
  const native = /^FACTORY-([a-f0-9]{8})$/i.exec(identifier || '') ||
    (!task.identifier && /^([a-f0-9]{8})(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.exec(identifier || ''));
  return native ? 'F-' + native[1].toUpperCase() : task.identifier || '';
}

export function findTaskByReference(tasks, reference) {
  if (!reference) return;
  const exact = tasks.find(task => task.id?.toUpperCase() === reference.toUpperCase());
  if (exact) return exact;
  const label = reference.toUpperCase().replace(/^FACTORY-(?=[A-F0-9]{8}$)/, 'F-');
  const matches = tasks.filter(task => taskLabel(task).toUpperCase() === label || legacyTaskLabel(task).toUpperCase() === label);
  if (matches.length === 1) return matches[0];
}
