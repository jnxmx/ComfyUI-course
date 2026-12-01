import { confirmOrderPaid, handleTelegramWebhook, markOrderClaimed } from './bot';
import { getOrderByToken, listOpenOrders, transitionStatus, updateOrder } from './db';
import { onOrderCreated, submitEnrollment } from './enroll';
import { cancelledMail, finalReminderMail, reminderMail, sendMail } from './mail';
import { renderOrderPage } from './pages';
import { buildEuInvoicePdf, buildRuCompanyActPdf, buildRuCompanyInvoicePdf } from './pdf';
import { createStripeCheckout, verifyStripeWebhook } from './stripe';
import { parseTally, verifyTallySignature } from './tally';
import { sendAdmin, sendMessage, tg } from './telegram';
import type { Env } from './types';
import { botStartUrl, deadline, escapeHtml, moscowDateKey, moscowHour, now, payUrl, timingSafeEqual } from './util';

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      // 1. Одноразовая регистрация вебхука Telegram: GET /setup?key=<ADMIN_KEY>
      if (path === '/setup') {
        const key = url.searchParams.get('key') ?? '';
        if (!env.ADMIN_KEY || !timingSafeEqual(key, env.ADMIN_KEY)) return new Response('forbidden', { status: 403 });
        const wh = await tg(env, 'setWebhook', {
          url: `${env.PUBLIC_URL}/webhooks/telegram`,
          secret_token: env.TG_WEBHOOK_SECRET,
          allowed_updates: ['message', 'callback_query', 'chat_join_request'],
        });
        await tg(env, 'setMyCommands', {
          commands: [{ command: 'orders', description: 'Список открытых и оплаченных заявок' }],
          scope: { type: 'chat', chat_id: env.ADMIN_CHAT_ID },
        });
        return Response.json({ ok: true, webhook: wh });
      }

      // 2. Прямая регистрация с сайта (CORS, основной канал без Tally)
      if (path === '/api/enroll' && req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      if (path === '/api/enroll' && req.method === 'POST') {
        let body: any;
        try {
          body = JSON.parse(await req.text());
        } catch {
          return Response.json({ ok: false, error: 'invalid_json' }, { status: 400, headers: corsHeaders });
        }
        const email = String(body?.email ?? '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return Response.json({ ok: false, error: 'invalid_email' }, { status: 400, headers: corsHeaders });
        }
        const name = String(body?.name ?? '').trim() || null;
        const telegram = String(body?.telegram ?? '').trim() || null;
        const about = String(body?.about ?? '').trim();
        const paymentText = String(body?.paymentText ?? body?.payment ?? '').trim();
        const companyInn = String(body?.companyInn ?? body?.inn ?? '').trim() || null;

        const flat: Record<string, string> = {};
        if (name) flat['Имя и фамилия (для счёта)'] = name;
        if (telegram) flat['Telegram'] = telegram;
        flat['Email'] = email;
        if (about) flat['Расскажите о себе и почему вас заинтересовал курс'] = about;
        if (paymentText) flat['Форма оплаты'] = paymentText;
        if (companyInn) flat['ИНН организации (если оплата от юрлица)'] = companyInn;

        const { order, duplicate } = await submitEnrollment(env, {
          name,
          email,
          telegram,
          paymentChoiceText: paymentText,
          companyInn,
          rawFields: JSON.stringify(flat),
        });
        if (!duplicate) {
          ctx.waitUntil(onOrderCreated(env, order));
        }
        return Response.json(
          { ok: true, duplicate, code: order.code, token: order.token, url: payUrl(env, order), botUrl: botStartUrl(env, order) },
          { headers: corsHeaders },
        );
      }

      // 2b. Вебхук Tally (резервная регистрация на курс)
      if (path === '/webhooks/tally' && req.method === 'POST') {
        const raw = await req.text();
        if (!(await verifyTallySignature(env, raw, req.headers.get('tally-signature')))) {
          return new Response('bad signature', { status: 401 });
        }
        const parsed = parseTally(JSON.parse(raw));
        if (!parsed) return Response.json({ ok: true, skipped: 'no email' });

        const { order, duplicate } = await submitEnrollment(env, {
          tallyResponseId: parsed.responseId,
          name: parsed.name,
          email: parsed.email,
          telegram: parsed.telegram,
          phone: parsed.phone,
          paymentChoiceText: '',
          currency: parsed.currency,
          payerType: parsed.payerType,
          customAmountMinor: parsed.customAmountMinor,
          companyInn: parsed.companyInn,
          companyName: parsed.companyName,
          rawFields: parsed.rawFields,
        });

        if (duplicate) return Response.json({ ok: true, duplicate: order.code, url: payUrl(env, order) });

        ctx.waitUntil(onOrderCreated(env, order));
        return Response.json({ ok: true, code: order.code, url: payUrl(env, order) });
      }

      // 3. Вебхук Stripe
      if (path === '/webhooks/stripe' && req.method === 'POST') {
        const raw = await req.text();
        const evt = await verifyStripeWebhook(env, raw, req.headers.get('stripe-signature'));
        if (!evt) return new Response('bad stripe sig', { status: 400 });
        if (evt.type === 'checkout.session.completed' || evt.type === 'checkout.session.async_payment_succeeded') {
          const s = evt.data?.object;
          const token: string | undefined = s?.metadata?.order_token ?? s?.client_reference_id;
          if (token && s?.payment_status === 'paid') {
            const o = await getOrderByToken(env, token);
            if (o) {
              ctx.waitUntil(
                confirmOrderPaid(env, o, {
                  amountPaid: Number(s.amount_total ?? env.PRICE_EUR_CARD),
                  method: 'stripe',
                  stripeSessionId: s.id,
                }),
              );
            }
          }
        }
        return Response.json({ received: true });
      }

      // 4. Вебхук Telegram-бота
      if (path === '/webhooks/telegram' && req.method === 'POST') {
        const sec = req.headers.get('x-telegram-bot-api-secret-token') ?? '';
        if (env.TG_WEBHOOK_SECRET && !timingSafeEqual(sec, env.TG_WEBHOOK_SECRET)) {
          return new Response('unauthorized', { status: 401 });
        }
        const update = await req.json();
        ctx.waitUntil(handleTelegramWebhook(env, update));
        return Response.json({ ok: true });
      }

      // 5. Персональная страница заказа и PDF: /p/<token>[/claim|/stripe|/invoice.pdf|/act.pdf]
      const m = path.match(/^\/p\/([A-Za-z0-9_-]+)(?:\/(claim|stripe|invoice\.pdf|act\.pdf))?$/);
      if (m) {
        const o = await getOrderByToken(env, m[1]);
        if (!o) return new Response('Заказ не найден', { status: 404 });
        const sub = m[2];

        if (!sub && req.method === 'GET') return renderOrderPage(env, o);

        if (sub === 'claim' && req.method === 'POST') {
          ctx.waitUntil(markOrderClaimed(env, o, 'на странице оплаты'));
          return Response.redirect(payUrl(env, o), 303);
        }

        if (sub === 'stripe' && req.method === 'POST' && o.currency === 'EUR' && o.status !== 'paid') {
          const sess = await createStripeCheckout(env, o);
          if (!sess) return new Response('Не удалось создать сессию Stripe', { status: 502 });
          await updateOrder(env, o.id, { stripe_session_id: sess.id });
          return Response.redirect(sess.url, 303);
        }

        if (sub === 'invoice.pdf' && req.method === 'GET') {
          const bytes =
            o.currency === 'EUR'
              ? await buildEuInvoicePdf(env, o, o.status === 'paid')
              : await buildRuCompanyInvoicePdf(env, o);
          const fname = o.currency === 'EUR' ? `${o.status === 'paid' ? 'Facture' : 'Devis'}-${o.invoice_number ?? o.code}.pdf` : `Schet-${o.code}.pdf`;
          return new Response(bytes, {
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': `inline; filename="${fname}"`,
            },
          });
        }

        if (sub === 'act.pdf' && req.method === 'GET' && o.payer_type === 'company') {
          const bytes = await buildRuCompanyActPdf(env, o);
          return new Response(bytes, {
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': `inline; filename="Akt-${o.code}.pdf"`,
            },
          });
        }
      }

      if (path === '/' || path === '/health') return Response.json({ ok: true, service: 'comfyui-course-payments' });
      return new Response('not found', { status: 404 });
    } catch (e) {
      console.error('unhandled error', e);
      return new Response('internal error', { status: 500 });
    }
  },

  /** Почасовой крон: напоминания об оплате (за 1 день и в день дедлайна) и автоотмена просроченных заявок */
  async scheduled(_ctrl: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const ts = now();
    const open = await listOpenOrders(env);

    for (const o of open) {
      const dl = deadline(env, o);

      // Если клиент уже нажал «Я оплатил(а)», автоматически не отменяем
      if (ts > dl && o.status === 'pending') {
        const ok = await transitionStatus(env, o.id, ['pending'], 'cancelled', { cancelled_at: ts });
        if (ok) {
          const m = cancelledMail(env, o);
          await sendMail(env, o.email, m.subject, m.body);
          if (o.tg_user_id) {
            await sendMessage(env, o.tg_user_id, `Срок оплаты по заявке <b>${escapeHtml(o.code)}</b> истёк, заявка отменена.`);
          }
          await sendAdmin(env, `⌛ Автоотмена просроченной заявки <b>${escapeHtml(o.code)}</b> (${escapeHtml(o.email)})`);
        }
        continue;
      }

      if (o.status !== 'pending' || ts - o.created_at < 4 * 3600) continue;

      const todayMsk = moscowDateKey(ts);
      const dlDateMsk = moscowDateKey(dl);
      const prevDateMsk = moscowDateKey(dl - 86400);
      const hourMsk = moscowHour(ts);

      // 1-е напоминание: за один день до дедлайна (за 24 ч или накануне с 10:00 МСК)
      if (
        !o.reminder_sent_at &&
        todayMsk < dlDateMsk &&
        ((dl - ts <= 24 * 3600) || (todayMsk === prevDateMsk && hourMsk >= 10))
      ) {
        await updateOrder(env, o.id, { reminder_sent_at: ts });
        const m = reminderMail(env, o);
        await sendMail(env, o.email, m.subject, m.body);
      }

      // 2-е напоминание: утром в день дедлайна (с 09:00 МСК), если всё ещё не оплачено
      if (!o.reminder2_sent_at && todayMsk === dlDateMsk && hourMsk >= 9 && ts < dl) {
        await updateOrder(env, o.id, { reminder2_sent_at: ts });
        const m = finalReminderMail(env, o);
        await sendMail(env, o.email, m.subject, m.body);
      }
    }
  },
};
