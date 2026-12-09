import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { Desk } from '../operations/desk.js';
import { Journal } from '../operations/journal.js';
import { closeServer, createCampusServer, startServer } from '../web/controller.js';
import { bundleCampus, openCampusAssets } from '../web/publish-assets.js';
import { coldPage, measure, waitReady, weakMobile } from './measure.js';

const day = '2026-12-09';
const clock = () => new Date('2026-12-09T07:45:00.000Z');
const runner = process.env.CHROMIUM_EXECUTABLE ?? '/ms-playwright/chromium-1194/chrome-linux/chrome';
const MAX_ENTRY_BYTES = 8192;

async function launch(temporary, name) {
  const journal = await Journal.open(join(temporary, name + '.json'));
  const assets = await openCampusAssets(join(temporary, 'build'));
  const server = await createCampusServer(new Desk(journal, clock), assets);
  const origin = await startServer(server);
  return { journal, server, origin };
}

async function openDesk(browser, origin, person) {
  const probe = await coldPage(browser);
  const { page } = probe;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/?delivery=split&day=' + day + '&person=' + person);
  await waitReady(page, 'availability');
  return { probe, page, errors };
}

async function registerIntent(page, room, start) {
  await page.getByRole('button', { name: '预约' + room + ' ' + start }).click();
  await waitReady(page, 'book');
  await page.getByText('已登记，可在另一台终端续办').waitFor();
  const id = (await page.locator('.notice').first().innerText()).match(/办理意图 (I\d+)/)[1];
  return id;
}

async function scenarioArrived(browser, temporary) {
  // 场景 A：手机离线前，确认请求实际已抵达服务器并产生票
  const { journal, server, origin } = await launch(temporary, 'arrived');
  let phone;
  let other;
  try {
    phone = await openDesk(browser, origin, 'lin');
    const intentId = await registerIntent(phone.page, '北苑洗衣间', '17:00');
    assert.equal(intentId, 'I1');

    // 手机在“确认此时段”后断网：先让请求、响应与成功界面都完成，再切断连接模拟信号中断
    const bookedResponse = phone.page.waitForResponse(response =>
      response.url().includes('/api/residents/lin/book'));
    await phone.page.getByRole('button', { name: '确认此时段' }).click();
    await bookedResponse;
    await phone.page.getByText('已预约 T1', { exact: true }).waitFor();
    await phone.probe.session.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });

    // 另一台终端（独立会话、独立缓存）打开工作台
    other = await openDesk(browser, origin, 'lin');
    const banner = other.page.locator('.intent-card', { hasText: intentId });
    await banner.waitFor();
    const text = await banner.innerText();
    assert.match(text, /原操作已经成功|续办/);
    await banner.getByRole('button', { name: '续办' }).click();
    await waitReady(other.page, 'intent');
    await other.page.getByText('原操作已经成功：T1').waitFor();
    await other.page.getByRole('button', { name: '查看预约票' }).click();
    await waitReady(other.page, 'tickets');
    await other.page.getByText('预约有效 · v1', { exact: true }).waitFor();

    // 服务端档案确有该票，意图状态为 booked
    const backend = new Desk(await Journal.open(join(temporary, 'arrived.json')), clock);
    assert.equal(backend.intent('lin', 'I1').state, 'booked');
    assert.equal(backend.tickets('lin')[0].id, 'T1');
    assert.deepEqual(phone.errors, []);
    assert.deepEqual(other.errors, []);
    return { intentId, sawBooked: true };
  } finally {
    if (phone) await phone.probe.context.close();
    if (other) await other.probe.context.close();
    await closeServer(server);
  }
}

