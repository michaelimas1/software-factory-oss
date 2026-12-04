import {capacityTone, day, report} from './report.mjs';
import {STATIONS, estimateCost, formatCost, modelLabel, parseProof, stationOf, taskAttention, mergeStatus, taskTextBlocks, taskLabel, findTaskByReference} from './board.mjs';
import {crane as makeCrane, smith} from './figures.mjs';

const $ = id => document.getElementById(id);
const el = (tag, text = '', className = '') => {
  const node = document.createElement(tag);
  if (text !== '' && text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const ORDER = STATIONS.map(station => station.key);
const stationInfo = Object.fromEntries(STATIONS.map(station => [station.key, station]));
const palette = ['#b6a5ff', '#79cbb4', '#86a9ec', '#e7a979', '#df96c8', '#b6c083'];
const time = new Intl.DateTimeFormat('en', {dateStyle: 'medium', timeStyle: 'short'});
const clock = new Intl.DateTimeFormat('en', {hour: '2-digit', minute: '2-digit', hour12: false});
const calendarDate = new Intl.DateTimeFormat('en', {month: 'short', day: 'numeric', timeZone: 'UTC'});
const compact = new Intl.NumberFormat('en', {notation: 'compact', maximumFractionDigits: 1});
const labelDate = date => calendarDate.format(new Date(date + 'T12:00:00Z'));
const desktop = matchMedia('(min-width: 1024px)');

// ---------- Local state that survives reloads ----------
function stored(storage, key, legacy, fallback, valid) {
  try {
    const value = JSON.parse(storage.getItem(key) || (legacy && storage.getItem(legacy)) || 'null');
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}
function save(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch {}
}
let pendingTasks = stored(localStorage, 'stardust-pending-intake', null, [], Array.isArray);
let pendingApprovals = stored(localStorage, 'stardust-pending-approvals', null, {},
  value => value && typeof value === 'object' && !Array.isArray(value));
const pendingComments = stored(sessionStorage, 'factory-pending-comments', null, {}, value => value && typeof value === 'object');
const savePendingTasks = () => save(localStorage, 'stardust-pending-intake', pendingTasks);
const savePendingApprovals = () => save(localStorage, 'stardust-pending-approvals', pendingApprovals);
const savePendingComments = () => save(sessionStorage, 'factory-pending-comments', pendingComments);

function pendingComment(task) {
  const entry = pendingComments[task.id];
  if (!entry) return null;
  if (task.conversation?.some(item => item.id === entry.id) || Date.now() - Date.parse(entry.createdAt) > 7 * 86400000) {
    delete pendingComments[task.id];
    savePendingComments();
    return null;
  }
  return entry;
}

// ---------- View state ----------
const ui = {
  selected: null, column: 2, panel: true, side: 'after', cancelArmed: null,
  sound: localStorage.getItem('factory-sound') === 'on',
  tab: 'tokens', period: 'daily', velocityDate: null, project: 0,
  fresh: new Set(), flights: new Map(), previous: null, sheetKey: null, replying: false
};
let snapshot;
let tasks = [];

// ---------- Snapshot → board ----------
const keyOf = task => task.id || task.pr || task.url || task.title;
const stageName = stage => ({review: 'Review', build: 'Build', inspect: 'Investigation'})[stage] || 'Work';

function completions() {
  const done = (snapshot.tasks || []).filter(task => task.completedAt);
  const recorded = new Set(done.map(task => task.pr));
  return [
    ...done,
    ...snapshot.prs.filter(pr => pr.merged && !recorded.has(pr.url))
      .map(pr => ({title: pr.title, project: pr.project, pr: pr.url, completedAt: pr.merged}))
  ].sort((a, b) => b.completedAt.localeCompare(a.completedAt));
}

function latestRoute(identifier) {
  return identifier ? (snapshot.routes || []).find(route => route.ticket === identifier) : undefined;
}

function providerOf(task, route) {
  const provider = task.worker?.provider || route?.provider;
  if (provider) return provider === 'claudeAgent' || provider === 'claude' ? 'claude' : 'codex';
  if (task.platform) return task.platform === 'Codex' ? 'codex' : 'claude';
  if (route?.model) return /^claude/.test(route.model) ? 'claude' : 'codex';
  return null;
}

function costOf(task, route) {
  if (!task.runKey) return null;
  const events = snapshot.usage.filter(event => String(event.run || '').split('-')[0] === task.runKey);
  return estimateCost(events, route?.model);
}

function buildTasks() {
  const full = Array.isArray(snapshot.tasks);
  const published = full ? snapshot.tasks : snapshot.attention;
  const ids = new Set(published.map(task => task.id));
  const waiting = pendingTasks.filter(task => !ids.has(task.id));
  if (waiting.length !== pendingTasks.length) {
    pendingTasks = waiting;
    savePendingTasks();
  }
  let reconciled = false;
  const live = published.filter(task => !task.completedAt).map(task => {
    const feedback = pendingComment(task);
    if (feedback && (task.review?.id || task.replyId) === feedback.reviewId) {
      return {...task, commentPending: true};
    }
    const approval = pendingApprovals[task.id];
    if (!approval) return task;
    if (task.status === 'Awaiting Approval' && task.review?.id === approval.reviewId && !task.reviewQueued) {
      return {...task, reviewQueued: true, approvalPending: true};
    }
    delete pendingApprovals[task.id];
    reconciled = true;
    return task;
  });
  if (reconciled) savePendingApprovals();
  const today = Date.parse(day(new Date()));
  const recent = completions().filter(task => {
    const distance = (today - Date.parse(day(task.completedAt))) / 86400000;
    return distance >= 0 && distance < 7;
  });
  const visible = [...waiting, ...live, ...recent].filter(task => stationOf(task));
  const linked = taskAtAddress();
  if (linked && !visible.some(task => keyOf(task) === keyOf(linked))) {
    visible.push({...linked, linkedOnly: true});
  }
  return visible.map(task => {
    const station = stationOf(task) || 'done';
    const route = latestRoute(task.identifier);
    const cost = costOf(task, route);
    return {
      ...task, key: keyOf(task), station, route,
      provider: providerOf(task, route),
      model: route?.model,
      cost,
      costText: formatCost(cost, station === 'done'),
      stageLabel: route ? stageName(route.stage) + ' r' + route.round : '',
      startedAt: route?.at ? Date.parse(route.at) : Date.parse(task.updatedAt || '') || null
    };
  });
}

const inStation = key => tasks.filter(task => !task.linkedOnly && task.station === key && !(ui.flights.get(task.key)?.phase === 'wait'))
  .concat(tasks.filter(task => !task.linkedOnly && ui.flights.get(task.key)?.phase === 'wait' && ui.flights.get(task.key).from === key));
const selectedTask = () => tasks.find(task => task.key === ui.selected);
const needs = () => tasks.filter(task => !task.linkedOnly && task.station === 'needs');

// ---------- Small helpers ----------
function minutesSince(at) {
  return at ? Math.max(0, Math.round((Date.now() - at) / 60000)) : null;
}
function duration(minutes) {
  if (minutes == null) return '';
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h' + (minutes % 60 ? ' ' + minutes % 60 + 'm' : '');
  return Math.floor(hours / 24) + 'd' + (hours % 24 ? ' ' + hours % 24 + 'h' : '');
}
function ago(iso) {
  const minutes = minutesSince(Date.parse(iso));
  if (minutes == null) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60 * 24) return duration(minutes) + ' ago';
  return labelDate(day(iso));
}
function link(text, url, host) {
  const anchor = el('a', text);
  if (typeof url === 'string' && url.startsWith('https://' + host + '/')) {
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  } else return null;
  return anchor;
}
function icon(provider, className = 'worker-icon') {
  const image = el('img', '', className);
  image.src = provider === 'claude' ? '/claude.svg' : '/codex.svg';
  image.alt = '';
  return image;
}
const providerName = provider => provider === 'claude' ? 'Claude' : 'Codex';
function workerLabel(task) {
  if (task.model) return modelLabel(task.model);
  return task.provider ? providerName(task.provider) : '';
}

/** Opens the live session through T3 Connect on phones and loopback on desktop. */
function sessionUrl(task) {
  const worker = task.worker;
  if (task.status !== 'In Progress' || !worker || !['codex', 'claudeAgent'].includes(worker.provider) ||
      !/^http:\/\/127\.0\.0\.1:438[78]\/[A-Za-z0-9_-]+\/[A-Za-z0-9_:-]+$/.test(worker.sessionUrl)) return null;
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const mobile = ios || /Android/i.test(navigator.userAgent);
  const path = new URL(worker.sessionUrl).pathname;
  return {href: mobile ? new URL((ios ? '/threads' : '') + path, 'https://app.t3.codes').href : worker.sessionUrl, mobile};
}

let audio;
function blip(kind) {
  if (!ui.sound) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    const [start, end] = {move: [520, 780], approve: [660, 990], add: [400, 800]}[kind] || [600, 600];
    oscillator.type = 'triangle';
    oscillator.frequency.setValueAtTime(start, audio.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(end, audio.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.25);
    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.26);
  } catch {}
}

let toastTimer;
function toast(text) {
  const node = $('action-status');
  node.textContent = text;
  node.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('on'), 2200);
}

