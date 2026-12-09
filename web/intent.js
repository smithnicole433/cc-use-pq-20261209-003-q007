import { banner, button, el, heading, withButton } from './widgets.js';

const position = (context, detail) =>
  detail.roomName + ' · ' + detail.intent.day + ' ' + detail.intent.start;

async function abandon(context, detail, results) {
  try {
    await context.api.abandonIntent(detail.intent.id, crypto.randomUUID());
    if (!context.active()) return;
    context.changed();
    results.replaceChildren(banner('办理意图 ' + detail.intent.id + ' 已放弃，可从原入口重新预约。'));
  } catch (error) {
    if (!context.active()) return;
    results.replaceChildren(banner(error.message || '放弃未完成，请重试', 'alert'));
  }
}

export async function mount(context) {
  return renderIntent(context);
}

export async function renderIntent(context) {
  const { panel, api, args, active } = context;
  const output = el('div', { 'aria-live': 'polite' });
  let detail;
  try {
    detail = await api.intent(args.intent);
  } catch (error) {
    if (!active()) return;
    context.changed();
    panel.replaceChildren(
      heading('续办办理意图'),
      banner(error.message || '读不到该办理意图', 'alert'),
      button('返回余位', () => context.go('availability')),
    );
    return;
  }
  if (!active()) return;
  const title = heading('续办办理意图 ' + detail.intent.id, position(context, detail));
  const back = button('返回余位', () => context.go('availability'));

  if (detail.state === 'booked' || detail.state === 'replaced') {
    panel.replaceChildren(
      title,
      banner(detail.label + '：' + detail.ticket.id),
      el('div', { class: 'actions' },
        button('查看预约票', () => context.go('tickets', { ticket: detail.ticket.id }), 'primary'), back),
      output,
    );
    return;
  }
  if (detail.state === 'abandoned') {
    panel.replaceChildren(title, banner(detail.label), back, output);
    return;
  }
  if (detail.state !== 'open') {
    const giveUp = button('放弃该意图', () => withButton(giveUp, () => abandon(context, detail, output), output));
    panel.replaceChildren(
      title,
      banner(detail.label),
      el('div', { class: 'actions' }, giveUp,
        button('返回查余位改约其他时段', () => context.go('availability'), 'primary')),
      back, output,
    );
    return;
  }

  const confirm = button('确认此时段', () => withButton(confirm, reserve, output), 'primary');
  const leave = button('放弃该意图', () => withButton(leave, () => abandon(context, detail, output), output));
  panel.replaceChildren(
    title,
    banner(detail.label + ' · 当前余 ' + detail.slot.free + ' 台'),
    el('div', { class: 'actions' }, confirm, leave, back),
    output,
  );

  async function reserve() {
    try {
      const result = await api.book(
        { room: detail.intent.room, day: detail.intent.day, start: detail.intent.start },
        detail.intent.token,
      );
      if (!active()) return;
      context.changed();
      confirm.remove();
      leave.remove();
      output.replaceChildren(
        banner('已预约 ' + result.ticket.id),
        button('查看预约票', () => context.go('tickets', { ticket: result.ticket.id }), 'primary'),
      );
    } catch (error) {
      if (!active()) return;
      if (['full', 'past', 'stopped', 'daily-limit', 'request-conflict'].includes(error.code)) {
        context.changed();
        await renderIntent(context);
        return;
      }
      output.replaceChildren(banner(error.message || '操作未完成，请重试', 'alert'));
    }
  }
}
