// Soumissions (v3): viven en la base de la app. GHL recibe contacto, oportunidad, etiquetas, notas y mensajes.
import { q, one, num, iso } from './db.js';
import { bad, forbidden } from './http.js';
import { getProduct, getAddon } from './catalog.js';
import { getUser, listUsers, isAdmin, seesAll } from './users.js';
import { getSettings } from './settings.js';
import { logEvent } from './events.js';
import { messageClient, pdfLink } from './messaging.js';
import { renderPdf } from './pdf.js';
import { createOpportunity, updateOpportunity, addTags, addNote } from './ghl.js';
import { priceLines, totals, money, withRebate, specialOf } from '../public/pricing.js';

export const STATUSES = ['draft', 'sent', 'reminder', 'accepted', 'deposit', 'financing', 'lost', 'paid'];
// Pagos: el cliente puede dar un acompte (depósito) y pagar el resto después, o pasar por un financiamiento
export const PAY_METHODS = ['cash', 'cheque', 'transfer', 'card', 'financing', 'other'];
const PAYABLE = ['sent', 'reminder', 'accepted', 'deposit', 'financing'];
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const paidOf = (r) => r2((r.payments || []).reduce((a, p) => a + (Number(p.amount) || 0), 0));
const REVIEW = ['none', 'requested', 'completed', 'not_completed'];
const s = (v, n) => String(v ?? '').trim().slice(0, n);
const err = (status, m) => Object.assign(new Error(m), { status });

/* ---------- Vista ---------- */
export function view(r, { internal = true } = {}) {
  if (!r) return null;
  // interno: comisión, « Directeur des ventes », precio base, mínimo y « Spécial » (el cliente nunca los ve)
  const lines = (r.lines || []).map(({ commission, commissionUnit, directeur, directeurUnit, special, base, basePrice, minPrice, ...l }) => (internal
    ? { ...l, base, commission, commissionUnit, directeur, directeurUnit, special, basePrice, minPrice } : l));
  return {
    id: r.id, number: r.number, status: r.status, lang: r.lang, contact: r.contact, seller: r.seller, createdBy: r.created_by,
    lines, subtotal: num(r.subtotal), tps: num(r.tps), tvq: num(r.tvq), total: num(r.total),
    ...(internal ? { commission: num(r.commission), directeur: (r.lines || []).reduce((a, l) => a + (Number(l.directeur) || 0), 0), internalNote: r.internal_note } : {}),
    notes: r.notes, validDays: r.valid_days, issueDate: r.issue_date ? new Date(r.issue_date).toISOString().slice(0, 10) : null,
    sentAt: iso(r.sent_at), reminderAt: iso(r.reminder_at), acceptedAt: iso(r.accepted_at), lostAt: iso(r.lost_at), paidAt: iso(r.paid_at),
    // Una soumission marcada « Payée » antes de registrar pagos se considera pagada al completo
    payments: r.payments || [], paidAmount: r.status === 'paid' && !(r.payments || []).length ? num(r.total) : paidOf(r),
    balance: r.status === 'paid' ? 0 : r2(num(r.total) - paidOf(r)),
    financing: r.financing || null, financingAt: iso(r.financing_at), financingProvider: r.financing_provider || null,
    deleteRequest: r.delete_requested_at ? { at: iso(r.delete_requested_at), by: r.delete_requested_by, reason: r.delete_reason || '' } : null,
    reviewStatus: r.review_status, reviewRequestedAt: iso(r.review_requested_at), reviewDoneAt: iso(r.review_done_at),
    ghlContactId: r.ghl_contact_id, ghlOpportunityId: r.ghl_opportunity_id,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    signedAt: iso(r.signed_at), signedName: r.signed_name || null, signature: r.signature || null,
    ...(internal ? { signedIp: r.signed_ip || null } : {}),
  };
}

// « Admin View » voit tout mais ne modifie que ses propres soumissions
const own = (user, r) => r.seller === user.name || r.created_by === user.name;
const canSee = (user, r) => seesAll(user) || own(user, r);
export async function getRow(user, id, { write = false } = {}) {
  const r = await one('select * from ec_estimates where id = $1', [Number(id)]);
  if (!r || !canSee(user, r)) throw err(404, 'not_found');
  if (write && !isAdmin(user) && !own(user, r)) throw forbidden();
  return r;
}

