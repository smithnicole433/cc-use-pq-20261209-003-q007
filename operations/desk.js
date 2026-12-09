import { canEnter, conflict, denied, invalid, isFuture, readIntentId, readReason, readRevision, readServiceDay, roomOf } from '../campus/roster.js';
import { readSubmission, serviceDates, studentOf, unknown } from '../campus/roster.js';
import { randomUUID } from 'node:crypto';
import { handoff } from './handoff.js';
import { allowBooking, alternatives, bookingInput, findReservation, inventory, stopInput } from './capacity.js';

function ticketOf(state, student, id) {
  const ticket = state.tickets.find(item => item.id === id && item.student === student);
  if (!ticket) throw unknown('ticket', '没有找到此预约');
  return ticket;
}

function stopOf(state, id) {
  const stop = state.stops.find(item => item.id === id);
  if (!stop) throw unknown('maintenance', '没有找到此停机单');
  return stop;
}

function intentOf(state, student, id) {
  const intent = state.intents.find(item => item.id === id && item.student === student);
  if (!intent) throw unknown('intent', '没有找到此办理意图');
  return intent;
}

function receiptOf(state, student, token) {
  const receipt = state.receipts[student + '/' + token];
  if (receipt?.signature.startsWith('["book"')) return receipt;
  return null;
}

const intentLabels = {
  open: '尚未提交，可续办',
  full: '时段已约满',
  stopped: '时段正在停机',
  past: '时段已经开始',
  unavailable: '时段已不可用',
  booked: '原操作已经成功',
  replaced: '选择已被另一处办理替换',
  abandoned: '办理意图已放弃',
};

function describeIntent(state, intent, clock) {
  const room = inventory(state, studentOf(intent.student), intent.day, clock)
    .find(place => place.id === intent.room);
  const receipt = receiptOf(state, intent.student, intent.token);
  const ticket = receipt
    ? state.tickets.find(item => item.id === receipt.result.ticket.id && item.student === intent.student)
    : undefined;
  if (ticket) {
    return {
      intent: structuredClone(intent), state: 'booked', label: intentLabels.booked,
      roomName: room?.name ?? intent.room, ticket: structuredClone(ticket), slot: null,
    };
  }
  if (intent.status === 'abandoned') {
    return {
      intent: structuredClone(intent), state: 'abandoned', label: intentLabels.abandoned,
      roomName: room?.name ?? intent.room, ticket: null, slot: null,
    };
  }
  const replacement = findReservation(state, intent.student, intent.day);
  if (replacement) {
    return {
      intent: structuredClone(intent), state: 'replaced', label: intentLabels.replaced,
      roomName: room?.name ?? intent.room, ticket: structuredClone(replacement), slot: null,
    };
  }
  const detail = room?.slots.find(item => item.start === intent.start) ?? null;
  const stateName = !detail ? 'unavailable'
    : detail.expired ? 'past' : detail.stopped ? 'stopped' : detail.free < 1 ? 'full' : 'open';
  return {
    intent: structuredClone(intent), state: stateName, label: intentLabels[stateName],
    roomName: room?.name ?? intent.room, ticket: null,
    slot: detail && { free: detail.free, stopped: detail.stopped, expired: detail.expired },
  };
}

function history(ticket, type, time, data) {
  ticket.revision++;
  ticket.history.push({ revision: ticket.revision, type, time, ...data });
}

const position = item => ({ room: item.room, day: item.day, start: item.start });

function requireRevision(ticket, expected) {
  if (ticket.revision !== expected) {
    throw conflict('stale-ticket', '预约已更新，请重新查看', {
      ticket: ticket.id, actual: ticket.revision, expected,
    });
  }
}

function liveTicket(ticket, clock) {
  if (ticket.status === 'cancelled') throw conflict('cancelled', '预约已经取消');
  if (!isFuture(ticket.day, ticket.start, clock) && ticket.status === 'booked') {
    throw conflict('past', '预约时段已经开始');
  }
}

