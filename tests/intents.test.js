import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk } from '../operations/desk.js';
import { Journal } from '../operations/journal.js';

const day = '2026-12-09';
const at = '2026-12-09T08:00:00Z';
const choice = (room = 'north', start = '17:00') => ({ room, day, start });
const code = expected => error => error.code === expected;
let serial = 0;

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'laundry-intents-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'journal.json');
  const journal = await Journal.open(path);
  const desk = new Desk(journal, () => new Date(at));
  const submit = (person, action, input = {}, target) => desk.submit(person,
    { request: 'intent-req-' + ++serial, ...input }, action, target);
  const open = (person = 'lin', picked = choice()) => submit(person, 'open-intent', picked);
  return { dir, path, journal, desk, submit, open };
}

test('办理意图登记后保持 open，同一操作编号重发返回同一意图与同一票用编号', async t => {
  const { desk } = await setup(t);
  const first = await open2(desk);
  assert.equal(first.intent.id, 'I1');
  assert.equal(first.intent.status, 'open');
  assert.match(first.token, /^[a-zA-Z0-9-]{8,72}$/);
  assert.equal(first.token, first.intent.token);
  const listed = desk.intents('lin');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].state, 'open');
  assert.equal(listed[0].label, '尚未提交，可续办');
  assert.equal(listed[0].slot.free, 2);
  assert.equal(listed[0].roomName, '北苑洗衣间');
  const detail = desk.intent('lin', 'I1');
  assert.deepEqual(detail.intent, first.intent);
});

test('未提交的意图在另一处会话读取时仍是 open，不会产生预约票', async t => {
  const { desk } = await setup(t);
  await open2(desk);
  assert.deepEqual(desk.tickets('lin'), []);
  const detail = desk.intent('lin', 'I1');
  assert.equal(detail.state, 'open');
  assert.equal(detail.ticket, null);
  assert.equal(detail.slot.free, 2);
});

test('用意图自带的票用编号成交后，任意会话再读都得到 booked 与同一张票', async t => {
  const { desk } = await setup(t);
  const draft = await open2(desk);
  const booked = await desk.submit('lin',
    { request: draft.token, ...choice() }, 'book');
  assert.equal(booked.ticket.id, 'T1');
  assert.equal(booked.replayed, false);
  const detail = desk.intent('lin', 'I1');
  assert.equal(detail.state, 'booked');
  assert.equal(detail.ticket.id, 'T1');
  // 重发同一票用编号只回放原回执，不会再开一张票
  const replay = await desk.submit('lin', { request: draft.token, ...choice() }, 'book');
  assert.equal(replay.replayed, true);
  assert.equal(replay.ticket.id, 'T1');
  assert.equal(desk.tickets('lin').length, 1);
  // 已成交意图不能再放弃
  await assert.rejects(desk.submit('lin', { request: 'abandon-after-book' }, 'abandon-intent', 'I1'),
    code('intent-booked'));
});

test('两处选择不同地点是两个独立意图，各自编号不能替换对方的时段', async t => {
  const { desk } = await setup(t);
  const north = await open2(desk, choice('north', '17:00'));
  const commons = await open2(desk, choice('commons', '18:00'));
  assert.notEqual(north.intent.id, commons.intent.id);
  assert.notEqual(north.token, commons.token);
  // 用 A 意图编号提交 B 地点，被 request-conflict 拒绝，A 的选择不被改写
  await assert.rejects(desk.submit('lin',
    { request: north.token, ...choice('commons', '18:00') }, 'book'), code('request-conflict'));
  const stillOpen = desk.intent('lin', north.intent.id);
  assert.equal(stillOpen.state, 'open');
  assert.equal(stillOpen.intent.room, 'north');
  // B 意图仍可独立成交
  const done = await desk.submit('lin',
    { request: commons.token, ...choice('commons', '18:00') }, 'book');
  assert.equal(done.ticket.id, 'T1');
  // A 此时读到的是“选择已被另一处办理替换”
  const replaced = desk.intent('lin', north.intent.id);
  assert.equal(replaced.state, 'replaced');
  assert.equal(replaced.ticket.id, 'T1');
  // 被替换的 open 意图不能放弃（当日已有成交票）
  await assert.rejects(desk.submit('lin', { request: 'abandon-replaced' }, 'abandon-intent', north.intent.id),
    code('intent-replaced'));
});

test('学生可显式放弃没有成交的意图，放弃后可从原入口再约', async t => {
  const { desk } = await setup(t);
  const draft = await open2(desk);
  const abandoned = await desk.submit('lin', { request: 'give-up-0001' }, 'abandon-intent', draft.intent.id);
  assert.equal(abandoned.intent.status, 'abandoned');
  assert.notEqual(abandoned.intent.abandoned, null);
  const detail = desk.intent('lin', draft.intent.id);
  assert.equal(detail.state, 'abandoned');
  // 放弃不发票、不占容量
  assert.deepEqual(desk.tickets('lin'), []);
  assert.equal(desk.browse('lin', day).rooms[0].slots[0].free, 2);
  // 放弃后可重新登记并成交
  const again = await open2(desk);
  assert.equal(again.intent.id, 'I2');
  const booked = await desk.submit('lin', { request: again.token, ...choice() }, 'book');
  assert.equal(booked.ticket.id, 'T1');
});