// ---------- Header ----------
function drawHeader() {
  const count = key => tasks.filter(task => !task.linkedOnly && task.station === key).length;
  const chips = [
    {text: count('needs') + ' need you', key: 'J', color: 'var(--amber)', hot: count('needs') > 0, go: () => needNav(1)},
    {text: count('blocked') + ' blocked', key: '4', color: 'var(--red)', go: () => jump(3)},
    {text: count('building') + ' building', key: '2', color: 'var(--violet)', go: () => jump(1)}
  ];
  $('chips').replaceChildren(...chips.map(chip => {
    const button = el('button', '', 'chip' + (chip.hot ? ' hot' : ''));
    button.type = 'button';
    const dot = el('i');
    dot.style.setProperty('--c', chip.color);
    button.append(dot, chip.text, el('kbd', chip.key));
    button.onclick = chip.go;
    return button;
  }));
  $('lamps').replaceChildren(...STATIONS.map(station => {
    const lamp = el('div', '', count(station.key) ? '' : 'zero');
    lamp.style.setProperty('--c', station.color);
    lamp.append(el('b', String(count(station.key))), el('i'), el('span', station.label));
    return lamp;
  }));
  $('sound').firstChild.textContent = ui.sound ? '♪ On ' : '♪ Off ';
  $('sound').setAttribute('aria-pressed', String(ui.sound));
  $('panel-open').hidden = ui.panel;
  $('room').classList.toggle('closed', !ui.panel);
}

// ---------- Board ----------
function tagOf(task) {
  switch (task.station) {
    case 'needs': return [task.status === 'Needs Input' ? 'NEEDS INPUT' : 'APPROVAL NEEDED', 'needs'];
    case 'blocked': return ['BLOCKED', 'blocked'];
    case 'merging': return [mergeStatus(task).toUpperCase(), task.mergeWait === 'failed' ? 'blocked' : 'merging'];
    case 'done': return [ago(task.completedAt), ''];
    case 'queued': if (task.runnerRetrying) return ['RETRYING', 'paused'];
      return task.waitingForCapacity ? ['WAITING', ''] : task.pending ? ['QUEUED', ''] : ['', ''];
    case 'building': if (task.runnerRetrying) return ['RETRYING', 'paused'];
      return task.waitingForCapacity ? ['PAUSED', 'paused'] : task.commentPending ? ['CHANGES SENT', 'paused'] : ['', ''];
  }
  return ['', ''];
}

function subOf(task) {
  if (task.station === 'blocked') return taskAttention(task);
  if (task.station === 'done') return [task.project, task.pr && 'PR #' + task.pr.split('/').pop()].filter(Boolean).join(' · ');
  if (task.station === 'queued' && task.pending) return Date.now() - task.queuedAt > 60000 ? 'Still waiting for the runner' : task.project;
  return task.project;
}

function card(task, index) {
  const button = el('button', '', 'card ' + task.station);
  button.type = 'button';
  button.dataset.key = task.key;
  if (task.key === ui.selected) button.classList.add('selected');
  if (ui.flights.get(task.key)?.phase === 'carry') button.classList.add('lifted');
  if (ui.fresh.has(task.key)) button.classList.add('landing');
  const top = el('div', '', 'card-top');
  top.append(el('span', taskLabel(task), 'card-id'));
  if (task.station !== 'building' && task.costText) top.append(el('span', task.costText, 'card-cost'));
  if (task.provider) top.append(icon(task.provider));
  button.append(top);
  const [tag, tone] = tagOf(task);
  if (tag) button.append(el('span', tag, 'tag ' + tone));
  button.append(el('div', task.title, 'card-title'));
  if (task.station === 'building') {
    const foot = el('div', '', 'card-build');
    const info = el('div');
    const elapsed = duration(minutesSince(task.startedAt));
    info.append(el('span', task.runnerRetrying ? 'Factory will retry automatically' : [task.stageLabel, elapsed].filter(Boolean).join(' · ') || 'Running'));
    if (task.costText || task.waitingForCapacity) {
      info.append(el('span', (task.waitingForCapacity ? 'paused · ' : '') + (task.costText || ''), 'cost' + (task.waitingForCapacity ? ' paused' : '')));
    }
    foot.append(smith(task.provider || 'codex', 26, {sleep: Boolean(task.waitingForCapacity), delay: index * 0.37}), info);
    button.append(foot);
  } else {
    const sub = subOf(task);
    if (sub) button.append(el('div', sub, 'card-sub'));
  }
  button.setAttribute('aria-label', [taskLabel(task), task.title, stationInfo[task.station].label, tag].filter(Boolean).join(', '));
  button.onclick = () => { writeTaskReference(task); select(task.key); ui.panel = true; drawAll(); };
  return button;
}

function cursorColumn() {
  const task = selectedTask();
  return task ? ORDER.indexOf(task.station) : ui.column;
}

function drawColumns() {
  const cursor = cursorColumn();
  $('columns').replaceChildren(...STATIONS.map((station, i) => {
    const list = inStation(station.key);
    const column = el('section', '', 'column' + (station.key === 'needs' && list.length ? ' hot' : '') + (i === cursor ? ' cursor' : ''));
    column.style.setProperty('--c', station.color);
    column.setAttribute('aria-label', station.label + ', ' + list.length);
    const head = el('div', '', 'column-head');
    head.append(el('i'), el('strong', station.label), el('kbd', String(i + 1)), el('b', String(list.length)));
    const cards = el('div', '', 'cards');
    cards.append(...list.map(card));
    if (!list.length) cards.append(el('p', station.key === 'done' ? 'Nothing shipped this week' : 'Empty', 'empty'));
    column.append(head, cards);
    return column;
  }));
  $('columns').querySelector('.card.selected')?.scrollIntoView({block: 'nearest'});
}
// ---------- Task detail (desktop panel and phone sheet) ----------
const modes = {needs: 'Review', building: 'Building', blocked: 'Blocked', queued: 'Queued', merging: 'Merging', done: 'Done'};

function requestOf(task) {
  const entries = task.conversation || [];
  if (entries[0] && entries[0].id === task.id) return {request: entries[0], rest: entries.slice(1)};
  const body = task.review?.requirement || task.description;
  return {request: body ? {author: 'You', body, createdAt: task.createdAt} : null, rest: entries};
}

function blockNode(block) {
  const figure = el('figure', '', 'block ' + block.kind);
  if (block.kind === 'text') {
    figure.append(el('p', block.text));
    return figure;
  }
  if (block.kind === 'attachment') {
    const attachment = el('a', block.caption || 'Open attachment');
    attachment.href = block.src;
    attachment.target = '_blank';
    attachment.rel = 'noopener noreferrer';
    figure.append(attachment);
    return figure;
  }
  const media = el(block.kind === 'video' ? 'video' : 'img');
  media.src = block.src;
  media.referrerPolicy = 'no-referrer';
  if (block.kind === 'video') {
    media.controls = true;
    media.preload = 'metadata';
    media.playsInline = true;
  } else {
    media.alt = block.caption || block.label || 'Proof';
    media.loading = 'lazy';
  }
  figure.append(media);
  const caption = block.caption || block.label;
  if (caption) {
    const text = el('figcaption');
    const open = el('a', caption);
    open.href = block.src;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    text.append(open);
    figure.append(text);
  }
  return figure;
}

function message(entry) {
  const item = el('li', '', entry.author === 'You' ? 'you' : '');
  if (entry.pending) item.classList.add('fresh');
  const head = el('header');
  head.append(el('strong', entry.author), el('small', entry.createdAt ? time.format(new Date(entry.createdAt)) : ''));
  if (entry.pending) head.append(el('small', 'Queued'));
  item.append(head);
  const oldError = entry.body.match(/^(?:\*\*Factory\*\* · )?(?:Runner|(?:codex|claudeAgent) (?:build|review)) needs attention\./i);
  const proof = parseProof(oldError ? 'Factory logged a failure in an earlier attempt.' : entry.body);
  if (proof.summary) item.append(el('p', proof.summary));
  for (const block of [...proof.before, ...proof.after]) {
    if (block.kind === 'text') item.append(el('p', block.text));
    else item.append(blockNode(block));
  }
  return item;
}

const capacityRequests = new Map();
const capacityProvider = provider => ({codex: 'Codex', claudeAgent: 'Claude Code'})[provider];

