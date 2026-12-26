import { pool } from './db.js';
import { config } from './config.js';
import { forbidden, notFound } from './errors.js';
import { getOrder, STATUSES } from './orders.js';
import { eta } from './eta.js';
import { position } from './geo.js';
import type { User } from './auth.js';

const mins = (from?: Date | null) => (from ? (Date.now() - from.getTime()) / 60000 : 0);

/** Delay reasons are computed from timestamps, never guessed by the model. */
export function classifyDelay(o: any): { code: string; text: string } {
  const r = (code: string, text: string) => ({ code, text });
  if (o.status === 'PLACED' && !o.paid_at && mins(o.created_at) > 2) return r('PAYMENT_PENDING', 'We have not received your payment yet.');
  if (o.status === 'PLACED' && o.paid_at && mins(o.paid_at) > 5) return r('RESTAURANT_NOT_RESPONDING', 'The restaurant has not accepted the order yet.');
  if (o.status === 'ACCEPTED' && mins(o.accepted_at) > config.prepSec / 60) return r('KITCHEN_DELAY', 'The kitchen is taking longer than usual.');
  if (o.status === 'READY' && !o.rider_id && mins(o.ready_at) > 2) return r('NO_RIDER_AVAILABLE', 'We are still finding a free rider.');
  if (o.status === 'READY' && o.rider_id && mins(o.ready_at) > 10) return r('PICKUP_DELAY', 'The rider has not picked up the order yet.');
  if (o.status === 'PICKED_UP' && mins(o.picked_up_at) > 30) return r('TRANSIT_DELAY', 'The trip is taking longer than expected.');
  return r('NONE', 'No delay is recorded for this order.');
}

async function facts(u: User, id: string) {
  const o = await getOrder(id);
  if (u.role !== 'admin' && o.customer_id !== u.sub) throw forbidden();
  const delay = classifyDelay(o);
  return {
    order_id: o.id, status: o.status as string, paid: !!o.paid_at, rider_assigned: !!o.rider_id,
    rider_location: o.rider_id ? await position(o.rider_id) : null,
    eta_minutes: await eta(o).then(s => (s == null ? null : Math.ceil(s / 60))),
    delay_reason: delay.code, delay_explanation: delay.text,
  };
}
type Facts = Awaited<ReturnType<typeof facts>>;

const template = (f: Facts) =>
  `Your order status is ${f.status}. ${f.delay_explanation}` +
  (f.rider_location
    ? ` Your rider's latest location is ${f.rider_location.lat.toFixed(5)}, ${f.rider_location.lng.toFixed(5)}.`
    : f.rider_assigned
      ? ' Your rider has been assigned, but their latest location is not available yet.'
      : ' Your rider has not been assigned yet.') +
  (f.eta_minutes ? ` Estimated arrival in about ${f.eta_minutes} minutes.` : '');

/** The model must call the tool; its answer is rejected if it names any other status. */
async function askModel(u: User, question: string, orderId: string): Promise<string | null> {
  const tools = [{
    name: 'get_order', description: 'Real status, ETA and delay reason for the order being asked about.',
    input_schema: { type: 'object', properties: {} },
  }];
  const messages: any[] = [{ role: 'user', content: question }];
  let used: Facts | undefined;
  for (let turn = 0; turn < 3; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey!, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: config.aiModel, max_tokens: 500, tools, messages,
        system: 'You are Tomato food delivery support. Call get_order before answering. Use only facts it returns. ' +
          'State the status exactly as written (for example PICKED_UP) and mention no other status name in capitals. Reply in at most 3 sentences.',
      }),
    });
    if (!res.ok) throw new Error(`model request failed: ${res.status}`);
    const body: any = await res.json();
    const calls = body.content.filter((b: any) => b.type === 'tool_use');
    if (!calls.length) {
      const text = body.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ').trim();
      if (!used || !text.includes(used.status)) return null;
      return STATUSES.some(s => s !== used!.status && text.includes(s)) ? null : text;
    }
    used = await facts(u, orderId);
    messages.push({ role: 'assistant', content: body.content });
    messages.push({ role: 'user', content: calls.map((c: any) => ({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(used) })) });
  }
  return null;
}

export async function ask(u: User, question: string, orderId?: string) {
  if (!orderId) {
    const { rows } = await pool.query('SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [u.sub]);
    if (!rows[0]) throw notFound('Order');
    orderId = rows[0].id as string;
  }
  const f = await facts(u, orderId);
  let answer: string | null = null;
  if (config.anthropicKey) answer = await askModel(u, question, orderId).catch(e => (console.error(e.message), null));
  return { answer: answer ?? template(f), source: answer ? 'model' : 'template', order_id: f.order_id, status: f.status, delay_reason: f.delay_reason, eta_minutes: f.eta_minutes };
}

export async function delayReport() {
  const { rows } = await pool.query(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 1000`);
  return rows.map(o => ({ order_id: o.id, status: o.status, delay_reason: classifyDelay(o).code })).filter(d => d.delay_reason !== 'NONE');
}