export class Desk {
  constructor(journal, clock = () => new Date()) {
    this.journal = journal;
    this.clock = clock;
  }

  dates() {
    return serviceDates(this.clock);
  }

  browse(student, day) {
    const person = studentOf(student);
    readServiceDay(day, this.clock);
    return this.journal.read(state => ({
      student: person, day, generation: state.generation,
      rooms: inventory(state, person, day, this.clock),
    }));
  }

  tickets(student) {
    studentOf(student);
    return this.journal.read(state => state.tickets.filter(ticket => ticket.student === student).reverse());
  }

  ticket(student, id) {
    studentOf(student);
    return this.journal.read(state => {
      const ticket = ticketOf(state, student, id);
      return { ticket, alternatives: alternatives(state, ticket, this.clock) };
    });
  }

  handoff(day) {
    readServiceDay(day, this.clock);
    return this.journal.read(state => handoff(state, day, this.clock));
  }

  stops() {
    return this.journal.read(state => state.stops.slice().reverse());
  }

  intents(student) {
    studentOf(student);
    return this.journal.read(state => state.intents
      .filter(intent => intent.student === student)
      .reverse()
      .map(intent => describeIntent(state, intent, this.clock)));
  }

  intent(student, id) {
    studentOf(student);
    readIntentId(id);
    return this.journal.read(state => describeIntent(state, intentOf(state, student, id), this.clock));
  }

  async submit(actor, body, operation, target) {
    const request = readSubmission(body.request);
    const parameters = this.parameters(operation, body);
    const signature = JSON.stringify([operation, target, parameters]);
    const { replayed, previous } = await this.journal.transact(actor, request, signature,
      state => this.apply(state, actor, operation, target, parameters, request));
    if (previous.signature !== signature) {
      throw conflict('request-conflict', '同一操作编号已用于不同请求');
    }
    return { ...previous.result, generation: previous.generation, replayed };
  }

  parameters(operation, body) {
    switch (operation) {
      case 'book': return { choice: bookingInput(body) };
      case 'cancel': return { revision: readRevision(body.revision) };
      case 'move': return { revision: readRevision(body.revision), choice: bookingInput(body) };
      case 'stop': return { ...stopInput(body), reason: readReason(body.reason) };
      case 'reopen': return { reason: readReason(body.reason) };
      case 'open-intent': return { choice: bookingInput(body) };
      case 'abandon-intent': return {};
      default: throw invalid('operation', '找不到此操作');
    }
  }

  apply(state, actor, operation, target, parameters, request) {
    const time = this.clock().toISOString();
    if (operation === 'stop' || operation === 'reopen') {
      if (actor !== 'staff') throw denied('operator', '请使用运营入口');
      if (operation === 'stop') return this.#stop(state, parameters, time);
      return this.#reopen(state, target, parameters, time);
    }
    studentOf(actor);
    if (operation === 'open-intent') {
      readServiceDay(parameters.choice.day, this.clock);
      return this.#openIntent(state, actor, parameters.choice, time);
    }
    if (operation === 'abandon-intent') return this.#abandonIntent(state, actor, target, time);
    if (operation === 'book') {
      readServiceDay(parameters.choice.day, this.clock);
      this.#bindIntentToken(state, actor, request, parameters.choice);
      return this.#book(state, actor, parameters.choice, time);
    }
    const ticket = ticketOf(state, actor, target);
    requireRevision(ticket, parameters.revision);
    liveTicket(ticket, this.clock);
    if (operation === 'cancel') {
      ticket.status = 'cancelled';
      history(ticket, 'cancel', time, { at: position(ticket) });
      return { ticket };
    }
    if (ticket.status !== 'displaced') throw conflict('move-state', '只调整受停机影响的预约');
    if (parameters.choice.day !== ticket.day) throw conflict('move-date', '请选择同一服务日的替代时段');
    allowBooking(state, actor, parameters.choice, this.clock, ticket.id);
    const from = position(ticket);
    Object.assign(ticket, parameters.choice, { status: 'booked' });
    history(ticket, 'move', time, { from, to: position(ticket) });
    return { ticket };
  }