function capacityDetails(task) {
  const wait = task.capacityWait;
  const box = el('div', '', 'request capacity-detail');
  const stage = wait.stage ? stageName(wait.stage) : 'Work';
  const provider = capacityProvider(wait.provider);
  const window = wait.windows?.join(' and ');
  const reason = {
    headroom: provider && window ? provider + ' needs more room in ' + window + '.' : 'This stage needs more subscription headroom.',
    limit: provider ? provider + ' reached its usage limit.' : 'The provider reached its usage limit.',
    readings_or_active: 'Waiting for capacity readings or other work to finish.',
    capacity: 'Waiting for a provider with available quota.'
  }[wait.reason];
  box.append(el('strong', stage + ' waiting for capacity'));
  if (reason) box.append(el('p', reason));
  const retry = wait.retryAt && new Date(wait.retryAt * 1000);
  if (retry && Number.isFinite(retry.getTime())) {
    const label = retry > new Date() ? 'Next expected check ' + time.format(retry) + '.' : 'The runner will recheck when it is next online.';
    box.append(el('p', label, 'quiet'));
  }
  const attempt = capacityRequests.get(wait.id);
  if (wait.overrideQueued || attempt?.queued) {
    box.append(el('p', 'Run now requested. Waiting for the runner.', 'quiet'));
  } else if (wait.canOverride) {
    const button = el('button', 'Run now');
    button.type = 'button';
    button.disabled = Boolean(attempt?.sending);
    button.onclick = async () => {
      const request = capacityRequests.get(wait.id) || {id: crypto.randomUUID()};
      if (request.sending || request.queued) return;
      capacityRequests.set(wait.id, request);
      request.sending = button.disabled = true;
      try {
        await submitCommand({id: request.id, action: 'run-now', taskId: task.id, capacityId: wait.id});
        request.queued = true;
        toast('Run now queued for ' + taskLabel(task));
        void refresh();
      } catch (error) {
        toast(error.message);
      } finally {
        request.sending = false;
        drawDetailViews();
      }
    };
    box.append(button);
  }
  return box;
}

function detail(task) {
  const nodes = [];
  const head = el('div');
  const tokens = Number.isFinite(task.tokens) ? compact.format(task.tokens) + ' tokens' : '';
  const meta = el('div', [taskLabel(task), task.project].filter(Boolean).join(' · '), 'meta-line');
  const extra = [workerLabel(task), tokens].filter(Boolean).join(' · ');
  if (extra) meta.append(el('span', ' · ' + extra, 'meta-extra'));
  head.className = 'detail-head';
  head.append(meta, el('h2', task.title, 'detail-title'));
  nodes.push(head);
  const reference = referenceForTask(task);
  if (reference) {
    const permalink = el('div', '', 'task-permalink');
    const url = new URL('/', location.origin);
    url.searchParams.set('task', reference);
    const address = el('input');
    address.type = 'url';
    address.value = url.href;
    address.readOnly = true;
    address.setAttribute('aria-label', 'Task URL');
    const copy = el('button', 'Copy task link');
    copy.type = 'button';
    const feedback = el('small', '', 'quiet');
    feedback.setAttribute('role', 'status');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url.href);
        feedback.textContent = 'Link copied.';
      } catch {
        address.focus();
        address.select();
        feedback.textContent = 'The URL is selected. Copy it from the field.';
      }
    };
    permalink.append(address, copy, feedback);
    nodes.push(permalink);
  }
  const {request, rest} = requestOf(task);
  if (request) {
    const box = el('div', '', 'request');
    const top = el('div', '', 'request-head');
    // The factory has one owner, who writes every request.
    top.append(el('span', 'REQUEST', 'label'), el('small', ['You', request.createdAt && clock.format(new Date(request.createdAt))].filter(Boolean).join(' · ')));
    if (task.costText) {
      const cost = el('b', task.costText, task.station === 'building' ? 'desktop-only' : '');
      if (['needs', 'merging', 'queued'].includes(task.station)) cost.append(el('span', ' est.', 'desktop-only'));
      top.append(cost);
    }
    box.append(top);
    for (const block of taskTextBlocks(request.body)) {
      box.append(block.kind === 'text' ? el('p', block.text) : blockNode(block));
    }
    nodes.push(box);
  }
  const triage = task.triage;
  if (triage && ['queued','building','needs'].includes(task.station) && !task.review) {
    const effort = triage.effort ? triage.effort + ' effort' : 'effort unknown';
    const tier = {routine: 'standard model', complex: 'stronger model', sensitive: 'stronger model for sensitive work'}[triage.tier];
    const summary = [triage.mode === 'shadow' ? 'Triage preview' : stageName(triage.stage) + ' estimate', effort, tier].filter(Boolean);
    nodes.push(el('p', summary.join(' · '), 'quiet'));
  }
  if (task.capacityWait) nodes.push(capacityDetails(task));
  const links = el('div', '', 'links');
  const pr = link('PR ↗', task.pr, 'github.com');
  const linear = link('Linear ↗', task.url, 'linear.app');
  if (task.station === 'needs' && task.review) {
    const proof = parseProof(task.review.proof, task.review.summary);
    if (!proof.before.length) ui.side = 'after';
    if (proof.summary) {
      const summary = el('p', '', 'summary');
      summary.append(el('strong', 'Factory: ', 'mobile-only'), proof.summary);
      nodes.push(summary);
    }
    const row = el('div', '', 'sides-row');
    if (proof.before.length) {
      const sides = el('div', '', 'sides');
      sides.setAttribute('role', 'group');
      sides.setAttribute('aria-label', 'Proof side');
      for (const [side, label] of [['before', 'Before'], ['after', 'After']]) {
        const button = el('button', label);
        button.type = 'button';
        button.dataset.side = side;
        button.setAttribute('aria-pressed', String(ui.side === side));
        button.onclick = () => { ui.side = side; drawDetailViews(); };
        sides.append(button);
      }
      row.append(sides, el('kbd', 'B'));
    }
    if (pr) row.append(pr);
    if (linear) row.append(linear);
    nodes.push(row);
    const blocks = el('div', '', 'blocks ' + ui.side);
    blocks.append(...proof[ui.side].map(blockNode));
    if (proof[ui.side].length) nodes.push(blocks);
    if (task.commentPending) nodes.push(el('p', 'Changes requested. Waiting for the runner to pick them up.', 'quiet'));
  } else if (task.station === 'building' && (task.worker || !task.capacityWait)) {
    const worker = el('div', '', 'worker-card');
    const info = el('div');
    const elapsed = duration(minutesSince(task.startedAt)) || 'now';
    info.append(el('strong', workerLabel(task) || 'Builder'),
      el('span', [task.stageLabel, 'running ' + elapsed].filter(Boolean).join(' · '), 'desktop-only'),
      el('span', [task.stageLabel, elapsed].filter(Boolean).join(' · '), 'mobile-only'));
    if (task.costText) info.append(el('b', (task.waitingForCapacity ? 'Paused · ' : '') + task.costText, 'worker-cost mobile-only' + (task.waitingForCapacity ? ' warn' : '')));
    if (task.runnerRetrying) nodes.push(el('p', 'Factory hit a temporary error and will retry automatically.', 'quiet'));
    if (task.waitingForCapacity && !task.capacityWait) info.append(el('span', 'Paused until the provider has capacity', 'warn desktop-only'));
    else if (task.commentPending) info.append(el('span', 'Your changes are queued for this round', 'warn'));
    worker.append(smith(task.provider || 'codex', 72, {sleep: Boolean(task.waitingForCapacity)}), info);
    nodes.push(worker);
    const session = sessionUrl(task);
    if (session) {
      const take = el('a', 'Take control · open session ↗ ', 'take-control');
      take.href = session.href;
      take.target = '_blank';
      take.rel = 'noopener noreferrer';
      take.append(el('kbd', 'O'));
      take.dataset.session = '';
      nodes.push(take);
    }
  } else if (task.station === 'blocked') {
    nodes.push(el('p', taskAttention(task), 'blocked-note'));
    if (task.replyId) nodes.push(el('p', 'Reply with any context the runner needs to retry.', 'quiet'));
    else if (linear) nodes.push(el('p', 'Reply on the Linear ticket to retry.', 'quiet'));
  } else if (task.station === 'queued' && (!task.capacityWait || task.runnerRetrying)) {
    nodes.push(el('p', task.runnerRetrying ? 'Factory hit a temporary error and will retry automatically.' :
      task.waitingForCapacity ? 'Waiting for capacity. The router assigns a builder when one is free.' :
      task.pending ? 'Queued. The runner picks this up automatically.' : 'Queued. The router assigns a builder when one has capacity.', 'quiet'));
  } else if (task.station === 'merging') {
    const descriptions = {
      'Approval queued': 'Your approval is queued for the runner.',
      'Retrying': 'Your approval is recorded. Factory will retry automatically.',
      'Checks failed': 'Open the PR to see which checks failed. Factory will continue when the checks pass.',
      'Waiting for checks': 'Your approval is recorded. Factory is waiting for GitHub checks.',
      'Merging': 'The checks passed. Factory is merging the approved revision.'
    };
    nodes.push(el('p', descriptions[mergeStatus(task)], 'quiet'));
  } else if (task.station === 'done' && task.completedAt) {
    nodes.push(el('p', 'Merged ' + ago(task.completedAt) + (task.platform ? ' · built with ' + task.platform : ''), 'quiet'));
  }
  if (task.station !== 'needs' && (pr || linear)) {
    if (pr) links.append(pr);
    if (linear) links.append(linear);
    nodes.push(links);
  }
  const feed = rest.filter(entry => entry.body !== task.review?.proof);
  const pending = pendingComment(task);
  if (pending) feed.push({...pending, pending: true});
  if (feed.length) {
    const list = el('ol', '', 'feed');
    list.setAttribute('aria-label', 'Conversation');
    list.append(...feed.map(message));
    nodes.push(el('div', 'CONVERSATION', 'label'), list);
  }
  return nodes;
}

