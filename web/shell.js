const panel = document.querySelector('#task-panel');
const directory = document.querySelector('#directory');
const alertBox = document.querySelector('#intent-alerts');
const message = document.querySelector('#page-message');
const person = document.body.dataset.person;
const day = document.querySelector('#day').value;
const nav = document.querySelector('nav');
const features = {
  book: () => import('./reserve.js'),
  intent: () => import('./intent.js'),
  tickets: () => import('./receipts.js'),
  staff: () => import('./maintenance.js'),
  shift: () => import('./shift.js'),
};
let activeController;
let view;
let changed = false;
let currentTicket;

async function request(url, signal, data) {
  const response = await fetch(url, {
    signal,
    ...(data === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
  });
  const value = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(value.message ?? '服务暂不可用'), { code: value.code, details: value.details });
  }
  return value;
}

function localApi(signal) {
  const root = '/api/residents/' + encodeURIComponent(person);
  const staff = '/api/maintenance';
  const read = url => request(url, signal);
  const post = (url, data, submission = crypto.randomUUID()) => {
    changed = true;
    return request(url, signal, { request: submission, ...data });
  };
  return {
    slots: () => read(root + '/availability?day=' + encodeURIComponent(day)),
    tickets: () => read(root + '/tickets'),
    ticket: ticket => read(root + '/tickets/' + encodeURIComponent(ticket)),
    book: (choice, token) => post(root + '/book', choice, token),
    openIntent: (choice, token) => post(root + '/intents', choice, token),
    intents: () => read(root + '/intents'),
    intent: intent => read(root + '/intents/' + encodeURIComponent(intent)),
    abandonIntent: (intent, token) => post(root + '/intents/' + encodeURIComponent(intent), {}, token),
    cancel: (ticket, revision, token) => post(root + '/cancel/' + encodeURIComponent(ticket), { revision }, token),
    move: (ticket, revision, choice, token) => post(root + '/move/' + encodeURIComponent(ticket), { revision, ...choice }, token),
    maintenance: () => read(staff),
    handoff: () => read('/api/handoff?day=' + encodeURIComponent(day)),
    handoffUrl: '/api/handoff/export?day=' + encodeURIComponent(day),
    stop: (data, token) => post(staff, data, token),
    reopen: (id, reason, token) => post(staff + '/' + encodeURIComponent(id), { reason }, token),
  };
}

function go(section, args) {
  const id = args?.ticket ? 'tickets/' + args.ticket
    : args?.intent ? 'intent/' + args.intent
    : section;
  if (location.hash !== '#' + id) history.pushState(null, '', '#' + id);
  return render(section, args);
}

async function availability(api, active) {
  const data = await api.slots();
  if (!active()) return;
  for (const room of data.rooms) {
    const article = directory.querySelector('[data-place="' + room.id + '"]');
    for (const slot of room.slots) {
      const control = article.querySelector('[data-start="' + slot.start + '"]');
      control.disabled = !room.eligible || slot.free < 1;
      control.previousElementSibling.textContent =
        slot.expired ? '已开始' : slot.stopped ? '停机' : slot.free ? '余 ' + slot.free + ' 台' : '已约满';
    }
  }
  changed = false;
}

async function refreshAlerts(api, active) {
  let records;
  try {
    records = await api.intents();
  } catch {
    return;
  }
  if (!active()) return;
  alertBox.replaceChildren();
  for (const item of records) {
    if (item.state === 'abandoned') continue;
    const d = item.intent;
    const card = document.createElement('p');
    card.className = 'intent-card';
    card.dataset.intent = d.id;
    const span = document.createElement('span');
    span.textContent = '续办 ' + d.id + ' ' + item.roomName + ' ' + d.day + ' ' +
      d.start + ' ' + item.label;
    card.innerHTML = '<button type="button" class="primary" data-act="resume">续办</button>' +
      (item.state === 'open' || item.state === 'full' || item.state === 'stopped' ||
       item.state === 'past' || item.state === 'unavailable'
        ? '<button type="button" data-act="leave">放弃</button>' : '');
    card.prepend(span);
    alertBox.append(card);
  }
}

alertBox.addEventListener('click', async event => {
  const control = event.target.closest('button[data-act]');
  const card = event.target.closest('.intent-card');
  if (!control || !card) return;
  const id = card.dataset.intent;
  if (control.dataset.act === 'resume') return go('intent', { intent: id });
  control.disabled = true;
  const signal = activeController.signal;
  try {
    await localApi(signal).abandonIntent(id, crypto.randomUUID());
    changed = true;
    await refreshAlerts(localApi(signal), () => !signal.aborted);
  } catch (error) {
    control.disabled = false;
    const note = document.createElement('p');
    note.role = 'alert';
    note.textContent = error.message || '放弃失败';
    card.append(note);
  }
});
async function render(section = 'availability', args = {}) {
  activeController?.abort();
  activeController = new AbortController();
  const { signal } = activeController;
  const active = () => !signal.aborted;
  const api = localApi(signal);
  view = section;
  for (const link of nav.querySelectorAll('a')) {
    if (link.dataset.section === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  currentTicket = section === 'tickets' ? args.ticket : undefined;
  const showDirectory = section === 'availability';
  directory.hidden = !showDirectory;
  panel.hidden = showDirectory;
  panel.dataset.state = 'loading';
  panel.replaceChildren();
  alertBox.replaceChildren();
  message.textContent = showDirectory && !changed ? '' : '正在加载';
  try {
    if (showDirectory) {
      if (changed) await availability(api, active);
      if (active()) await refreshAlerts(api, active);
    } else {
      const module = await features[section]();
      if (!active()) return;
      const rooms = JSON.parse(document.querySelector('#campus-rooms').textContent);
      await module.mount({
        panel, api, day, person, rooms, active, args,
        changed: () => { changed = true; },
        go,
      });
    }
    if (!active()) return;
    panel.dataset.state = section;
    message.textContent = '';
    performance.mark('campus:' + section + ':ready');
  } catch (error) {
    if (!active()) return;
    message.replaceChildren(Object.assign(document.createElement('p'), {
      textContent: error.message, role: 'alert',
    }));
    panel.dataset.state = 'error';
  }
}

function fromHash() {
  const hash = location.hash;
  const intentMatch = hash.match(/^#intent\/(I\d+)$/);
  if (intentMatch) return render('intent', { intent: intentMatch[1] });
  const match = hash.match(/^#(tickets|staff|shift)(?:\/(T\d+))?$/);
  return match ? render(match[1], { ticket: match[2] }) : render('availability');
}

nav.addEventListener('click', event => {
  const section = event.target.closest('[data-section]')?.dataset.section;
  if (!section || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  if (view !== section || currentTicket) go(section);
});

directory.addEventListener('click', event => {
  const control = event.target.closest('[data-book]');
  if (!control || control.disabled) return;
  const { room, day, start } = control.dataset;
  render('book', { room, day, start });
});

window.addEventListener('popstate', fromHash);
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    changed = true;
    fromHash();
  }
});
fromHash();