/* ---------- Armar las líneas desde el catálogo (no se confía en precios del navegador) ---------- */
// items: [{ type:'product', productId, qty, base, commission?, directeur?, special? }] | [{ type:'addon', addonId, qty, price }]
// commission = comisión por unidad en $ elegida por el vendedor (si falta: % del vendedor)
// directeur  = « Directeur des ventes » por unidad (solo si está activado en Réglages)
// special    = precio « Spécial » (volumen) en una centrale o un Steffes: solo el admin completo lo activa;
//              baja la base y el mínimo (central −500 $, Steffes −1 000 $). Al modificar, una línea que ya era Spécial lo conserva.
// Texto de la línea modificado a mano en la soumission (opcional): reemplaza la descripción del catálogo
const customDesc = (it) => (typeof it?.description === 'string' && it.description.trim() ? s(it.description, 6000) : null);
const amount = (v, i, what) => {
  const n = Number(String(v).replace(',', '.').replace(/\s/g, ''));
  if (!(Number.isFinite(n) && n >= 0 && n <= 1_000_000)) throw bad(`Ligne ${i + 1}: ${what} invalide`);
  return Math.round(n * 100) / 100;
};
export async function buildLines(items, lang, ctx = {}) {
  if (!Array.isArray(items) || !items.length) throw bad('Choisissez au moins un équipement');
  if (items.length > 40) throw bad('Maximum 40 lignes');
  const out = [];
  for (const [i, it] of items.entries()) {
    const qty = Number(it?.qty);
    if (it?.type === 'product') {
      const p = await getProduct(Number(it.productId));
      if (!p) throw bad(`Ligne ${i + 1}: produit introuvable`);
      if (!(Number.isInteger(qty) && qty >= 1 && qty <= 50)) throw bad(`Ligne ${i + 1}: quantité invalide`);
      const off = p.basePrice > 0 ? specialOf(p.categoryCode) : 0;
      const special = !!it.special && off > 0 && (ctx.admin || (ctx.prevSpecial || new Set()).has(p.id));
      if (it.special && off > 0 && !special) throw forbidden('Seul l’administrateur peut activer le prix Spécial');
      const cut = special ? off : 0;
      const base = it.base === undefined || it.base === '' ? Math.max(0, p.basePrice - cut) : amount(it.base, i, 'prix');
      const commissionUnit = it.commission !== undefined && it.commission !== null && it.commission !== '' ? amount(it.commission, i, 'commission') : null;
      const directeurUnit = (ctx.directeur || (ctx.prevDirecteur || new Set()).has(p.id)) && it.directeur !== undefined && it.directeur !== null && it.directeur !== '' ? amount(it.directeur, i, 'montant Directeur des ventes') : 0;
      out.push({
        kind: 'equipment', productId: p.id, name: p.name, model: p.model,
        description: customDesc(it) ?? withRebate((lang === 'en' && p.descriptionEn) || p.descriptionFr, p, lang), ...(customDesc(it) ? { customDesc: true } : {}), qty, base,
        basePrice: Math.max(0, p.basePrice - cut), minPrice: p.minPrice > 0 ? Math.max(0, p.minPrice - cut) : 0, tax: 'added', attachments: p.attachments,
        commissionUnit, directeurUnit, ...(special ? { special: true } : {}),
      });
    } else if (it?.type === 'addon') {
      const a = await getAddon(Number(it.addonId));
      if (!a) throw bad(`Ligne ${i + 1}: option introuvable`);
      const maxQty = a.priceMode === 'per_foot' ? 500 : 50;
      if (!(Number.isInteger(qty) && qty >= 1 && qty <= maxQty)) throw bad(`Ligne ${i + 1}: quantité invalide`);
      let price = a.price;
      if (a.editable && it.price !== undefined && it.price !== '') {
        price = Number(String(it.price).replace(',', '.').replace(/\s/g, ''));
        if (!Number.isFinite(price) || Math.abs(price) > 1_000_000 || (price < 0 && a.kind !== 'credit')) throw bad(`Ligne ${i + 1}: prix invalide`);
      }
      out.push({
        kind: 'addon', addonId: a.id, addonKind: a.kind, name: a.name, model: a.model,
        description: customDesc(it) ?? ((lang === 'en' && a.descriptionEn) || a.descriptionFr), ...(customDesc(it) ? { customDesc: true } : {}), qty, price: Math.round(price * 100) / 100, tax: a.tax,
        unit: a.priceMode === 'per_foot' ? 'ft' : a.priceMode === 'per_head' ? 'head' : '',
      });
    } else throw bad(`Ligne ${i + 1}: type invalide`);
  }
  return out;
}

const cleanContact = (c) => {
  if (!c?.id || !/^[A-Za-z0-9_-]{6,64}$/.test(String(c.id))) throw bad('Choisissez ou créez un client');
  return {
    id: String(c.id), name: s(c.name, 160) || 'Client', email: s(c.email, 120), phone: s(c.phone, 30),
    companyName: s(c.companyName, 120), address1: s(c.address1, 160), city: s(c.city, 80), postalCode: s(c.postalCode, 12),
  };
};