// Review ids this tab already acted on, so a cancel cannot be sent twice while the runner catches up.
const sentReviews = new Set();
const canReview = task => task?.station === 'needs' && task.review && !task.reviewQueued && !task.commentPending &&
  task.status === 'Awaiting Approval' && !sentReviews.has(task.review.id);
const canReply = task => task?.replyId && ['Needs Input','Blocked'].includes(task.status) &&
  !task.commentPending && !sentReviews.has(task.replyId);

let panelKey;
function drawPanel() {
  const task = selectedTask();
  const color = task ? stationInfo[task.station].color : 'var(--faint)';
  $('panel-dot').style.setProperty('--c', color);
  $('panel-dot').classList.toggle('pulse', task?.station === 'needs');
  $('panel-mode').textContent = task?.status === 'Needs Input' ? 'Needs input' : task ? (task.linkedOnly ? task.status : modes[task.station]) : 'Nothing selected';
  const list = needs();
  $('panel-pos').textContent = task?.station === 'needs' ? (list.indexOf(task) + 1) + ' of ' + list.length : '';
  const body = $('panel-body');
  const scroll = task?.key === panelKey ? body.scrollTop : 0;
  if (task) body.replaceChildren(...detail(task));
  else body.replaceChildren(el('p', snapshot?.synced ? (taskReference() ? 'This task is unavailable.' : 'Pick a card with the arrow keys or click one.') : 'Waiting for the first runner sync.', 'quiet'));
  body.scrollTop = scroll;
  if (task?.key !== panelKey) {
    $('note').value = '';
    $('review-error').textContent = '';
    ui.cancelArmed = null;
  }
  panelKey = task?.key;
  const replying = canReply(task);
  const composer = $('composer');
  composer.hidden = !(canReview(task) || replying);
  const comment = composer.querySelector('[value="comment"]');
  comment.firstChild.textContent = replying ? (task.status === 'Blocked' ? 'Reply & retry ' : 'Send reply ') : 'Request changes ';
  composer.querySelector('[value="approve"]').hidden = Boolean(replying);
  $('note').placeholder = replying ? 'What should the runner know?  R to focus · ⌘Enter send' : 'What should change?  R to focus · ⌘Enter send';
  const cancel = $('cancel');
  cancel.hidden = Boolean(replying);
  const armed = ui.cancelArmed === task?.key;
  cancel.classList.toggle('armed', armed);
  cancel.firstChild.textContent = armed ? 'Press X again ' : 'Cancel ';
}
// ---------- Capacity ----------
const toneColor = {healthy: 'var(--teal)', watch: 'var(--amber)', critical: 'var(--red)', neutral: 'var(--quiet)'};
const windowLabels = {'300 min': '5-hour', '10080 min': 'Weekly', 'five hour': '5-hour', 'seven day': 'Weekly'};
const providers = [['codex', 'Codex'], ['claude', 'Claude Code']];

function capacity(provider) {
  const record = snapshot?.limits?.[provider];
  const now = Date.now();
  const rows = (record?.windows || []).map(window => {
    const label = windowLabels[window.name] || window.name;
    const used = Number.isFinite(window.used) ? Math.max(0, Math.min(100, window.used)) : null;
    const reset = window.reset ? window.reset * 1000 : null;
    const minutes = reset ? (reset - now) / 60000 : Infinity;
    const tone = record.stale ? 'neutral' : capacityTone(used, minutes, label === '5-hour' ? 300 : 10080);
    const left = used === null ? null : 100 - (used === 100 ? 100 : Math.min(99, Math.round(used)));
    const resetText = !Number.isFinite(minutes) ? '' : minutes <= 0 ? 'Reset passed' : duration(Math.ceil(minutes));
    return {label, left, tone, color: toneColor[tone], resetText, exhausted: used >= 100 && minutes > 0};
  });
  const exhausted = rows.filter(row => row.exhausted);
  const status = exhausted.length ? (record.stale ? 'Last reported: ' : 'Limit reached: ') + exhausted.map(row => row.label).join(' and ') :
    record?.unmeasured ? 'Not tracked' : rows.length ? 'Available' : 'No reading';
  const observed = record?.at ? Date.parse(record.at) : NaN;
  const age = Number.isFinite(observed) ? (record.stale ? 'Last read ' : 'Read ') + (minutesSince(observed) ? duration(minutesSince(observed)) + ' ago' : 'just now') : '';
  const waits = snapshot?.quotaWaits?.length || 0;
  const note = [age, waits ? waits + (waits === 1 ? ' run' : ' runs') + ' paused for capacity' : ''].filter(Boolean).join(' · ');
  return {rows, status, warn: exhausted.length > 0, note};
}

function meter(left, color, big) {
  const bar = el('div', '', 'meter' + (big ? ' big' : ''));
  bar.style.setProperty('--tone', color);
  bar.style.setProperty('--pct', Math.max(0, left ?? 0) + '%');
  bar.append(el('i'));
  return bar;
}

function drawDock() {
  for (const [provider, name] of providers) {
    const info = capacity(provider);
    const cell = $('dock-' + provider);
    const main = el('div', '', 'dock-main');
    const top = el('div', '', 'dock-name');
    top.append(el('strong', name), el('span', info.status, info.warn ? 'warn' : ''));
    main.append(top);
    for (const row of info.rows) {
      const line = el('div', '', 'window-row');
      line.style.setProperty('--tone', row.color);
      line.append(el('span', row.label), meter(row.left, row.color),
        el('span', row.left === null ? 'Unknown' : row.left + '%' + (row.resetText && row.left < 100 ? ' · ' + row.resetText : '')));
      main.append(line);
    }
    cell.replaceChildren(icon(provider, ''), main);
    cell.setAttribute('aria-label', name + ' usage: ' + info.status + '. Open token insights');
  }
  const velocity = velocityData('daily');
  const today = velocity.counts.at(-1) || 0;
  const most = Math.max(1, ...velocity.counts);
  const cell = $('dock-velocity');
  const lead = el('div', '', 'velocity-today');
  lead.append(el('b', String(today)), el('span', 'shipped today'));
  const bars = el('div', '', 'mini-bars');
  velocity.keys.forEach((key, i) => {
    const column = el('div');
    const bar = el('i');
    bar.style.height = velocity.counts[i] / most * 100 + '%';
    // Color each day by the project that shipped most, as in the Velocity chart.
    const shipped = velocity.byKey.get(key);
    const top = velocity.projects.map((project, j) => [shipped.filter(task => task.project === project).length, j]).sort((a, b) => b[0] - a[0])[0];
    if (top?.[0]) bar.style.setProperty('--c', palette[top[1] % palette.length]);
    column.append(bar, el('span', String(Number(key.slice(-2)))));
    bars.append(column);
  });
  const week = el('div', '', 'velocity-week');
  const insights = el('span');
  insights.append(el('kbd', 'T'), ' ', el('kbd', 'V'), ' insights');
  week.append(el('span', velocity.total + ' this week'), insights);
  cell.replaceChildren(lead, bars, week);
  cell.setAttribute('aria-label', today + ' shipped today, ' + velocity.total + ' this week. Open velocity');
  // Phone gauges: the tightest window per provider.
  $('gauge').replaceChildren(...providers.map(([provider]) => {
    const rows = capacity(provider).rows.filter(row => row.left !== null);
    const tightest = rows.sort((a, b) => a.left - b.left)[0];
    const line = el('div');
    line.style.setProperty('--tone', tightest?.color || 'var(--quiet)');
    line.append(icon(provider, ''), meter(tightest ? Math.max(3, tightest.left) : 0, tightest?.color || 'var(--quiet)'), el('b', tightest ? tightest.left + '%' : '–'));
    return line;
  }));
  $('rocket-count').textContent = String(today);
}