  #book(state, actor, choice, time) {
    allowBooking(state, actor, choice, this.clock);
    const ticket = {
      id: 'T' + state.nextTicket++, student: actor, status: 'booked',
      revision: 0, history: [], ...choice,
    };
    history(ticket, 'book', time, { at: position(ticket) });
    state.tickets.push(ticket);
    return { ticket };
  }

  #bindIntentToken(state, actor, token, choice) {
    const intent = state.intents.find(item => item.student === actor && item.token === token);
    if (!intent) return;
    const same = intent.room === choice.room && intent.day === choice.day && intent.start === choice.start;
    if (!same) {
      throw conflict('request-conflict', '该操作编号属于另一处办理意图，不能替换其选择的时段');
    }
  }

  #openIntent(state, actor, choice, time) {
    const person = studentOf(actor);
    if (!canEnter(person, roomOf(choice.room))) {
      throw denied('access', '你的宿舍没有此洗衣间的预约资格');
    }
    const slot = inventory(state, person, choice.day, this.clock)
      .find(place => place.id === choice.room)
      ?.slots.find(item => item.start === choice.start);
    if (!slot || slot.expired) throw conflict('past', '预约时段已经开始');
    if (slot.stopped) throw conflict('stopped', '该时段正在停机');
    if (slot.free < 1) throw conflict('full', '该时段已无余位');
    const intent = {
      id: 'I' + state.nextIntent++, student: actor, status: 'open',
      token: randomUUID(), created: time, abandoned: null, ...choice,
    };
    state.intents.push(intent);
    return { intent: structuredClone(intent), token: intent.token };
  }

  #abandonIntent(state, actor, target, time) {
    readIntentId(target);
    const intent = intentOf(state, actor, target);
    if (intent.status === 'abandoned') throw conflict('intent-abandoned', '该办理意图已经放弃');
    if (receiptOf(state, actor, intent.token)) {
      throw conflict('intent-booked', '该办理意图已经成交，可在预约票中查看或取消');
    }
    if (findReservation(state, actor, intent.day)) {
      throw conflict('intent-replaced', '该服务日的选择已被另一处办理替换');
    }
    intent.status = 'abandoned';
    intent.abandoned = time;
    return { intent: structuredClone(intent) };
  }

  #stop(state, fields, time) {
    readServiceDay(fields.day, this.clock);
    const overlap = state.stops.find(item => !item.ended && item.room === fields.room &&
      item.day === fields.day && item.starts.some(start => fields.starts.includes(start)));
    if (overlap) throw conflict('stop-overlap', '已有停机单覆盖本次时段', { id: overlap.id });
    if (fields.starts.some(start => !isFuture(fields.day, start, this.clock))) {
      throw conflict('past', '只能对未开始的时段停机');
    }
    const stop = {
      id: 'M' + state.nextStop++, created: time, ended: null, resolution: null, affected: [],
      ...fields,
    };
    for (const ticket of state.tickets) {
      if (ticket.status !== 'booked' || ticket.room !== stop.room ||
          ticket.day !== stop.day || !stop.starts.includes(ticket.start)) continue;
      ticket.status = 'displaced';
      history(ticket, 'stop', time, { at: position(ticket), stop: stop.id, reason: stop.reason });
      stop.affected.push(ticket.id);
    }
    state.stops.push(stop);
    return { stop };
  }

  #reopen(state, target, fields, time) {
    const stop = stopOf(state, target);
    if (stop.ended) throw conflict('stop-ended', '停机单已经结束');
    stop.ended = time;
    stop.resolution = fields.reason;
    return { stop };
  }
}