async function resolveSeller(user, name) {
  const want = s(name, 60).toLowerCase() || user.name;
  const u = await getUser(want);
  if (!u || !u.active) throw bad('Vendeur invalide');
  return u;
}

async function compute(body, user, prevLines = []) {
  const lang = body.lang === 'en' ? 'en' : 'fr';
  const seller = await resolveSeller(user, body.seller);
  const st = await getSettings();
  // si l’admin désactive « Directeur des ventes », les soumissions qui l’avaient déjà le gardent quand on les modifie
  const ctx = { admin: isAdmin(user), directeur: !!st.pricing?.directeur, prevSpecial: new Set(prevLines.filter((l) => l.special).map((l) => l.productId)),
    prevDirecteur: new Set(prevLines.filter((l) => Number(l.directeurUnit) > 0).map((l) => l.productId)) };
  const lines = priceLines(await buildLines(body.items, lang, ctx), seller.commissionPct);
  // Prix MINIMUM de la liste ECOAIR: solo una referencia para el vendedor. La comisión es libre (pedido de Nicolas,
  // 16 nov.): un precio al cliente bajo el mínimo ya no bloquea guardar ni enviar.
  return { lang, seller, lines, t: totals(lines) };
}

/* ---------- Crear / modificar ---------- */
// Vista previa: el PDF exacto que recibiría el cliente, sin guardar nada (botón «Voir le PDF» antes d’envoyer)
export async function previewEstimate(user, body) {
  const contact = cleanContact(body.contact);
  const { lang, seller, lines, t } = await compute(body, user);
  const st = await getSettings();
  const existing = body.id ? await getRow(user, body.id).catch(() => null) : null;
  const r = {
    id: 0, number: existing?.number ?? null, status: 'draft', lang, contact, seller: seller.name, lines,
    subtotal: t.subtotal, tps: t.tps, tvq: t.tvq, total: t.total, commission: t.commission,
    notes: s(body.notes, 2000), internal_note: '', valid_days: Number(st.estimate.validDays) || 30,
    issue_date: existing?.issue_date ?? null, created_at: new Date(), review_status: 'none',
  };
  return { e: { ...view(r, { internal: false }), preview: true }, st, sellerName: seller.display || seller.name, sellerPhone: seller.phone || '' };
}

export async function createEstimate(user, body, prevLines = []) {
  const contact = cleanContact(body.contact);
  const { lang, seller, lines, t } = await compute(body, user, prevLines);
  const st = await getSettings();
  const r = await one(
    `insert into ec_estimates (number, lang, contact, ghl_contact_id, seller, created_by, lines, subtotal, tps, tvq, total, commission, notes, internal_note, valid_days)
     values (nextval('ec_estimate_number'), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning *`,
    [lang, JSON.stringify(contact), contact.id, seller.name, user.name, JSON.stringify(lines), t.subtotal, t.tps, t.tvq, t.total, t.commission,
      s(body.notes, 2000), s(body.internalNote, 2000), Number(st.estimate.validDays) || 30],
  );
  await logEvent({ actor: user.name, action: 'estimate.created', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: seller.name, details: { total: t.total } });
  return r;
}

export async function updateEstimate(user, id, body) {
  const r0 = await getRow(user, id, { write: true });
  if (!['draft', 'sent', 'reminder'].includes(r0.status) && !isAdmin(user)) throw err(409, 'Cette soumission ne peut plus être modifiée');
  const contact = body.contact ? cleanContact(body.contact) : r0.contact;
  const { lang, seller, lines, t } = await compute({ ...body, seller: body.seller ?? r0.seller }, user, r0.lines || []);
  // Con pagos registrados: el total no puede quedar debajo de lo pagado; si sube, una « Payée » vuelve a « Acompte reçu »
  const paid = paidOf(r0);
  if (paid > t.total + 0.005) throw bad(`Le total (${money(t.total)}) ne peut pas être inférieur au montant déjà payé (${money(paid)})`);
  let status = r0.status;
  if ((r0.payments || []).length) {
    if (status === 'paid' && paid < t.total - 0.005) status = 'deposit';
    if (status === 'deposit' && paid >= t.total - 0.005) status = 'paid';
  }
  const r = await one(
    `update ec_estimates set lang=$2, contact=$3, ghl_contact_id=$4, seller=$5, lines=$6, subtotal=$7, tps=$8, tvq=$9, total=$10, commission=$11,
       notes=$12, internal_note=$13, status=$14, paid_at = case when $14 = 'paid' then coalesce(paid_at, now()) else null end, updated_at=now() where id=$1 returning *`,
    [r0.id, lang, JSON.stringify(contact), contact.id, seller.name, JSON.stringify(lines), t.subtotal, t.tps, t.tvq, t.total, t.commission,
      s(body.notes ?? r0.notes, 2000), s(body.internalNote ?? r0.internal_note, 2000), status],
  );
  const st = await getSettings();
  await logEvent({ actor: user.name, action: 'estimate.updated', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { before: num(r0.total), after: t.total } });
  if (r.ghl_opportunity_id) syncOpportunity(r, null).catch(() => {});
  return r;
}

