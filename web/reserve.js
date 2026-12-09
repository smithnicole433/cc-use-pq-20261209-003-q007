import { banner, button, displayError, el, heading, withButton } from './widgets.js';

export async function mount(context) {
  const { panel, api, args, active } = context;
  const { room, day, start } = args;
  const results = el('div', { 'aria-live': 'polite' });
  const availability = await api.slots();
  if (!active()) return;
  const place = availability.rooms.find(place => place.id === room);
  const slot = place?.slots.find(slot => slot.start === start);
  const back = button('返回余位', () => context.go('availability'));
  const title = heading('确认预约', place?.name + ' · ' + day + ' · ' + start);

  if (!slot || !place.eligible || slot.free < 1) {
    context.changed();
    panel.replaceChildren(title, banner('当前时段无法预约'), back);
    return;
  }

  let draft = null;
  const draftRequest = crypto.randomUUID();
  try {
    draft = await api.openIntent({ room, day, start }, draftRequest);
  } catch (error) {
    if (!active()) return;
    context.changed();
    panel.replaceChildren(title, banner(error.message || '办理意图登记失败，请重试'), back);
    return;
  }
  if (!active()) return;

  const confirm = button('确认此时段', () => withButton(confirm, reserve, results), 'primary');
  panel.replaceChildren(
    title,
    banner('当前可预约 ' + slot.free + ' 台 · 办理意图 ' + draft.intent.id + ' 已登记，可在另一台终端续办'),
    el('div', { class: 'actions' }, back, confirm),
    results,
  );

  async function reserve() {
    try {
      const result = await api.book({ room, day, start }, draft.token);
      if (!active()) return;
      context.changed();
      confirm.remove();
      results.replaceChildren(
        banner('已预约 ' + result.ticket.id),
        button('查看预约票', () => context.go('tickets', { ticket: result.ticket.id }), 'primary'),
      );
    } catch (error) {
      if (!active()) return;
      if (['full', 'past', 'stopped', 'daily-limit', 'request-conflict'].includes(error.code)) {
        context.changed();
        confirm.remove();
      }
      displayError(error, results);
    }
  }
}
