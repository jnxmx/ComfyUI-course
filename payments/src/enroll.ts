import { adminOrderKb, adminOrderText } from './bot';
import { lookupByInn } from './dadata';
import { createOrder, findRecentOrderByEmail, getOrderByTallyId, updateOrder } from './db';
import { orderCreatedMail, sendMail, type Attachment } from './mail';
import { buildEuInvoicePdf, buildRuCompanyInvoicePdf } from './pdf';
import { classifyPaymentChoice } from './tally';
import { sendAdmin, sendDocument } from './telegram';
import type { Currency, Env, Order, PayerType } from './types';

export interface EnrollmentInput {
  tallyResponseId?: string | null;
  name: string | null;
  email: string;
  telegram: string | null;
  phone?: string | null;
  paymentChoiceText: string;
  currency?: Currency;
  payerType?: PayerType;
  customAmountMinor?: number | null;
  companyInn?: string | null;
  companyName?: string | null;
  rawFields: string;
  tgUserId?: number | null;
}

export async function submitEnrollment(
  env: Env,
  params: EnrollmentInput,
): Promise<{ order: Order; duplicate: boolean }> {
  const email = params.email.trim().toLowerCase();
  const cleanInn = (params.companyInn ?? '').replace(/\D/g, '');
  const validInn = cleanInn.length === 10 || cleanInn.length === 12 ? cleanInn : null;

  if (params.tallyResponseId) {
    const existing = await getOrderByTallyId(env, params.tallyResponseId);
    if (existing) return { order: existing, duplicate: true };
  }

  const classified = classifyPaymentChoice(params.paymentChoiceText, validInn);
  const currency = params.currency ?? classified.currency;
  const payerType = params.payerType ?? classified.payerType;
  const customAmountMinor = params.customAmountMinor ?? classified.customAmountMinor;

  const recent = await findRecentOrderByEmail(env, email, currency, payerType, 300);
  if (recent) {
    if (params.tgUserId && !recent.tg_user_id) {
      await updateOrder(env, recent.id, { tg_user_id: params.tgUserId });
      recent.tg_user_id = params.tgUserId;
    }
    return { order: recent, duplicate: true };
  }

  let companyKpp: string | null = null;
  let companyAddress: string | null = null;
  let companyOgrn: string | null = null;
  let companyName = params.companyName ?? null;
  if (payerType === 'company' && validInn) {
    const info = await lookupByInn(env, validInn);
    if (info) {
      companyName = info.name || companyName;
      companyKpp = info.kpp;
      companyAddress = info.address;
      companyOgrn = info.ogrn;
    }
  }

  const amount =
    customAmountMinor ??
    (currency === 'EUR'
      ? Number(env.PRICE_EUR_IBAN)
      : payerType === 'company'
        ? Number(env.PRICE_RUB_COMPANY)
        : Number(env.PRICE_RUB_PERSON));

  const order = await createOrder(env, {
    tally_response_id: params.tallyResponseId ?? null,
    currency,
    payer_type: payerType,
    amount,
    name: params.name,
    email,
    telegram: params.telegram,
    phone: params.phone ?? null,
    company_inn: validInn,
    company_kpp: companyKpp,
    company_name: companyName,
    company_address: companyAddress,
    company_ogrn: companyOgrn,
    raw_fields: params.rawFields,
  });

  if (params.tgUserId) {
    await updateOrder(env, order.id, { tg_user_id: params.tgUserId });
    order.tg_user_id = params.tgUserId;
  }

  return { order, duplicate: false };
}

export async function onOrderCreated(env: Env, o: Order): Promise<void> {
  const attachments: Attachment[] = [];
  if (o.payer_type === 'company') {
    const pdf = await buildRuCompanyInvoicePdf(env, o);
    attachments.push({ filename: `Schet-${o.code}.pdf`, bytes: pdf });
  } else if (o.currency === 'EUR') {
    const pdf = await buildEuInvoicePdf(env, o, false);
    attachments.push({ filename: `Devis-${o.code}.pdf`, bytes: pdf });
  }

  const m = orderCreatedMail(env, o);
  await sendMail(env, o.email, m.subject, m.body, attachments);

  await sendAdmin(env, adminOrderText(env, o, '🆕 Новая заявка'), adminOrderKb(env, o));
  if (attachments[0]) {
    await sendDocument(env, env.ADMIN_CHAT_ID, attachments[0].filename, attachments[0].bytes);
  }
}