const titleOf = (st, r) => `${st.estimate.prefix}${r.number} – ${r.contact?.name || ''}`;

/* ---------- GHL: oportunidad + etiquetas ---------- */
async function syncOpportunity(r, statusKey) {
  const st = await getSettings();
  // Acompte y financiamiento usan la etapa de « Acceptée » si no tienen una propia
  const map = statusKey ? st.ghl[statusKey] || (['deposit', 'financing'].includes(statusKey) ? st.ghl.accepted : null) || {} : {};
  const sellerUser = await getUser(r.seller);
  if (!r.ghl_opportunity_id) {
    if (!map.pipelineId) return null;
    const id = await createOpportunity({
      pipelineId: map.pipelineId, stageId: map.stageId, status: map.status || 'open', name: titleOf(st, r), contactId: r.ghl_contact_id,
      value: num(r.total), assignedTo: sellerUser?.ghlId,
    });
    if (id) await q('update ec_estimates set ghl_opportunity_id=$2 where id=$1', [r.id, id]);
    return id;
  }
  await updateOpportunity(r.ghl_opportunity_id, { pipelineId: map.pipelineId, stageId: map.stageId, status: map.status, value: num(r.total), name: titleOf(st, r) });
  return r.ghl_opportunity_id;
}

const TAGS = { sent: 'soumission-envoyee', reminder: 'soumission-rappel', accepted: 'soumission-acceptee', deposit: 'soumission-acompte', financing: 'financement-en-cours', lost: 'soumission-perdue', paid: 'soumission-payee', review: 'avis-demande', reviewed: 'avis-recu', financing_ok: 'financement-approuve', financing_no: 'financement-refuse' };

async function ghlEffects(r, statusKey, note, extraTags = []) {
  const warnings = [];
  try { await syncOpportunity(r, statusKey); } catch (e) { warnings.push('opportunity'); console.error('[opp]', e.message, JSON.stringify(e.detail || '').slice(0, 300)); }
  if (r.ghl_contact_id) {
    try { await addTags(r.ghl_contact_id, [TAGS[statusKey], ...extraTags.map((k) => TAGS[k])].filter(Boolean)); } catch (e) { warnings.push('tags'); console.error('[tags]', e.message); }
    if (note) { try { await addNote(r.ghl_contact_id, note); } catch (e) { warnings.push('note'); console.error('[note]', e.message); } }
  }
  return warnings;
}

/* ---------- Firma electrónica del cliente ---------- */
// El cliente entra con el enlace firmado (sin cuenta). Firmar = aceptar: estado «Acceptée» + GHL.
const SIGNABLE = ['draft', 'sent', 'reminder', 'lost', 'accepted', 'deposit', 'financing', 'paid'];
export async function signEstimate(id, { name, signature, agree }, meta = {}) {
  const r0 = await one('select * from ec_estimates where id = $1', [Number(id)]);
  if (!r0) throw err(404, 'not_found');
  if (r0.signed_at) throw err(409, 'already_signed');
  if (!SIGNABLE.includes(r0.status)) throw err(409, 'not_signable');
  const nm = s(name, 120);
  if (nm.length < 2) throw bad('name_required');
  if (agree !== true) throw bad('agree_required');
  const sig = String(signature || '');
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(sig) || sig.length < 400 || sig.length > 400_000) throw bad('signature_required');
  const st = await getSettings();
  const wasAccepted = ['accepted', 'deposit', 'financing', 'paid'].includes(r0.status);
  const r = await one(
    `update ec_estimates set signed_at = now(), signed_name = $2, signature = $3, signed_ip = $4, signed_ua = $5,
       status = case when status in ('deposit', 'financing', 'paid') then status else 'accepted' end, accepted_at = coalesce(accepted_at, now()), updated_at = now()
     where id = $1 and signed_at is null returning *`,
    [r0.id, nm, sig, s(meta.ip, 80), s(meta.ua, 300)]);
  if (!r) throw err(409, 'already_signed');
  const when = new Date(r.signed_at).toLocaleString('fr-CA', { timeZone: 'America/Toronto' });
  const warnings = await ghlEffects(r, r.status === 'lost' ? 'accepted' : r.status,
    `Soumission ${st.estimate.prefix}${r.number} ${wasAccepted ? 'signée' : 'acceptée et signée'} en ligne par ${nm} le ${when} (${money(r.total)})\nPDF signé: ${pdfLink(r.id)}`);
  await logEvent({ actor: 'client', action: 'estimate.signed', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { name: nm, warnings } });
  return r;
}