// ---------- Velocity ----------
function velocityData(period) {
  const done = completions();
  const {usage} = report(snapshot);
  const dates = Object.keys(usage);
  const weekStart = key => {
    const date = new Date(key + 'T12:00:00Z');
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return date.toISOString().slice(0, 10);
  };
  const group = period === 'weekly' ? weekStart : value => value;
  const keys = period === 'weekly' ? [...new Set(dates.map(group))].slice(-4) : dates.slice(-7);
  const byKey = new Map(keys.map(key => [key, []]));
  for (const task of done) byKey.get(group(day(task.completedAt)))?.push(task);
  const projects = [...new Set(done.map(task => task.project))].sort();
  const counts = keys.map(key => byKey.get(key).length);
  return {keys, byKey, projects, counts, total: counts.reduce((a, b) => a + b, 0)};
}

function legend(names, colors) {
  const node = el('div', '', 'legend');
  node.append(...names.map((name, i) => {
    const item = el('span');
    const key = el('i');
    key.style.background = colors[i];
    item.append(key, name);
    return item;
  }));
  return node;
}

function velocityView() {
  const data = velocityData(ui.period);
  if (!data.keys.includes(ui.velocityDate)) ui.velocityDate = data.keys.at(-1);
  const colors = data.projects.map((_, i) => palette[i % palette.length]);
  const chartBox = el('div', '', 'card-box');
  const head = el('div', '', 'box-head');
  const switcher = el('div', '', 'switch');
  for (const [key, label] of [['daily', 'Daily'], ['weekly', 'Weekly']]) {
    const button = el('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(ui.period === key));
    button.onclick = () => { ui.period = key; ui.velocityDate = null; drawInsights(); };
    switcher.append(button);
  }
  head.append(el('strong', 'Completed'), el('span', String(data.counts.reduce((a, b) => a + b, 0)), 'big-count'),
    el('small', ui.period === 'weekly' ? 'past 4 weeks' : 'past 7 days', 'quiet'), switcher);
  const bars = el('div', '', 'bars');
  bars.style.setProperty('--n', data.keys.length);
  bars.setAttribute('role', 'group');
  bars.setAttribute('aria-label', 'Completed work by ' + (ui.period === 'weekly' ? 'week' : 'day'));
  for (const key of data.keys) {
    const items = data.byKey.get(key);
    const button = el('button');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(key === ui.velocityDate));
    button.setAttribute('aria-label', (ui.period === 'weekly' ? 'Week of ' : '') + labelDate(key) + ', ' + items.length + ' completed');
    const stack = el('div', '', 'stack boxes');
    for (const task of items) {
      const box = el('i');
      box.style.background = colors[data.projects.indexOf(task.project)];
      stack.append(box);
    }
    button.append(stack, el('span', ui.period === 'weekly' ? labelDate(key) : String(Number(key.slice(-2)))));
    button.onclick = () => { ui.velocityDate = key; drawInsights(); };
    bars.append(button);
  }
  chartBox.append(head, bars, legend(data.projects, colors));
  const listBox = el('div', '', 'card-box');
  const items = data.byKey.get(ui.velocityDate) || [];
  const heading = el('strong', (ui.period === 'weekly' ? 'Week of ' : '') + labelDate(ui.velocityDate) + ' · shipped', 'desktop-only');
  const today = ui.period === 'daily' && ui.velocityDate === day(new Date());
  listBox.append(heading, el('strong', today ? 'Today' : labelDate(ui.velocityDate), 'mobile-only list-day'));
  const list = el('ul', '', 'shipped');
  list.append(...items.map(task => {
    const item = el('li');
    const text = el('div');
    const cost = Number.isFinite(task.tokens) ? compact.format(task.tokens) + ' tokens' : 'Cost unavailable';
    text.append(el('strong', task.title), el('small', [task.project, task.platform, cost].filter(Boolean).join(' · ')));
    item.append(text);
    const pr = link('PR ↗', task.pr, 'github.com');
    if (pr) item.append(pr);
    return item;
  }));
  if (!items.length) list.append(el('li', 'No completed work in this period.', 'quiet'));
  listBox.append(list);
  const grid = el('div', '', 'insight-grid velocity');
  grid.append(chartBox, listBox);
  return grid;
}

function tokensView() {
  const grid = el('div', '', 'insight-grid tokens');
  for (const [provider, name] of providers) {
    const info = capacity(provider);
    const box = el('div', '', 'card-box' + (info.warn ? ' exhausted' : ''));
    const head = el('div', '', 'box-head');
    head.append(icon(provider, ''), el('strong', name), el('span', info.status, info.warn ? 'warn' : ''));
    box.append(head);
    for (const row of info.rows) {
      const window = el('div', '', 'window');
      window.style.setProperty('--tone', row.color);
      const top = el('div', '', 'window-top');
      top.append(el('span', row.label), el('b', row.left === null ? '–' : row.left + '%' + (desktop.matches ? '' : ' left')));
      window.append(top, meter(row.left, row.color, true), el('small', row.resetText && row.left < 100 ? 'Resets in ' + row.resetText : 'Full'));
      box.append(window);
    }
    if (info.note) box.append(el('span', info.note, 'box-note desktop-only'));
    grid.append(box);
  }
  const note = capacity('codex').note || capacity('claude').note;
  if (note) grid.append(el('span', note, 'box-note mobile-only'));
  // Tokens by model, last 7 days.
  const {usage} = report(snapshot);
  const dates = Object.keys(usage).slice(-7);
  const measured = new Map(dates.map(date => [date, new Map()]));
  for (const event of snapshot.usage) {
    if (!Number.isFinite(event.tokens)) continue;
    const name = modelLabel(event.model) || (event.provider === 'codex' ? 'Codex' : 'Claude Code') + ' · unreported model';
    const values = measured.get(day(event.at));
    if (values) values.set(name, (values.get(name) || 0) + event.tokens);
  }
  const names = [...new Set([...measured.values()].flatMap(values => [...values.keys()]))].sort();
  const colors = names.map((_, i) => 'hsl(' + Math.round((252 + i * 137.508) % 360) + ' 65% 72%)');
  const totals = dates.map(date => [...measured.get(date).values()].reduce((a, b) => a + b, 0));
  const most = Math.max(1, ...totals);
  const box = el('div', '', 'card-box models');
  const head = el('div', '', 'box-head');
  head.append(el('strong', 'Tokens by model'), el('span', '7 days', 'quiet'));
  const bars = el('div', '', 'bars');
  bars.setAttribute('role', 'img');
  bars.setAttribute('aria-label', 'Tokens by model per day: ' + dates.map((date, i) => labelDate(date) + ' ' + compact.format(totals[i])).join(', '));
  dates.forEach((date, i) => {
    const column = el('div');
    const stack = el('div', '', 'stack');
    stack.style.height = totals[i] / most * 100 + '%';
    names.forEach((name, j) => {
      const value = measured.get(date).get(name) || 0;
      if (!value) return;
      const segment = el('i');
      segment.style.flex = String(value);
      segment.style.background = colors[j];
      segment.title = name + ' ' + compact.format(value);
      stack.append(segment);
    });
    column.append(stack, el('span', String(Number(date.slice(-2)))));
    bars.append(column);
  });
  box.append(head, bars, legend(names, colors));
  grid.append(box);
  return grid;
}

function routingView() {
  const list = el('ol', '', 'routes');
  list.append(...(snapshot.routes || []).map(route => {
    const row = el('li');
    row.append(link(route.ticket, route.url, 'linear.app') || el('span', route.ticket, 'mono'),
      el('span', stageName(route.stage) + ' ' + route.round, 'quiet'),
      el('span', route.model, 'mono'), el('span', route.reason),
      el('span', route.triage ? [
        route.triage.mode === 'shadow' ? 'Preview' : '',
        route.triage.effort ? route.triage.effort + ' effort' : 'effort unknown',
        route.triage.tier === 'routine' ? 'standard model' : route.triage.tier ? 'stronger model' : '',
        {would_wait: 'would wait', overridden: 'run now'}[route.triage.capacity],
        {scope: 'would ask about scope', behavior: 'would ask about behavior', investigate: 'would investigate'}[route.triage.readiness],
        Number.isFinite(route.triage.observedTokens) ? compact.format(route.triage.observedTokens) + ' tokens observed' : ''
      ].filter(Boolean).join(' · ') : route.skills?.join(', ') || '', 'quiet'),
      el('time', clock.format(new Date(route.at))));
    return row;
  }));
  if (!list.children.length) list.append(el('li', 'No routing decisions yet.', 'quiet'));
  return list;
}

function drawInsights() {
  if (!$('insights').open || !snapshot) return;
  for (const tab of $('insights').querySelectorAll('[data-tab]')) tab.setAttribute('aria-selected', String(tab.dataset.tab === ui.tab));
  $('sheet-title').textContent = {tokens: 'Usage', velocity: 'Velocity', routing: 'Model routing'}[ui.tab];
  if (ui.tab === 'velocity') {
    $('sheet-title').append(el('b', String(velocityData('daily').total)), el('small', 'shipped · 7 days'));
  }
  $('insight-body').replaceChildren({tokens: tokensView, velocity: velocityView, routing: routingView}[ui.tab]());
}