test('意图登记时即可辨别时段满位、停机和无资格', async t => {
  const { desk, submit } = await setup(t);
  await submit('lin', 'book', choice('north', '17:00'));
  await submit('he', 'book', choice('north', '17:00'));
  // 两台机器已占满
  await assert.rejects(submit('xue', 'open-intent', choice('north', '17:00')), code('full'));
  // 东苑学生不能登记北苑
  await assert.rejects(submit('yu', 'open-intent', choice('north', '17:00')), code('access'));
  // 停机后再登记被拒
  await submit('staff', 'stop', { day, room: 'north', starts: ['18:00'], reason: '检修' });
  await assert.rejects(submit('lin', 'open-intent', choice('north', '18:00')), code('stopped'));
});

test('成交后时段被占满，未提交意图再次确认时读到 full 而不会重复发票', async t => {
  const { desk, submit } = await setup(t);
  const draft = await open2(desk, choice('north', '17:00'));
  // 北苑 17:00 共两台，由另外两名学生占满，lin 自己尚未成交
  await submit('he', 'book', choice('north', '17:00'));
  await submit('xue', 'book', choice('north', '17:00'));
  assert.equal(desk.browse('lin', day).rooms[0].slots[0].free, 0);
  const detail = desk.intent('lin', draft.intent.id);
  assert.equal(detail.state, 'full');
  // 直接用该意图编号尝试成交，容量拒绝，仍没有票
  await assert.rejects(desk.submit('lin', { request: draft.token, ...choice() }, 'book'), code('full'));
  assert.equal(desk.tickets('lin').length, 0);
  // 放弃该未成交意图后可改约其他时段
  await desk.submit('lin', { request: 'give-up-full' }, 'abandon-intent', draft.intent.id);
  const again = await open2(desk, choice('commons', '17:00'));
  const booked = await desk.submit('lin', { request: again.token, ...choice('commons', '17:00') }, 'book');
  assert.equal(booked.ticket.id, 'T3');
});

test('意图档案随票据一起落盘，重启后续办状态与票用编号仍然有效', async t => {
  const { path, desk } = await setup(t);
  const draft = await open2(desk);
  const restarted = new Desk(await Journal.open(path), () => new Date(at));
  const detail = restarted.intent('lin', draft.intent.id);
  assert.equal(detail.state, 'open');
  assert.equal(detail.intent.token, draft.token);
  const booked = await restarted.submit('lin', { request: draft.token, ...choice() }, 'book');
  assert.equal(booked.ticket.id, 'T1');
  assert.equal(restarted.intent('lin', draft.intent.id).state, 'booked');
});

test('读取不存在或他人的意图明确报 404，输入编号需符合格式', async t => {
  const { desk, open } = await setup(t);
  await open('lin');
  assert.throws(() => desk.intent('he', 'I1'), code('intent'));
  assert.throws(() => desk.intent('lin', 'I999'), code('intent'));
  assert.throws(() => desk.intent('lin', 'T1'), code('intent'));
});

test('办理意图登记自带幂等：同编号重发回放原意图，改内容则冲突', async t => {
  const { path, desk } = await setup(t);
  const body = { request: 'intent-replay-0001', ...choice() };
  const first = await desk.submit('lin', body, 'open-intent');
  const replay = await desk.submit('lin', body, 'open-intent');
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.intent, first.intent);
  await assert.rejects(desk.submit('lin', { ...body, start: '18:00' }, 'open-intent'),
    code('request-conflict'));
  // 重启后同一编号仍只回放同一意图，不会再发新编号
  const restarted = new Desk(await Journal.open(path), () => new Date(at));
  const again = await restarted.submit('lin', body, 'open-intent');
  assert.equal(again.replayed, true);
  assert.equal(again.intent.id, first.intent.id);
});

test('服务日时段开始后，未成交意图自动呈现 past 且不能再成交', async t => {
  const { path, desk } = await setup(t);
  const draft = await open2(desk);
  // 17:00（+08:00）对应 09:00 UTC，把钟拨到该时段开始后一分钟
  const later = new Desk(await Journal.open(path), () => new Date('2026-12-09T09:01:00Z'));
  const detail = later.intent('lin', draft.intent.id);
  assert.equal(detail.state, 'past');
  await assert.rejects(later.submit('lin',
    { request: draft.token, ...choice() }, 'book'), code('past'));
  assert.deepEqual(later.tickets('lin'), []);
});

async function open2(deskRef, picked = choice()) {
  return deskRef.submit('lin', { request: 'open-intent-' + ++serial, ...picked }, 'open-intent');
}