/* ---------- Ciclo de vida ---------- */
const FLOW = {
  send: { from: ['draft', 'sent', 'reminder'], to: 'sent' },
  remind: { from: ['sent', 'reminder'], to: 'reminder' },
  accept: { from: ['draft', 'sent', 'reminder', 'lost'], to: 'accepted' },
  lose: { from: ['draft', 'sent', 'reminder', 'accepted', 'deposit', 'financing'], to: 'lost' },
};
const STAMP = { sent: 'sent_at', reminder: 'reminder_at', accepted: 'accepted_at', lost: 'lost_at', paid: 'paid_at' };

export async function act(user, id, action, body = {}) {
  const st = await getSettings();
  let r = await getRow(user, id, { write: true });
  const seller = await getUser(r.seller);
  const sellerName = seller?.display || r.seller;
  const channels = Array.isArray(body.channels) ? body.channels.filter((c) => ['email', 'sms'].includes(c)) : ['email', 'sms'];
  let warnings = [];
  let sent = [];

  // Pago: completo (el saldo), acompte (un monto) o financiamiento (en curso → aprobado / rechazado)
  if (action === 'pay' || action === 'payment' || action === 'financing') {
    const total = num(r.total);
    const before = paidOf(r);
    const balance = r2(total - before);
    const fin = action === 'financing' ? String(body.step || '') : '';
    let pay = null;
    let to;
    let note;
    const extra = [];
    if (action === 'financing' && fin === 'start') {
      if (!['sent', 'reminder', 'accepted', 'deposit'].includes(r.status)) throw err(409, 'Action impossible dans cet état');
      const provider = s(body.provider, 80);
      r = await one(`update ec_estimates set status='financing', financing='pending', financing_at=now(), financing_provider=$2,
        accepted_at=coalesce(accepted_at, now()), updated_at=now() where id=$1 returning *`, [r.id, provider || null]);
      note = `Soumission ${st.estimate.prefix}${r.number}: financement en cours${provider ? ` (${provider})` : ''} — solde ${money(balance)} — par ${user.display}`;
      warnings.push(...await ghlEffects(r, 'financing', note));
      await logEvent({ actor: user.name, action: 'estimate.financing', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { step: 'start', provider } });
      return { estimate: r, warnings, sent };
    }
    if (action === 'financing' && fin === 'denied') {
      if (r.status !== 'financing') throw err(409, 'Action impossible dans cet état');
      to = before > 0 ? 'deposit' : 'accepted';
      r = await one(`update ec_estimates set status=$2, financing='denied', updated_at=now() where id=$1 returning *`, [r.id, to]);
      note = `Soumission ${st.estimate.prefix}${r.number}: financement refusé${r.financing_provider ? ` (${r.financing_provider})` : ''} — solde ${money(balance)} — par ${user.display}`;
      warnings.push(...await ghlEffects(r, to, note, ['financing_no']));
      await logEvent({ actor: user.name, action: 'estimate.financing', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { step: 'denied' } });
      return { estimate: r, warnings, sent };
    }
    if (action === 'financing' && fin !== 'approved') throw bad('Étape de financement invalide');
    if (!PAYABLE.includes(r.status) || (fin === 'approved' && r.status !== 'financing')) throw err(409, 'Action impossible dans cet état');
    if (balance <= 0) throw err(409, 'Cette soumission est déjà payée au complet');
    const full = action === 'pay' || fin === 'approved' || body.kind === 'full';
    const amt = full ? balance : r2(String(body.amount ?? '').replace(',', '.').replace(/\s/g, ''));
    if (!(amt > 0)) throw bad('Entrez le montant reçu');
    if (amt > balance + 0.005) throw bad(`Le montant dépasse le solde (${money(balance)})`);
    const method = fin === 'approved' ? 'financing' : PAY_METHODS.includes(body.method) ? body.method : 'other';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : new Date().toISOString().slice(0, 10);
    pay = { amount: amt, method, date, note: s(body.note, 200) || (fin === 'approved' ? s(r.financing_provider, 80) : ''), at: new Date().toISOString(), by: user.name };
    const after = r2(before + amt);
    to = after >= total - 0.005 ? 'paid' : r.status === 'financing' ? 'financing' : 'deposit';
    r = await one(`update ec_estimates set payments = payments || $2::jsonb, status=$3,
        paid_at = case when $3 = 'paid' then coalesce(paid_at, now()) else paid_at end,
        accepted_at = coalesce(accepted_at, now()),
        financing = case when $4 then 'approved' else financing end,
        updated_at=now() where id=$1 returning *`, [r.id, JSON.stringify([pay]), to, fin === 'approved']);
    const left = r2(total - after);
    const how = { cash: 'comptant', cheque: 'chèque', transfer: 'virement', card: 'carte', financing: 'financement', other: 'autre' }[method];
    note = fin === 'approved'
      ? `Soumission ${st.estimate.prefix}${r.number}: financement approuvé${r.financing_provider ? ` (${r.financing_provider})` : ''} — ${money(amt)} — payée au complet — par ${user.display}`
      : `Soumission ${st.estimate.prefix}${r.number}: paiement reçu ${money(amt)} (${how}) — payé ${money(after)} sur ${money(total)}${left > 0 ? ` — solde ${money(left)}` : ' — payée au complet'} — par ${user.display}`;
    if (fin === 'approved') extra.push('financing_ok');
    warnings.push(...await ghlEffects(r, to, note, extra));
    await logEvent({ actor: user.name, action: to === 'paid' ? 'estimate.paid' : 'estimate.payment', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { amount: amt, method, balance: left } });
    // Pagada → solicitud de reseña automática si está activada en Ajustes
    if (to === 'paid' && st.review.auto && r.review_status === 'none') {
      const rr = await act(user, r.id, 'review_request', { channels: st.review.channels });
      warnings.push(...rr.warnings);
      r = await one('select * from ec_estimates where id=$1', [r.id]);
    }
    return { estimate: r, warnings, sent };
  }

  if (FLOW[action]) {
    const f = FLOW[action];
    if (!f.from.includes(r.status) && !(action === 'lose' && r.status === 'paid' && isAdmin(user))) throw err(409, 'Action impossible dans cet état');
    if (action === 'send' || action === 'remind') {
      const pdf = () => renderPdf(view(r, { internal: false }), st, sellerName, seller?.phone || '');
      const m = await messageClient(r, action === 'send' ? 'send' : 'reminder', { channels, sellerName, pdf });
      sent = m.sent;
      warnings.push(...m.warnings);
      if (!sent.length) {
        const dnd = warnings.some((w) => w.startsWith('dnd_'));
        throw Object.assign(err(400, dnd ? 'Rien n’a été envoyé: ce client est en « Ne pas déranger » (DND) dans GoHighLevel' : 'Rien n’a été envoyé: vérifiez le courriel et le téléphone du client'), { detail: warnings });
      }
    }
    r = await one(`update ec_estimates set status=$2, ${STAMP[f.to]}=now(), updated_at=now() where id=$1 returning *`, [r.id, f.to]);
    const label = { send: 'envoyée', remind: 'rappel envoyé', accept: 'acceptée', lose: 'perdue' }[action];
    const reason = action === 'lose' ? s(body.reason, 200) : '';
    warnings.push(...await ghlEffects(r, f.to, `Soumission ${st.estimate.prefix}${r.number} ${label} (${money(r.total)})${reason ? ` — raison: ${reason}` : ''} — par ${user.display}${action === 'send' ? `\nPDF: ${pdfLink(r.id)}` : ''}`));
    await logEvent({ actor: user.name, action: `estimate.${f.to}`, target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { sent, warnings, ...(reason ? { reason } : {}) } });
    return { estimate: r, warnings, sent };
  }

  if (action === 'review_request') {
    if (r.status !== 'paid') throw err(409, 'La soumission doit être payée');
    const m = await messageClient(r, 'review', { channels, sellerName });
    if (!m.sent.length) throw Object.assign(err(400, m.warnings.includes('no_review_link') ? 'Ajoutez le lien d’avis dans les Réglages' : 'Rien n’a été envoyé: vérifiez le courriel et le téléphone du client'), { detail: m.warnings });
    r = await one(`update ec_estimates set review_status='requested', review_requested_at=now(), updated_at=now() where id=$1 returning *`, [r.id]);
    if (r.ghl_contact_id) { try { await addTags(r.ghl_contact_id, [TAGS.review]); } catch { m.warnings.push('tags'); } }
    await logEvent({ actor: user.name, action: 'review.requested', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { sent: m.sent } });
    return { estimate: r, warnings: m.warnings, sent: m.sent };
  }

  if (action === 'review_done' || action === 'review_failed') {
    if (r.status !== 'paid') throw err(409, 'La soumission doit être payée');
    const v = action === 'review_done' ? 'completed' : 'not_completed';
    r = await one('update ec_estimates set review_status=$2, review_done_at=now(), updated_at=now() where id=$1 returning *', [r.id, v]);
    if (v === 'completed' && r.ghl_contact_id) { try { await addTags(r.ghl_contact_id, [TAGS.reviewed]); } catch { warnings.push('tags'); } }
    await logEvent({ actor: user.name, action: `review.${v}`, target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { note: s(body.note, 300) || undefined } });
    return { estimate: r, warnings };
  }

  // Corrección manual (admin): cualquier estado
  if (action === 'set_status') {
    if (!isAdmin(user)) throw forbidden();
    const to = String(body.status || '');
    if (!STATUSES.includes(to)) throw bad('État invalide');
    // Volver a un estado sin pago (corrección): se borran los pagos y el financiamiento (quedan en el historial)
    const clearPay = !['deposit', 'financing', 'paid'].includes(to) && ((r.payments || []).length || r.financing);
    const cleared = clearPay ? { payments: r.payments, financing: r.financing } : undefined;
    r = await one(`update ec_estimates set status=$2${STAMP[to] ? `, ${STAMP[to]}=coalesce(${STAMP[to]}, now())` : ''}${clearPay ? `, payments='[]'::jsonb, financing=null, financing_at=null, financing_provider=null` : ''}${to !== 'paid' ? ', paid_at=null' : ''}, updated_at=now() where id=$1 returning *`, [r.id, to]);
    if (to !== 'draft') warnings = await ghlEffects(r, to, null);
    await logEvent({ actor: user.name, action: 'estimate.status_set', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: { status: to, cleared } });
    return { estimate: r, warnings };
  }

  if (action === 'duplicate') {
    const items = r.lines.map((l) => (l.kind === 'equipment'
      ? { type: 'product', productId: l.productId, qty: l.qty, base: l.base, commission: l.commissionUnit, directeur: l.directeurUnit, special: l.special, ...(l.customDesc ? { description: l.description } : {}) }
      : { type: 'addon', addonId: l.addonId, qty: l.qty, price: l.price, ...(l.customDesc ? { description: l.description } : {}) }));
    const copy = await createEstimate(user, { contact: r.contact, seller: r.seller, lang: r.lang, items, notes: r.notes }, r.lines);
    return { estimate: copy, warnings };
  }

  // Borrar: solo el administrador. El vendedor pide la supresión y el administrador la aprueba o la rechaza.
  if (action === 'delete_request') {
    if (isAdmin(user)) throw bad('L’administrateur peut supprimer directement');
    if (r.delete_requested_at) throw err(409, 'La suppression est déjà demandée');
    const reason = s(body.reason, 300);
    r = await one('update ec_estimates set delete_requested_at=now(), delete_requested_by=$2, delete_reason=$3, updated_at=now() where id=$1 returning *', [r.id, user.name, reason || null]);
    await logEvent({ actor: user.name, action: 'estimate.delete_requested', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller, details: reason ? { reason } : undefined });
    return { estimate: r, warnings };
  }
  if (action === 'delete_cancel') {
    if (!r.delete_requested_at) throw err(409, 'Aucune demande de suppression');
    if (!isAdmin(user) && r.delete_requested_by !== user.name) throw forbidden();
    r = await one('update ec_estimates set delete_requested_at=null, delete_requested_by=null, delete_reason=null, updated_at=now() where id=$1 returning *', [r.id]);
    await logEvent({ actor: user.name, action: isAdmin(user) ? 'estimate.delete_denied' : 'estimate.delete_cancelled', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller });
    return { estimate: r, warnings };
  }
  if (action === 'delete') {
    if (!isAdmin(user)) throw err(403, 'Seul l’administrateur peut supprimer une soumission. Demandez la suppression.');
    // En GHL la oportunidad queda « abandonnée » (no se borra) y el contacto recibe una nota
    if (r.ghl_opportunity_id) {
      try { await updateOpportunity(r.ghl_opportunity_id, { status: 'abandoned' }); } catch (e) { warnings.push('opportunity'); console.error('[opp]', e.message); }
    }
    if (r.status !== 'draft' && r.ghl_contact_id) {
      try { await addNote(r.ghl_contact_id, `Soumission ${st.estimate.prefix}${r.number} supprimée de l’application (${money(r.total)}) — par ${user.display}`); } catch { warnings.push('note'); }
    }
    await q('delete from ec_estimates where id=$1', [r.id]);
    await logEvent({ actor: user.name, action: 'estimate.deleted', target_type: 'estimate', target_id: r.id, title: titleOf(st, r), owner: r.seller,
      details: { status: r.status, total: num(r.total), paid: paidOf(r), ...(r.delete_requested_by ? { requestedBy: r.delete_requested_by, reason: r.delete_reason || undefined } : {}) } });
    return { estimate: null, warnings };
  }

  throw bad('Action invalide');
}