async function scenarioNotSent(browser, temporary) {
  // 场景 B：手机在确认前离线，请求从未发出，另一台终端只能看到“尚未提交”
  const { journal, server, origin } = await launch(temporary, 'not-sent');
  let phone;
  let other;
  try {
    phone = await openDesk(browser, origin, 'lin');
    const intentId = await registerIntent(phone.page, '北苑洗衣间', '17:00');

    // 先断网，再点击确认：请求无法发出
    await phone.probe.session.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    await phone.page.getByRole('button', { name: '确认此时段' }).click();
    await phone.page.getByRole('alert').waitFor();

    // 另一台终端看到的是 open（尚未提交），且没有任何票
    other = await openDesk(browser, origin, 'lin');
    const card = other.page.locator('.intent-card', { hasText: intentId });
    await card.waitFor();
    assert.match(await card.innerText(), /尚未提交，可续办/);
    const backend = new Desk(await Journal.open(join(temporary, 'not-sent.json')), clock);
    assert.equal(backend.intent('lin', intentId).state, 'open');
    assert.deepEqual(backend.tickets('lin'), []);

    // 在第二台终端用同一办理意图续办成交（先恢复网络）
    await other.probe.session.send('Network.emulateNetworkConditions', {
      offline: false, latency: weakMobile.latency,
      downloadThroughput: weakMobile.download, uploadThroughput: weakMobile.upload,
    });
    await card.getByRole('button', { name: '续办' }).click();
    await waitReady(other.page, 'intent');
    await other.page.getByRole('button', { name: '确认此时段' }).click();
    await other.page.getByText('已预约 T1', { exact: true }).waitFor();
    const after = new Desk(await Journal.open(join(temporary, 'not-sent.json')), clock);
    assert.equal(after.intent('lin', intentId).state, 'booked');
    assert.deepEqual(other.errors, []);
    return { intentId, completedElsewhere: 'T1' };
  } finally {
    if (phone) await phone.probe.context.close();
    if (other) await other.probe.context.close();
    await closeServer(server);
  }
}

async function scenarioDifferentPlace(browser, temporary) {
  // 场景 C：两台终端选择不同地点，是两次独立意图，自动重发不能互相替换
  const { server, origin } = await launch(temporary, 'different-place');
  let phone;
  let other;
  try {
    phone = await openDesk(browser, origin, 'lin');
    const northId = await registerIntent(phone.page, '北苑洗衣间', '17:00');

    other = await openDesk(browser, origin, 'lin');
    await other.page.getByRole('button', { name: '预约活动中心洗衣间 18:00' }).click();
    await waitReady(other.page, 'book');
    await other.page.getByText('已登记，可在另一台终端续办').waitFor();
    const commonsId = (await other.page.locator('.notice').first().innerText()).match(/办理意图 (I\d+)/)[1];
    assert.notEqual(northId, commonsId);

    // 第二台终端成交活动中心意图
    await other.page.getByRole('button', { name: '确认此时段' }).click();
    await other.page.getByText('已预约 T1', { exact: true }).waitFor();

    // 手机回到工作台，其北苑意图显示“选择已被另一处办理替换”，而不是被改写成活动中心
    await phone.page.goto(origin + '/?delivery=split&day=' + day + '&person=lin');
    await waitReady(phone.page, 'availability');
    const card = phone.page.locator('.intent-card', { hasText: northId });
    await card.waitFor();
    assert.match(await card.innerText(), /选择已被另一处办理替换/);
    await card.getByRole('button', { name: '续办' }).click();
    await waitReady(phone.page, 'intent');
    await phone.page.getByText('选择已被另一处办理替换：T1').waitFor();
    assert.deepEqual(phone.errors, []);
    assert.deepEqual(other.errors, []);
    return { northId, commonsId, ticket: 'T1' };
  } finally {
    if (phone) await phone.probe.context.close();
    if (other) await other.probe.context.close();
    await closeServer(server);
  }
}