function openInsights(tab) {
  if (!snapshot) return;
  if ($('insights').open && ui.tab === tab) return closeDialogs();
  closeDialogs();
  ui.tab = tab;
  $('insights').showModal();
  drawInsights();
}
// ---------- Phone floor ----------
const floorOrder = ['needs', 'building', 'blocked', 'queued', 'merging', 'done'];

function drawFloor() {
  const groups = floorOrder.map(key => {
    const all = tasks.filter(task => !task.linkedOnly && task.station === key);
    if (!all.length) return null;
    const station = stationInfo[key];
    const group = el('section', '', 'group');
    group.style.setProperty('--c', station.color);
    const head = el('div', '', 'group-head');
    head.append(el('i'), el('strong', station.label), el('b', String(all.length)));
    const list = el('ol');
    (key === 'done' ? all.slice(0, 2) : all).forEach((task, i) => {
      const row = el('button', '', 'row ' + key + (ui.fresh.has(task.key) ? ' landing' : ''));
      row.type = 'button';
      const figure = el('span', '', 'row-fig');
      figure.append(key === 'building' ? smith(task.provider || 'codex', 34, {sleep: Boolean(task.waitingForCapacity), delay: i * 0.3}) :
        icon(task.provider || 'codex', task.provider ? '' : 'unknown'));
      const main = el('span', '', 'row-main');
      const elapsed = duration(minutesSince(task.startedAt));
      const sub = {
        needs: [task.project, 'waiting ' + (duration(minutesSince(Date.parse(task.updatedAt))) || 'now'), task.costText].filter(Boolean).join(' · '),
        building: [task.runnerRetrying ? 'Retrying automatically' : task.stageLabel, elapsed, task.waitingForCapacity ? 'waiting for capacity' : '', task.costText].filter(Boolean).join(' · '),
        blocked: taskAttention(task),
        queued: task.runnerRetrying ? 'Retrying automatically' : task.waitingForCapacity ? 'Waiting for capacity' : task.project,
        merging: [tagOf(task)[0].toLowerCase(), task.costText].filter(Boolean).join(' · '),
        done: [task.pr && 'PR #' + task.pr.split('/').pop(), ago(task.completedAt), task.costText].filter(Boolean).join(' · ')
      }[key];
      main.append(el('strong', task.title), el('span', sub, key === 'blocked' ? 'bad' : task.waitingForCapacity ? 'warn' : ''));
      const cta = {needs: [task.status === 'Needs Input' ? 'Reply' : 'Review', 'review'],
        blocked: [task.replyId ? 'Reply' : 'View', 'reply']}[key] || ['›', ''];
      row.append(figure, main, el('span', cta[0], 'cta ' + cta[1]));
      row.onclick = () => openSheet(task.key);
      list.append(row);
    });
    group.append(head, list);
    return group;
  }).filter(Boolean);
  if (!groups.length) groups.push(el('p', snapshot?.synced ? 'Nothing in the factory. Tap + to add a task.' : 'Waiting for the first runner sync.', 'empty quiet'));
  $('floor').replaceChildren(...groups);
}

function openSheet(key) {
  writeTaskReference(tasks.find(task => task.key === key));
  showTaskSheet(key);
}

function showTaskSheet(key) {
  ui.sheetKey = key;
  ui.side = 'after';
  ui.replying = false;
  drawSheet();
  if (!$('detail-sheet').open) {
    $('detail-sheet').showModal();
    // Land focus on the content, not the close button, so no ring shows on a tap.
    $('sheet-body').focus({preventScroll: true});
  }
}

function drawSheet() {
  const sheet = $('detail-sheet');
  const task = tasks.find(item => item.key === ui.sheetKey);
  if (!task) {
    if (sheet.open) sheet.close();
    return;
  }
  const head = $('sheet-head');
  const close = el('button', '×', 'sheet-close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.onclick = () => sheet.close();
  const list = needs();
  // Review is a tall sheet with a header; every other task is a short sheet with a grab handle.
  const compact = task.station !== 'needs';
  sheet.classList.toggle('compact', compact);
  const session = sessionUrl(task);
  if (compact) head.replaceChildren(el('span', '', 'grab'));
  else head.replaceChildren(close, el('span', 'REVIEW · ' + (list.indexOf(task) + 1) + ' of ' + list.length, 'label'));
  if (session && !compact) {
    const anchor = el('a', 'Session ↗');
    anchor.href = session.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    head.append(anchor);
  }
  const pr = link('PR ↗', task.pr, 'github.com');
  if (pr && !compact) head.append(pr);
  const body = $('sheet-body');
  const scroll = body.dataset.key === task.key ? body.scrollTop : 0;
  const draft = body.dataset.key === task.key ? $('sheet-reply')?.value : undefined;
  body.replaceChildren(...detail(task));
  body.dataset.key = task.key;
  body.scrollTop = scroll;
  const actions = $('sheet-actions');
  actions.className = 'sheet-actions';
  actions.replaceChildren();
  const replyToRunner = canReply(task);
  if (canReview(task) || replyToRunner) {
    if (ui.replying) {
      const reply = el('textarea', '', 'sheet-reply');
      reply.rows = 3;
      reply.maxLength = 4000;
      reply.placeholder = replyToRunner ? 'What should the runner know?' : 'What should change? Use the mic to dictate.';
      reply.setAttribute('aria-label', replyToRunner ? 'Reply to the runner' : 'Requested changes');
      reply.id = 'sheet-reply';
      body.append(reply);
      if (draft === undefined) requestAnimationFrame(() => reply.focus());
      else reply.value = draft;
    }
    const changes = el('button', ui.replying ? 'Send' : replyToRunner ? 'Reply' : 'Changes', replyToRunner ? 'btn primary' : 'btn');
    changes.type = 'button';
    changes.onclick = () => {
      if (!ui.replying) { ui.replying = true; return drawSheet(); }
      const note = $('sheet-reply')?.value.trim();
      if (!note) return $('sheet-reply')?.focus();
      review(task, 'comment', note, 'left');
    };
    const approve = el('button', ui.replying ? 'Cancel' : 'Approve & merge', 'btn primary');
    approve.type = 'button';
    approve.onclick = () => {
      if (ui.replying) { ui.replying = false; return drawSheet(); }
      review(task, 'approve', '', 'right');
    };
    actions.append(changes);
    if (!replyToRunner || ui.replying) actions.append(approve);
  } else if (task.station === 'building' && session) {
    actions.classList.add('stack');
    const take = el('a', 'Take control · open in T3 ↗', 'btn primary');
    take.href = session.href;
    take.target = '_blank';
    take.rel = 'noopener noreferrer';
    actions.append(take);
  } else if (task.station === 'blocked') {
    const reply = link('Reply in Linear ↗', task.url, 'linear.app');
    if (reply) {
      reply.className = 'btn primary';
      actions.append(reply);
    }
  }
}

/** After resolving a review on the phone, slide the sheet away and load the next one. */
function flySheet(direction) {
  const sheet = $('detail-sheet');
  if (!sheet.open) return;
  sheet.classList.add(direction === 'left' ? 'fly-left' : 'fly-right');
  setTimeout(() => {
    sheet.classList.remove('fly-left', 'fly-right');
    const next = needs().find(task => task.key !== ui.sheetKey && canReview(task));
    if (next) openSheet(next.key);
    else sheet.close();
  }, 380);
}
// ---------- Selection ----------
const taskReference = () => new URL(location.href).searchParams.get('task');
const taskCandidates = () => [...(snapshot?.tasks || snapshot?.attention || []), ...pendingTasks];
const taskAtAddress = () => findTaskByReference(taskCandidates(), taskReference());

function referenceForTask(task) {
  if (!task) return;
  const label = taskLabel(task);
  const match = label && findTaskByReference(taskCandidates(), label);
  return match && keyOf(match) === task.key ? label : task.id;
}

function writeTaskReference(task, {replace = false} = {}) {
  const reference = referenceForTask(task);
  if ((reference || null) === taskReference()) return;
  const url = new URL(location.href);
  if (reference) url.searchParams.set('task', reference);
  else url.searchParams.delete('task');
  if (replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
}

function selectFromAddress() {
  const reference = taskReference();
  const linked = taskAtAddress();
  const task = linked && tasks.find(item => item.key === keyOf(linked));
  if (task) {
    writeTaskReference(task, {replace: true});
    if (ui.selected !== task.key) ui.panel = true;
    select(task.key);
    if (!desktop.matches && ui.sheetKey !== task.key) showTaskSheet(task.key);
    if (desktop.matches && $('detail-sheet').open) {
      ui.sheetKey = null;
      $('detail-sheet').close();
    }
    return;
  }
  if (reference) ui.selected = null;
  if ($('detail-sheet').open) {
    ui.sheetKey = null;
    $('detail-sheet').close();
  }
}

function select(key) {
  if (ui.selected !== key) {
    ui.side = 'after';
    ui.cancelArmed = null;
  }
  ui.selected = key;
  const task = selectedTask();
  if (task) ui.column = ORDER.indexOf(task.station);
}
function jump(index) {
  ui.column = index;
  const first = inStation(ORDER[index])[0];
  ui.selected = null;
  if (first) select(first.key);
  writeTaskReference(selectedTask(), {replace: true});
  drawAll();
}
function nav(dc, dr) {
  let column = cursorColumn();
  const current = selectedTask();
  if (dc) {
    column = (column + dc + 6) % 6;
    const list = inStation(ORDER[column]);
    const row = current ? Math.min(Math.max(0, inStation(current.station).indexOf(current)), list.length - 1) : 0;
    ui.column = column;
    ui.selected = null;
    if (list.length) select(list[Math.max(0, row)].key);
    writeTaskReference(selectedTask(), {replace: true});
    return drawAll();
  }
  const list = inStation(ORDER[column]);
  if (!list.length) return;
  const row = current ? list.indexOf(current) : -1;
  select(list[Math.max(0, Math.min(list.length - 1, row + dr))].key);
  writeTaskReference(selectedTask(), {replace: true});
  drawAll();
}
function needNav(direction) {
  const list = needs();
  if (!list.length) return toast('Nothing needs you');
  const current = selectedTask();
  const index = current?.station === 'needs' ? list.indexOf(current) : -1;
  select(list[(index + direction + list.length) % list.length].key);
  writeTaskReference(selectedTask(), {replace: true});
  ui.panel = true;
  drawAll();
}
function drawDetailViews() {
  drawPanel();
  if ($('detail-sheet').open) drawSheet();
}

// ---------- Commands ----------
async function submitCommand(command) {
  const response = await fetch('/api/tasks', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(command), signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || 'Could not queue the request. Try again.');
  }
}

let reviewAttempt;
let reviewBusy = false;
async function review(task, action, note, fly) {
  const replyToRunner = action === 'comment' && canReply(task);
  if (reviewBusy || !(canReview(task) || replyToRunner)) return;
  if (action === 'comment' && !note) {
    $('note').focus();
    return toast(replyToRunner ? 'Write a reply first' : 'Write what should change first');
  }
  reviewBusy = true;
  $('review-error').textContent = '';
  try {
    const reviewId = replyToRunner ? task.replyId : task.review.id;
    const command = {action, taskId: task.id, reviewId, note};
    const key = JSON.stringify(command);
    if (reviewAttempt?.key !== key) reviewAttempt = {key, id: crypto.randomUUID()};
    await submitCommand({...command, id: reviewAttempt.id});
    if (action === 'comment') {
      pendingComments[task.id] = {id: reviewAttempt.id, reviewId, author: 'You', body: note, createdAt: new Date().toISOString()};
      savePendingComments();
    }
    if (action === 'approve') {
      pendingApprovals[task.id] = {reviewId};
      savePendingApprovals();
    }
    reviewAttempt = null;
    blip(action === 'approve' ? 'approve' : 'move');
    toast({approve: 'Approved ' + taskLabel(task) + ' · queued to merge', comment: replyToRunner ? 'Reply queued for the runner' : 'Changes requested · back to the builder',
      cancel: 'Cancel queued for ' + (taskLabel(task) || 'the task')}[action]);
    $('note').value = '';
    ui.cancelArmed = null;
    sentReviews.add(reviewId);
    const next = needs().find(item => item.key !== task.key && canReview(item));
    drawAll();
    if (desktop.matches && next) { select(next.key); writeTaskReference(next, {replace: true}); drawAll(); }
    if (fly) flySheet(fly);
    void refresh();
  } catch (error) {
    if (desktop.matches) $('review-error').textContent = error.message;
    else toast(error.message);
  } finally {
    reviewBusy = false;
  }
}

$('composer').addEventListener('submit', event => {
  event.preventDefault();
  const task = selectedTask();
  const action = event.submitter?.value || 'comment';
  if (action === 'cancel') return armCancel();
  review(task, action, $('note').value.trim());
});
$('note').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    review(selectedTask(), 'comment', $('note').value.trim());
  }
});
function armCancel() {
  const task = selectedTask();
  if (!canReview(task)) return;
  if (ui.cancelArmed !== task.key) {
    ui.cancelArmed = task.key;
    drawPanel();
    return toast('Press X again to cancel ' + (task.identifier || 'this task'));
  }
  review(task, 'cancel', $('note').value.trim());
}