/* ---------- Lista, filtros, totales por estado, CSV ---------- */
export async function listEstimates(user, f = {}) {
  const where = [];
  const p = [];
  const add = (sql, v) => { p.push(v); where.push(sql.replace('?', `$${p.length}`)); };
  if (!seesAll(user)) { p.push(user.name); where.push(`(seller = $${p.length} or created_by = $${p.length})`); }
  if (f.seller) add('seller = ?', String(f.seller));
  if (f.from) add('created_at >= ?::date', String(f.from));
  if (f.to) add(`created_at < (?::date + interval '1 day')`, String(f.to));
  if (f.q) {
    p.push(`%${String(f.q).slice(0, 80)}%`);
    const a = p.length;
    p.push(String(f.q).replace(/\D/g, '') || '-1');
    where.push(`(contact->>'name' ilike $${a} or contact->>'email' ilike $${a} or contact->>'phone' ilike $${a} or number::text = $${p.length})`);
  }
  const base = where.length ? `where ${where.join(' and ')}` : '';
  // el filtro de estado no afecta los totales por estado (así se ven todos los montos)
  const statsP = [...p];
  const stats = await q(`select status, count(*)::int as n, coalesce(sum(total),0) as total, coalesce(sum(commission),0) as commission from ec_estimates ${base} group by status`, statsP);
  const p2 = [...statsP];
  let w2 = base;
  if (f.status && STATUSES.includes(f.status)) { p2.push(f.status); w2 += `${w2 ? ' and' : 'where'} status = $${p2.length}`; }
  if (f.deleteReq) w2 += `${w2 ? ' and' : 'where'} delete_requested_at is not null`;
  if (f.review) { p2.push(f.review); w2 += `${w2 ? ' and' : 'where'} status = 'paid' and review_status = any(string_to_array($${p2.length}, ','))`; }
  const limit = Math.min(Number(f.limit) || 50, 2000);
  const offset = Math.max(Number(f.offset) || 0, 0);
  p2.push(limit, offset);
  const rows = await q(`select *, count(*) over()::int as _n from ec_estimates ${w2} order by created_at desc, id desc limit $${p2.length - 1} offset $${p2.length}`, p2);
  return {
    estimates: rows.map((r) => view(r, { internal: true })),
    total: rows[0]?._n || 0,
    // demandes de suppression en attente (l’administrateur les approuve)
    deleteRequests: seesAll(user) ? (await one(`select count(*)::int as n from ec_estimates ${base ? `${base} and` : 'where'} delete_requested_at is not null`, statsP)).n : undefined,
    stats: Object.fromEntries(STATUSES.map((k) => {
      const x = stats.find((r) => r.status === k);
      return [k, { n: x?.n || 0, total: num(x?.total) || 0, ...(seesAll(user) ? { commission: num(x?.commission) || 0 } : {}) }];
    })),
  };
}