async function scenarioUnavailable(browser, temporary) {
  // 场景 D：选中的时段在确认前变得不可用（停机/满位），另一台终端能辨别并可放弃后改约
  const { server, origin } = await launch(temporary, 'unavailable');
  let phone;
  let other;
  try {
    phone = await openDesk(browser, origin, 'lin');
    const intentId = await registerIntent(phone.page, '北苑洗衣间', '17:00');

    // 运营侧把该时段停机
    other = await openDesk(browser, origin, 'lin');
    const staff = await fetch(origin + '/api/maintenance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'stop-intent-slot-1', room: 'north', day, starts: ['17:00'], reason: '合成停机' }),
    });
    assert.equal(staff.status, 201);

    await phone.page.goto(origin + '/?delivery=split&day=' + day + '&person=lin');
    await waitReady(phone.page, 'availability');
    const card = phone.page.locator('.intent-card', { hasText: intentId });
    await card.waitFor();
    assert.match(await card.innerText(), /时段正在停机/);
    await card.getByRole('button', { name: '续办' }).click();
    await waitReady(phone.page, 'intent');
    await phone.page.getByText('时段正在停机').waitFor();

    // 显式放弃该未成交意图，再从原入口（查余位）预约其他时段
    await phone.page.getByRole('button', { name: '放弃该意图' }).click();
    await phone.page.getByText('已放弃，可从原入口重新预约').waitFor();
    await phone.page.getByRole('button', { name: '返回余位' }).first().click();
    await waitReady(phone.page, 'availability');
    await phone.page.getByRole('button', { name: '预约北苑洗衣间 18:00' }).click();
    await waitReady(phone.page, 'book');
    await phone.page.getByRole('button', { name: '确认此时段' }).click();
    await phone.page.getByText('已预约 T1', { exact: true }).waitFor();
    assert.deepEqual(phone.errors, []);
    return { intentId, rebooked: 'T1' };
  } finally {
    if (phone) await phone.probe.context.close();
    if (other) await other.probe.context.close();
    await closeServer(server);
  }
}

async function budgetCheck(browser, temporary) {
  const assets = await openCampusAssets(join(temporary, 'build'));
  const journal = await Journal.open(join(temporary, 'budget.json'));
  const server = await createCampusServer(new Desk(journal, clock), assets);
  let probe;
  try {
    const origin = await startServer(server);
    probe = await coldPage(browser);
    await probe.page.goto(origin + '/?delivery=split&day=' + day + '&person=lin');
    await waitReady(probe.page, 'availability');
    const initial = await measure(probe, 'availability');
    assert.equal(initial.scripts.length, 1, '冷开可浏览时点只传输一个入口脚本');
    assert.ok(initial.scriptTransfer <= MAX_ENTRY_BYTES,
      '入口脚本传输 ' + initial.scriptTransfer + ' 超过 ' + MAX_ENTRY_BYTES + ' 字节');
    // 查余位（目录）与已有票入口都能打开
    await probe.page.getByRole('link', { name: '预约票' }).click();
    await waitReady(probe.page, 'tickets');
    await probe.page.getByText('还没有预约票').waitFor();
    await probe.page.getByRole('link', { name: '查余位' }).click();
    await waitReady(probe.page, 'availability');
    return { scripts: initial.scripts.length, transfer: initial.scriptTransfer };
  } finally {
    if (probe) await probe.context.close();
    await closeServer(server);
  }
}

const temporary = await mkdtemp(join(tmpdir(), 'campus-intent-browser-'));
let browser;
try {
  await bundleCampus(join(temporary, 'build'));
  browser = await chromium.launch({ executablePath: runner, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const arrived = await scenarioArrived(browser, temporary);
  const notSent = await scenarioNotSent(browser, temporary);
  const differentPlace = await scenarioDifferentPlace(browser, temporary);
  const unavailable = await scenarioUnavailable(browser, temporary);
  const budget = await budgetCheck(browser, temporary);
  console.log(JSON.stringify({
    chromium: browser.version(),
    scenarios: { arrived, notSent, differentPlace, unavailable },
    entryBudget: { ...budget, limit: MAX_ENTRY_BYTES },
    checked: [
      '请求已抵达：另一台终端读到已办结果',
      '请求未提交：另一台终端读到尚未提交并可续办',
      '不同地点是独立意图，不能互相替换',
      '时段不可用可辨别，可放弃后从原入口改约',
      '冷开入口脚本不超过 8 KiB 且查余位、预约票入口可用',
    ],
  }, null, 2));
} finally {
  if (browser) browser.close();
  await rm(temporary, { recursive: true, force: true });
}