// ---------- New task ----------
let createId;
function openPalette() {
  if (!snapshot?.projects?.length) return;
  closeDialogs();
  $('task-error').textContent = '';
  createId = crypto.randomUUID();
  ui.project = Math.min(ui.project, snapshot.projects.length - 1);
  drawProjects();
  $('task-dialog').showModal();
  $('task-description').focus();
}
function drawProjects() {
  $('task-projects').replaceChildren(...snapshot.projects.map((project, i) => {
    const button = el('button', project.name + ' ');
    button.type = 'button';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(i === ui.project));
    if (i < 9) button.append(el('kbd', '⌘' + (i + 1)));
    button.onclick = () => { ui.project = i; drawProjects(); };
    return button;
  }));
}
$('task-media').addEventListener('change', () => {
  const count = $('task-media').files.length;
  $('attach-count').textContent = count ? count + (count === 1 ? ' file' : ' files') : '';
});
$('task-description').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && desktop.matches) {
    event.preventDefault();
    $('task-form').requestSubmit();
  }
});
$('task-form').addEventListener('submit', async event => {
  event.preventDefault();
  const taskForm = event.currentTarget;
  const button = taskForm.querySelector('[type=submit]');
  if (button.disabled) return;
  button.disabled = true;
  $('task-error').textContent = '';
  try {
    const form = new FormData(taskForm);
    const description = String(form.get('description') || '').trim();
    if (!description) throw new Error('Describe what the factory should do.');
    const title = String(form.get('title') || '').trim() || description.split(/[.\n!?]/)[0].trim().slice(0, 60) || description.slice(0, 60);
    const project = snapshot.projects[ui.project].name;
    const files = [...$('task-media').files];
    if (files.length > 3 || files.reduce((sum, file) => sum + file.size, 0) > 150000) throw new Error('Choose up to 3 media files totaling 150 KB or less.');
    const attachments = await Promise.all(files.map(file => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read attachment.'));
      reader.onload = () => resolve({name: file.name, type: file.type, data: reader.result.split(',')[1]});
      reader.readAsDataURL(file);
    })));
    await submitCommand({description, title, project, attachments, action: 'create', id: createId});
    pendingTasks.unshift({id: createId, title, project, description, status: 'Ready for AI', pending: true, queuedAt: Date.now()});
    savePendingTasks();
    ui.fresh.add(createId);
    setTimeout(() => ui.fresh.delete(createId), 700);
    blip('add');
    toast('Queued · ' + project);
    taskForm.reset();
    $('attach-count').textContent = '';
    $('task-dialog').close();
    drawAll();
    void refresh();
  } catch (error) {
    $('task-error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
// ---------- Crane ----------
const craneControl = makeCrane($('crane'), {
  lift(key) {
    const flight = ui.flights.get(key);
    if (flight) flight.phase = 'carry';
    drawColumns();
  },
  drop(key) {
    ui.flights.delete(key);
    ui.fresh.add(key);
    blip('move');
    drawColumns();
    setTimeout(() => ui.fresh.delete(key), 600);
  }
});

function detectMoves() {
  const now = new Map(tasks.filter(task => !task.linkedOnly).map(task => [task.key, task.station]));
  if (ui.previous && desktop.matches) {
    for (const task of tasks) {
      const before = ui.previous.get(task.key);
      if (task.linkedOnly || !before || before === task.station || ui.flights.has(task.key)) continue;
      ui.flights.set(task.key, {from: before, phase: 'wait'});
      craneControl.move({key: task.key, id: task.identifier, title: task.title, from: ORDER.indexOf(before), to: ORDER.indexOf(task.station)});
    }
  }
  ui.previous = now;
}

// ---------- Draw ----------
function drawAll() {
  if (!snapshot) return;
  tasks = buildTasks();
  detectMoves();
  if (ui.selected && !selectedTask()) ui.selected = null;
  if (taskReference()) selectFromAddress();
  if (!ui.selected && desktop.matches && !taskReference()) {
    const first = needs()[0] || inStation(ORDER[ui.column])[0];
    if (first) select(first.key);
  }
  drawHeader();
  drawColumns();
  drawPanel();
  drawDock();
  drawFloor();
  if ($('detail-sheet').open) drawSheet();
  drawInsights();
}

function closeDialogs() {
  for (const id of ['task-dialog', 'insights', 'help']) if ($(id).open) $(id).close();
}

// ---------- Refresh ----------
let refreshing = false;
let waitingForSnapshot = true;
let lastRefresh = 0;
function notice(text, {signIn = false, retry = false} = {}) {
  $('notice').hidden = !text;
  $('dashboard-message').textContent = text || '';
  $('sign-in').hidden = !signIn;
  if (signIn) {
    const login = new URL('/api/auth/login', location.origin);
    if (taskReference()) login.searchParams.set('task', taskReference());
    $('sign-in').href = login;
  }
  $('retry').hidden = !retry;
}
function setLive(live, label) {
  $('live').dataset.live = String(live);
  $('live').title = label;
  $('live').setAttribute('aria-label', label);
}
async function refresh() {
  if (refreshing || document.visibilityState === 'hidden') return;
  refreshing = true;
  lastRefresh = Date.now();
  try {
    const response = await fetch('/api/snapshot', {cache: 'no-store', signal: AbortSignal.timeout(12000)});
    if (response.status === 401 && response.headers.get('content-type')?.includes('application/json')) {
      const error = await response.json();
      if (error.localLogin) {
        snapshot = undefined;
        setLive(false, 'Open Factory from the runner host.');
        notice('Run python3 runner/install.py --open to sign in.');
        $('new-task').disabled = $('fab').disabled = true;
        return;
      }
      if (error.login === '/api/auth/login') {
        snapshot = undefined;
        setLive(false, 'Sign in to view your factory.');
        notice('Sign in to view your factory.', {signIn: true});
        $('new-task').disabled = $('fab').disabled = true;
        return;
      }
    }
    if (response.status === 202) {
      waitingForSnapshot = true;
      setLive(false, 'Waiting for the runner to sync…');
      notice('Connecting to the factory. This can take up to a minute.');
      return;
    }
    if (!response.ok) throw new Error('Snapshot unavailable');
    const data = await response.json();
    if (![data.attention, data.prs, data.usage].every(Array.isArray)) throw new Error('Invalid snapshot');
    snapshot = data;
    waitingForSnapshot = !data.synced || Date.now() - Date.parse(data.synced) > 90000;
    notice('');
    $('new-task').disabled = $('fab').disabled = !snapshot.projects?.length;
    drawAll();
    const live = Boolean(snapshot.synced) && Date.now() - Date.parse(snapshot.synced) < 4 * 60 * 1000;
    setLive(live, snapshot.synced ? (live ? 'Live · last sync ' : 'Out of date · last sync ') + time.format(new Date(snapshot.synced)) : 'Waiting for runner sync');
  } catch {
    setLive(false, snapshot?.synced ? 'Refresh failed · last sync ' + time.format(new Date(snapshot.synced)) : 'Couldn’t load factory data.');
    notice('Live data is temporarily unavailable.', {retry: true});
  } finally {
    refreshing = false;
  }
}

// ---------- Keyboard ----------
const helpGroups = [
  ['MOVE', [['← →', 'Column'], ['↑ ↓', 'Card'], ['1–6', 'Jump to station'], ['J / K', 'Next / prev needs-you'], ['T V M', 'Tokens · Velocity · Routing'], ['P', 'Show / hide panel']]],
  ['ACT', [['N  ⌘K', 'New task'], ['A', 'Approve & merge'], ['R  ⏎', 'Request changes'], ['⌘⏎', 'Send'], ['O', 'Open live session'], ['X X', 'Cancel request']]],
  ['PROOF', [['B', 'Before ↔ after'], ['Space', 'Play / pause video'], ['S', 'Sound on / off'], ['Esc', 'Close / leave field']]]
];
$('help-grid').replaceChildren(...helpGroups.map(([name, keys]) => {
  const group = el('div');
  const list = el('ul');
  list.append(...keys.map(([key, text]) => {
    const item = el('li');
    item.append(el('kbd', key), el('span', text));
    return item;
  }));
  group.append(el('h3', name), list);
  return group;
}));

document.addEventListener('keydown', event => {
  const key = event.key, mod = event.metaKey || event.ctrlKey;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (mod && key.toLowerCase() === 'k') { event.preventDefault(); return openPalette(); }
  if ($('task-dialog').open) {
    if (mod && /^[1-9]$/.test(key) && snapshot.projects[key - 1]) { event.preventDefault(); ui.project = key - 1; drawProjects(); }
    if (mod && key.toLowerCase() === 'u') { event.preventDefault(); $('task-media').click(); }
    return;
  }
  if (typing) {
    if (key === 'Escape') document.activeElement.blur();
    return;
  }
  if (!desktop.matches || mod || event.altKey) return;
  if (key === '?') { const open = $('help').open; closeDialogs(); if (!open) $('help').showModal(); return; }
  if (/^[tvm]$/i.test(key)) return openInsights({t: 'tokens', v: 'velocity', m: 'routing'}[key.toLowerCase()]);
  if ($('help').open || $('insights').open || !snapshot) return;
  const task = selectedTask();
  switch (key) {
    case 'n': case 'N': event.preventDefault(); return openPalette();
    case 's': ui.sound = !ui.sound; localStorage.setItem('factory-sound', ui.sound ? 'on' : 'off'); return drawHeader();
    case 'ArrowLeft': case 'h': event.preventDefault(); return nav(-1, 0);
    case 'ArrowRight': case 'l': event.preventDefault(); return nav(1, 0);
    case 'ArrowUp': event.preventDefault(); return nav(0, -1);
    case 'ArrowDown': event.preventDefault(); return nav(0, 1);
    case 'j': return needNav(1);
    case 'k': return needNav(-1);
    case 'a': if (canReview(task)) review(task, 'approve', ''); return;
    case 'r': case 'Enter':
      if (!ui.panel) { ui.panel = true; drawHeader(); }
      if (canReview(task) || canReply(task)) { event.preventDefault(); $('note').focus(); }
      return;
    case 'x': return armCancel();
    case 'p': case '\\': ui.panel = !ui.panel; return drawHeader();
    case 'o': { const session = task && sessionUrl(task); if (session) window.open(session.href, '_blank', 'noopener'); return; }
    case 'b': if (task?.station === 'needs') { ui.side = ui.side === 'after' ? 'before' : 'after'; drawPanel(); } return;
    case ' ': {
      const video = $('panel-body').querySelector('video');
      if (video) { event.preventDefault(); video.paused ? video.play() : video.pause(); }
      return;
    }
    default:
      if (/^[1-6]$/.test(key)) jump(Number(key) - 1);
  }
});

// ---------- Wiring ----------
$('new-task').onclick = openPalette;
$('fab').onclick = openPalette;
$('help-open').onclick = () => $('help').showModal();
$('panel-open').onclick = () => { ui.panel = true; drawHeader(); };
$('panel-close').onclick = () => { ui.panel = false; drawHeader(); };
$('prev-need').onclick = () => needNav(-1);
$('next-need').onclick = () => needNav(1);
$('sound').onclick = () => { ui.sound = !ui.sound; localStorage.setItem('factory-sound', ui.sound ? 'on' : 'off'); drawHeader(); };
$('gauge').onclick = () => openInsights('tokens');
$('rocket').onclick = () => openInsights('velocity');
for (const cell of document.querySelectorAll('[data-insight]')) cell.onclick = () => openInsights(cell.dataset.insight);
for (const tab of document.querySelectorAll('[data-tab]')) tab.onclick = () => { ui.tab = tab.dataset.tab; drawInsights(); };
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
}
$('detail-sheet').addEventListener('close', () => {
  if ($('detail-sheet').open) return;
  if (ui.sheetKey) writeTaskReference(null, {replace: true});
  ui.sheetKey = null;
  ui.replying = false;
});
window.addEventListener('popstate', () => {
  if (!snapshot) return;
  ui.selected = null;
  if (!taskReference()) selectFromAddress();
  drawAll();
});
$('retry').onclick = refresh;
desktop.addEventListener('change', drawAll);

const localLaunch = /^#open=(\d{10}\.[A-Za-z0-9_-]{43})$/.exec(location.hash);
if (localLaunch && location.hostname === '127.0.0.1') {
  history.replaceState(null, '', location.pathname + location.search);
  try {
    await fetch('/api/local-session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({key: localLaunch[1]}),
      signal: AbortSignal.timeout(12000)
    });
  } catch {}
}
refresh();
setInterval(() => {
  const awaitingFeedback = Object.keys(pendingComments).length > 0;
  const interval = awaitingFeedback ? 5000 : waitingForSnapshot ? 15000 : 60000;
  if (document.visibilityState === 'visible' && Date.now() - lastRefresh >= interval) void refresh();
}, 5000);
// Elapsed times and "needs you" ages tick once a minute without a refetch.
setInterval(() => { if (snapshot && !craneControl.busy) drawAll(); }, 60000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
});