export async function csvExport(user, f) {
  const st = await getSettings();
  const { estimates } = await listEstimates(user, { ...f, limit: 2000 });
  const names = new Map((await listUsers({ all: true })).map((u) => [u.name, u.display]));
  const cols = ['Numéro', 'Date', 'État', 'Client', 'Téléphone', 'Courriel', 'Vendeur', 'Sous-total', 'TPS', 'TVQ', 'Total', ...(seesAll(user) ? ['Commission', 'Directeur des ventes'] : []), 'Envoyée', 'Acceptée', 'Payée', 'Avis', 'Montant payé', 'Solde', 'Financement'];
  const cell = (v) => { const x = String(v ?? ''); return /[",\n;]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
  const d = (x) => (x ? x.slice(0, 10) : '');
  const rows = estimates.map((e) => [
    `${st.estimate.prefix}${e.number}`, d(e.createdAt), e.status, e.contact?.name, e.contact?.phone, e.contact?.email, names.get(e.seller) || e.seller,
    e.subtotal, e.tps, e.tvq, e.total, ...(seesAll(user) ? [e.commission, e.directeur] : []), d(e.sentAt), d(e.acceptedAt), d(e.paidAt), e.reviewStatus, e.paidAmount, e.balance, e.financing || '',
  ]);
  return '﻿' + [cols, ...rows].map((r) => r.map(cell).join(',')).join('\r\n');
}

export { REVIEW };
