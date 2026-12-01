const router = require('express').Router();
const { query, getOne, getAll } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const sgMail = require('@sendgrid/mail');

const FROM_EMAIL    = process.env.FROM_EMAIL || 'accounting@acsbeverage.com';
const FROM_NAME     = process.env.FROM_NAME  || 'Toasted — ACS Beverage Co.';
const NOTIFY_EMAILS = (process.env.NOTIFY_EMAILS || 'kevin@acsbeverage.com,jessica@acsbeverage.com')
  .split(',').map(e => e.trim()).filter(Boolean);

// Rebuilds every combo line item from the combo's own current definition and each product's
// live 5-Case Brand Family price -- never trusts a client-submitted rate/tier/discountPct/notes
// for a combo item, since that's exactly the sort of thing a tampered request would try to change.
//
// Every case in the combo -- paid AND bonus -- stays tagged tier 'brand5' and priced at that
// product's own current 5-Case Brand Family rate (so the invoice genuinely shows 5-Case Brand
// Family pricing on every line, struck through, same as any other discounted standard-tier
// line elsewhere in the app), then the SAME flat discount percentage is applied to every line
// via the normal discountPct field. That percentage is whatever brings the combo's total gross
// brand5 value (paid + bonus cases) down to exactly the paid cases' own combined brand5 value --
// i.e. the bonus cases' cost is fully absorbed into an even discount spread across every case,
// paid and bonus alike, rather than billed separately, priced at $0, or labeled free.
//
// Bonus items still always carry the exact Notes string "100% BB". DA/billback for those lines
// is forced to $0 in the RA5 report by keying off that exact note (see renderRA5), independent
// of tier -- so a bonus item can share the paid items' real 'brand5' tier for pricing/display
// purposes while still never earning its own DA.
async function rebuildComboLineItems(combo, prodMap) {
  // order_items.cases is a whole-number database column -- a combo whose stored definition
  // somehow ended up with a non-integer case count (e.g. a bad edit that slipped past the
  // admin UI's own validation) must never be allowed to crash every order that applies it.
  // Round defensively here regardless of what's stored, on top of validating on save (below).
  // A combo item is whole cases, loose bottles, or both. An item somehow stored with neither
  // is healed to 1 case (same as before bottles were supported) rather than crashing the order.
  const items = (combo.items || []).map(i => {
    let cases = Math.max(0, Math.round(i.cases || 0));
    const bottles = Math.max(0, Math.round(i.bottles || 0));
    if (cases + bottles === 0) cases = 1;
    return { ...i, cases, bottles };
  });
  const brand5PerBottle = (sku) => { const p = prodMap[sku]; return p ? parseFloat(p.price_brand5) || 0 : 0; };
  const btlOf = (sku) => { const p = prodMap[sku]; return p ? (p.btl || 1) : 1; };
  // Value of a line in dollars, counting loose bottles at the same per-bottle 5-Case Brand
  // Family rate as the bottles inside a full case.
  const caseValue = (i) => ((i.cases || 0) * btlOf(i.sku) + (i.bottles || 0)) * brand5PerBottle(i.sku);

  const totalGrossValue = items.reduce((s, i) => s + caseValue(i), 0);
  const paidTargetValue = items.filter(i => !i.isBonus).reduce((s, i) => s + caseValue(i), 0);
  // Same % discount applied to every line -- computed so the combo's total nets out to exactly
  // the paid cases' full combined brand5 value, with the bonus cases' cost absorbed into it.
  const discountPct = totalGrossValue > 0
    ? Math.max(0, Math.min(100, (1 - (paidTargetValue / totalGrossValue)) * 100))
    : 0;

  return items.map(i => ({
    sku: i.sku, cases: i.cases || 0, bottles: i.bottles || 0,
    tier: 'brand5',
    discountPct,
    notes: i.isBonus ? '100% BB' : `Combo: ${combo.name}`,
    comboId: combo.id, comboBonus: !!i.isBonus,
  }));
}

// ACS Logistics products (warehousing clients' stock) live in the same products table but are a
// separate, admin-only pool. They may only be ordered on a SAMPLE order, only by an admin, and
// never mixed with ACS's own sellable products -- so the stock that comes off is always the
// logistics pool's, and a regular order can never quietly draw down (or be invoiced for)
// warehoused client stock. Returns an error message, or null when the items are fine.
async function validateLogisticsOrder(items, user, isSample) {
  const skus = [...new Set((items || []).filter(i => !i.is_fee && !i._fee && i.sku).map(i => i.sku))];
  if (!skus.length) return null;
  const rows = await getAll(`SELECT sku, COALESCE(warehouse,'main') AS warehouse FROM products WHERE sku = ANY($1)`, [skus]);
  const logisticsSkus = new Set(rows.filter(r => r.warehouse === 'acs_logistics').map(r => r.sku));
  if (!logisticsSkus.size) return null;
  if (!user || user.role !== 'admin') return 'Only an admin can order ACS Logistics products.';
  if (skus.some(sku => !logisticsSkus.has(sku))) return 'An order cannot mix ACS Logistics products with regular products. Place them on separate orders.';
  if (!isSample) return 'ACS Logistics products can only be ordered on a sample order.';
  return null;
}

// `since` (YYYY-MM-DD) limits the list to orders dated on/after that day PLUS every order that is
// still open (unconfirmed, confirmed, or delivered-but-unpaid) no matter how old, so Accounts
// Receivable and the Unconfirmed/Deliveries screens are always complete. Customers get all of
// their own (small) history. Returns { orders, olderCount } where olderCount is how many
// orders were left out.
async function buildOrdersList(user, since) {
    await ensureConfirmedAtColumn();
    const isAdmin    = user.role === 'admin';
    const isCustomer = user.role === 'customer';
    const useSince = !!since && !isCustomer;
    const COLS = `o.id, o.acct_id, o.rep_id, o.date, o.delivery, o.status, o.ever_delivered, o.order_type, o.po, o.notes, o.is_sample, o.labels_printed, o.waive_delivery, o.waive_broken_case, o.waive_crv, o.paid, o.paid_date, o.paid_amount, o.qbo_invoice_id, o.qbo_synced_at, o.partial_paid_amount, o.qbo_payment_id, o.ignored_qbo_payment_ids, ${CONFIRMED_DATE_SQL} AS confirmed_date`;
    let rows, total;
    if (isAdmin) {
      const vals = []; let where = '';
      if (useSince) { vals.push(since); where = `WHERE (o.date >= $1 OR o.status <> 'delivered' OR o.paid IS NOT TRUE)`; }
      rows = await getAll(`
        SELECT ${COLS}, a.name as acct_name, u.fname as rep_fname, u.lname as rep_lname
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        LEFT JOIN users u ON o.rep_id = u.id
        ${where}
        ORDER BY o.created_at DESC`, vals);
      total = useSince ? parseInt((await getOne('SELECT COUNT(*) AS n FROM orders')).n) : rows.length;
    } else if (isCustomer) {
      const cust = await getOne('SELECT acct_id FROM customer_users WHERE id=$1', [user.id]);
      if (!cust) return { orders: [], olderCount: 0 };
      rows = await getAll(`
        SELECT ${COLS}, a.name as acct_name
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        WHERE o.acct_id=$1 ORDER BY o.created_at DESC`, [cust.acct_id]);
      total = rows.length;
    } else {
      // Reps see every order for accounts assigned to them -- not just orders they personally
      // placed (an admin or a prior rep may have placed it).
      const vals = [user.id]; let extra = '';
      if (useSince) { vals.push(since); extra = ` AND (o.date >= $2 OR o.status <> 'delivered' OR o.paid IS NOT TRUE)`; }
      rows = await getAll(`
        SELECT ${COLS}, a.name as acct_name, u.fname as rep_fname, u.lname as rep_lname
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        LEFT JOIN users u ON o.rep_id = u.id
        WHERE a.rep=$1${extra} ORDER BY o.created_at DESC`, vals);
      total = useSince ? parseInt((await getOne('SELECT COUNT(*) AS n FROM orders o LEFT JOIN accounts a ON o.acct_id = a.id WHERE a.rep=$1', [user.id])).n) : rows.length;
    }
    const orderIds = rows.map(r => r.id);
    let items = [];
    if (orderIds.length > 0) {
      items = await getAll(
        `SELECT order_id, sku, cases, bottles, tier, discount_pct, is_fee, fee_amt, fee_count, is_manual, rate, notes, sample_full FROM order_items WHERE order_id = ANY($1) ORDER BY sort_order`,
        [orderIds]);
    }
    const _acctOfOrder = {}; rows.forEach(r => { _acctOfOrder[r.id] = r.acct_id; });
    const _lanes = await laneLookup(items.map(i => ({ sku: i.sku, tier: i.tier, fee: i.is_fee, acct: _acctOfOrder[i.order_id] })));
    const itemsByOrder = {};
    items.forEach(item => {
      if (!itemsByOrder[item.order_id]) itemsByOrder[item.order_id] = [];
      itemsByOrder[item.order_id].push({
        sku: item.sku, cases: item.cases, bottles: item.bottles,
        tier: item.tier, discountPct: parseFloat(item.discount_pct)||0,
        _fee: item.is_fee, feeAmt: item.fee_amt ? parseFloat(item.fee_amt) : undefined,
        count: item.fee_count, _manual: item.is_manual,
        rate: item.rate !== null ? parseFloat(item.rate) : undefined,
        notes: item.notes || '', sampleFull: !!item.sample_full,
        lanePrice: lanePriceOf(_lanes, item, _acctOfOrder[item.order_id]),
      });
    });
    const orders = rows.map(r => ({
      id: r.id, acct: r.acct_id, acctName: r.acct_name,
      rep: r.rep_id, repName: r.rep_fname ? r.rep_fname+' '+(r.rep_lname||'') : '',
      date: r.date ? r.date.toISOString().slice(0,10) : '',
      delivery: r.delivery ? r.delivery.toISOString().slice(0,10) : '',
      status: r.status, everDelivered: r.ever_delivered || false, orderType: r.order_type,
      po: r.po, notes: r.notes, isSample: r.is_sample,
      labelsPrinted: r.labels_printed||false,
      waiveDelivery: r.waive_delivery, waiveBrokenCase: r.waive_broken_case,
      waiveCRV: r.waive_crv, paid: r.paid,
      paidDate: r.paid_date ? r.paid_date.toISOString().slice(0,10) : null,
      paidAmount: r.paid_amount ? parseFloat(r.paid_amount) : null,
      qboInvoiceId: r.qbo_invoice_id, qboSyncedAt: r.qbo_synced_at,
      partialPaidAmount: r.partial_paid_amount ? parseFloat(r.partial_paid_amount) : null,
      qboPaymentId: r.qbo_payment_id || null,
      ignoredQboPayments: (r.ignored_qbo_payment_ids || '').split(',').filter(Boolean),
      confirmedAt: r.confirmed_date || null,
      items: itemsByOrder[r.id] || [],
    }));
    return { orders, olderCount: Math.max(0, total - rows.length) };
}

// confirmed_at records WHEN an order was confirmed (set once; never cleared), so reports can
// bucket an order into the month it was confirmed regardless of when it is delivered.
// Created on first use (safe to repeat), so no separate migration step is required.
let _confirmedAtReady = null;
function ensureConfirmedAtColumn() {
  if (!_confirmedAtReady) {
    // Also holds the "removed QuickBooks payments" list: QBO payment ids an admin removed from an order, so a
    // later "Fetch payments" doesn't just apply the same (wrong) payment again.
    _confirmedAtReady = query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ`)
      .then(() => query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ignored_qbo_payment_ids TEXT`))
      // Sample orders: a line marked "100% supplier funded" (otherwise the supplier funds the standard 50%).
      .then(() => query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS sample_full BOOLEAN DEFAULT FALSE`))
      .catch(err => { _confirmedAtReady = null; throw err; });
  }
  return _confirmedAtReady;
}
const CONFIRMED_DATE_SQL = `to_char(o.confirmed_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD')`;

// ---- Special-lane prices on order lines -------------------------------------------------------
// A line priced on a special/negotiated lane (anything other than the five standard tiers) has no
// stored price of its own -- the app looks the price up from the product's lane list. But the
// product list a rep or customer receives only contains lanes they've been given visibility to,
// so such lines priced out at $0.00 for them (invoice total showing just fees) while the admin
// saw the correct amount. To keep invoices/order totals identical for everyone who may view the
// order, the server attaches each line's lane price (per bottle) alongside it.
const STANDARD_TIER_IDS = ['frontline', 'mix12', 'acs3', 'brand3', 'brand5'];
async function laneLookup(entries) {
  const out = new Map();
  const custom = entries.filter(e => e.tier && !e.fee && !STANDARD_TIER_IDS.includes(e.tier));
  if (!custom.length) return out;
  const skus = [...new Set(custom.map(e => e.sku))];
  const tiers = [...new Set(custom.map(e => e.tier))];
  const rows = await getAll(
    'SELECT sku, tier_name, price, account_id, account_ids, corp_groups FROM product_tier_prices WHERE sku = ANY($1) AND tier_name = ANY($2)',
    [skus, tiers]);
  const bySkuTier = {};
  rows.forEach(r => { (bySkuTier[r.sku + '|' + r.tier_name] = bySkuTier[r.sku + '|' + r.tier_name] || []).push(r); });
  custom.forEach(e => {
    const cands = bySkuTier[e.sku + '|' + e.tier];
    if (!cands || !cands.length) return;
    const forAcct = cands.find(c => c.account_id === e.acct || (c.account_ids || []).includes(e.acct));
    const open = cands.find(c => !c.account_id && !(c.account_ids || []).length && !(c.corp_groups || []).length);
    const pick = forAcct || open || cands[0];
    out.set(e.sku + '|' + e.tier + '|' + e.acct, parseFloat(pick.price) || 0);
  });
  return out;
}
const lanePriceOf = (lanes, item, acct) => {
  const v = lanes.get(item.sku + '|' + item.tier + '|' + acct);
  return v === undefined ? undefined : v;
};

// ---- Memory protection for the bulk order list ---------------------------------------------
// This route returns every order + every line item (8,600+ and growing). Each build allocates
// many tens of MB transiently, and several people refreshing at once used to stack those up
// until Render killed the instance for exceeding its memory limit. So:
//  * identical concurrent requests share ONE build (single-flight),
//  * the finished JSON is reused for a few seconds, and is dropped the moment any order is
//    written (so it never serves stale data after a save),
//  * at most 2 builds run at the same time; the rest wait their turn.
const _ORD_TTL_MS = 8000;
const _ordCache = new Map();      // key -> { t, json }
const _ordInflight = new Map();   // key -> Promise<string>
let _ordVersion = 0;
function bustOrdersCache() { _ordVersion++; _ordCache.clear(); }
router.use((req, res, next) => {
  if (req.method !== 'GET') { bustOrdersCache(); res.on('finish', bustOrdersCache); }
  next();
});
let _ordActive = 0; const _ordWaiters = [];
async function _ordAcquire() {
  if (_ordActive < 2) { _ordActive++; return; }
  await new Promise(r => _ordWaiters.push(r));
}
function _ordRelease() {
  const next = _ordWaiters.shift();
  if (next) next(); else _ordActive--;
}
function _ordKey(user, since) {
  const base = user.role === 'admin' ? 'admin' : (user.role === 'customer' ? 'c:' : 'r:') + user.id;
  return base + '|' + (since || 'all');
}
async function getOrdersJson(user, since) {
  const key = _ordKey(user, since);
  const hit = _ordCache.get(key);
  if (hit && Date.now() - hit.t < _ORD_TTL_MS) return hit.json;
  if (_ordInflight.has(key)) return _ordInflight.get(key);
  const p = (async () => {
    await _ordAcquire();
    const ver = _ordVersion;
    try {
      const { orders, olderCount } = await buildOrdersList(user, since);
      const json = JSON.stringify({ ok: true, orders, olderCount, since: since || null });
      if (ver === _ordVersion) _ordCache.set(key, { t: Date.now(), json });
      return json;
    } finally { _ordRelease(); }
  })();
  _ordInflight.set(key, p);
  try { return await p; } finally { _ordInflight.delete(key); }
}

// One-time cleanup: take the delivery fee off an account's existing orders that haven't been paid or invoiced in
// QuickBooks yet (orders created before "no delivery fee" was turned on). GET = preview count, POST = apply.
async function waivedFeeOrders(acctId) {
  return getAll(
    `SELECT DISTINCT o.id FROM orders o JOIN order_items oi ON oi.order_id = o.id AND oi.sku = '__DELIVERY__'
      WHERE o.acct_id=$1 AND COALESCE(o.paid,FALSE)=FALSE AND COALESCE(o.partial_paid_amount,0)=0 AND COALESCE(o.qbo_invoice_id,'')=''`, [acctId]);
}
router.get('/waived-delivery-fees/:acctId', requireAdmin, async (req, res) => {
  try { res.json({ ok: true, count: (await waivedFeeOrders(req.params.acctId)).length }); }
  catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});
router.post('/waived-delivery-fees/:acctId', requireAdmin, async (req, res) => {
  try {
    const acct = await getOne('SELECT waive_delivery_always AS w FROM accounts WHERE id=$1', [req.params.acctId]);
    if (!acct || acct.w !== true) return res.status(400).json({ ok: false, error: 'This account is not set to "always waive delivery fee"' });
    const ids = (await waivedFeeOrders(req.params.acctId)).map(r => r.id);
    if (ids.length) {
      await query(`DELETE FROM order_items WHERE sku='__DELIVERY__' AND order_id = ANY($1)`, [ids]);
      await query(`UPDATE orders SET waive_delivery=TRUE WHERE id = ANY($1)`, [ids]);
    }
    res.json({ ok: true, count: ids.length, ids });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

router.get('/', requireAuth, async (req, res) => {
  try {
    const since = /^\d{4}-\d{2}-\d{2}$/.test(req.query.since || '') ? req.query.since : null;
    const json = await getOrdersJson(req.user, since);
    res.type('application/json').send(json);
  } catch (err) {
    console.error('Get orders error:', err.message);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

// Fetch one order's full line-item detail on demand -- used by Confirm/Edit/Invoice, which
// only ever need one order's items at a time, rather than requiring every order's items to
// already be loaded in bulk. Matches the exact same item shape the bulk route above returns,
// so the frontend can drop this straight into order.items with no other changes needed.
router.get('/:id/items', requireAuth, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const isCustomer = req.user.role === 'customer';
    const order = await getOne('SELECT id, acct_id, rep_id FROM orders WHERE id=$1', [req.params.id]);
    if (!order) return res.status(404).json({ ok: false, error: 'Order not found' });

    if (isCustomer) {
      const cust = await getOne('SELECT acct_id FROM customer_users WHERE id=$1', [req.user.id]);
      if (!cust || cust.acct_id !== order.acct_id) return res.status(403).json({ ok: false, error: 'Forbidden' });
    } else if (!isAdmin) {
      const acct = await getOne('SELECT rep FROM accounts WHERE id=$1', [order.acct_id]);
      if (!acct || acct.rep !== req.user.id) return res.status(403).json({ ok: false, error: 'Forbidden' });
    }

    const rows = await getAll('SELECT * FROM order_items WHERE order_id=$1 ORDER BY sort_order', [req.params.id]);
    const _lanes = await laneLookup(rows.map(i => ({ sku: i.sku, tier: i.tier, fee: i.is_fee, acct: order.acct_id })));
    const items = rows.map(item => ({
      sku: item.sku, cases: item.cases, bottles: item.bottles,
      tier: item.tier, discountPct: parseFloat(item.discount_pct) || 0,
      _fee: item.is_fee, feeAmt: item.fee_amt ? parseFloat(item.fee_amt) : undefined,
      count: item.fee_count, _manual: item.is_manual,
      rate: item.rate !== null ? parseFloat(item.rate) : undefined,
      notes: item.notes || '', sampleFull: !!item.sample_full,
      lanePrice: lanePriceOf(_lanes, item, order.acct_id),
    }));
    res.json({ ok: true, items });
  } catch (err) {
    console.error('Get order items error:', err.message);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

// Date-range-scoped version of the main orders+items query above, for reports that only need
// orders within a specific window rather than the entire order history pre-loaded in bulk.
// Mirrors the exact same per-role access rules and item/order shape, so a report converted to
// use this is a drop-in replacement for reading from the bulk-loaded ORDERS array -- built as
// its own separate route so it can't affect the existing bulk route or anything relying on it.
router.get('/report-data', requireAuth, async (req, res) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const isCustomer = req.user.role === 'customer';
    const from = req.query.from || null;
    const to = req.query.to || null;
    await ensureConfirmedAtColumn();
    // basis=confirmed: bucket orders by the date they were confirmed (falls back to the order
    // date for orders confirmed before confirmation dates were recorded).
    // basis=delivered: bucket by the DELIVERY date (falls back to the order date if none is set).
    const dateExpr = req.query.basis === 'delivered'
      ? `COALESCE(o.delivery, o.date)`
      : req.query.basis === 'confirmed'
      ? `COALESCE((o.confirmed_at AT TIME ZONE 'America/Los_Angeles')::date, o.date)`
      : 'o.date';
    let rows;
    if (isAdmin) {
      rows = await getAll(`
        SELECT o.*, ${CONFIRMED_DATE_SQL} AS confirmed_date, a.name as acct_name, u.fname as rep_fname, u.lname as rep_lname
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        LEFT JOIN users u ON o.rep_id = u.id
        WHERE ($1::date IS NULL OR ${dateExpr} >= $1) AND ($2::date IS NULL OR ${dateExpr} <= $2)
        ORDER BY o.created_at DESC`, [from, to]);
    } else if (isCustomer) {
      const cust = await getOne('SELECT acct_id FROM customer_users WHERE id=$1', [req.user.id]);
      if (!cust) return res.json({ ok: true, orders: [] });
      rows = await getAll(`
        SELECT o.*, ${CONFIRMED_DATE_SQL} AS confirmed_date, a.name as acct_name
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        WHERE o.acct_id=$1 AND ($2::date IS NULL OR ${dateExpr} >= $2) AND ($3::date IS NULL OR ${dateExpr} <= $3)
        ORDER BY o.created_at DESC`, [cust.acct_id, from, to]);
    } else {
      rows = await getAll(`
        SELECT o.*, ${CONFIRMED_DATE_SQL} AS confirmed_date, a.name as acct_name, u.fname as rep_fname, u.lname as rep_lname
        FROM orders o
        LEFT JOIN accounts a ON o.acct_id = a.id
        LEFT JOIN users u ON o.rep_id = u.id
        WHERE a.rep=$1 AND ($2::date IS NULL OR ${dateExpr} >= $2) AND ($3::date IS NULL OR ${dateExpr} <= $3)
        ORDER BY o.created_at DESC`, [req.user.id, from, to]);
    }
    const orderIds = rows.map(r => r.id);
    let items = [];
    if (orderIds.length > 0) {
      items = await getAll(
        `SELECT * FROM order_items WHERE order_id = ANY($1) ORDER BY sort_order`,
        [orderIds]);
    }
    const _acctOfOrder = {}; rows.forEach(r => { _acctOfOrder[r.id] = r.acct_id; });
    const _lanes = await laneLookup(items.map(i => ({ sku: i.sku, tier: i.tier, fee: i.is_fee, acct: _acctOfOrder[i.order_id] })));
    const itemsByOrder = {};
    items.forEach(item => {
      if (!itemsByOrder[item.order_id]) itemsByOrder[item.order_id] = [];
      itemsByOrder[item.order_id].push({
        sku: item.sku, cases: item.cases, bottles: item.bottles,
        tier: item.tier, discountPct: parseFloat(item.discount_pct)||0,
        _fee: item.is_fee, feeAmt: item.fee_amt ? parseFloat(item.fee_amt) : undefined,
        count: item.fee_count, _manual: item.is_manual,
        rate: item.rate !== null ? parseFloat(item.rate) : undefined,
        notes: item.notes || '', sampleFull: !!item.sample_full,
        lanePrice: lanePriceOf(_lanes, item, _acctOfOrder[item.order_id]),
      });
    });
    const orders = rows.map(r => ({
      id: r.id, acct: r.acct_id, acctName: r.acct_name,
      rep: r.rep_id, repName: r.rep_fname ? r.rep_fname+' '+(r.rep_lname||'') : '',
      date: r.date ? r.date.toISOString().slice(0,10) : '',
      delivery: r.delivery ? r.delivery.toISOString().slice(0,10) : '',
      status: r.status, everDelivered: r.ever_delivered || false, orderType: r.order_type,
      po: r.po, notes: r.notes, isSample: r.is_sample,
      labelsPrinted: r.labels_printed||false,
      waiveDelivery: r.waive_delivery, waiveBrokenCase: r.waive_broken_case,
      waiveCRV: r.waive_crv, paid: r.paid,
      paidDate: r.paid_date ? r.paid_date.toISOString().slice(0,10) : null,
      paidAmount: r.paid_amount ? parseFloat(r.paid_amount) : null,
      qboInvoiceId: r.qbo_invoice_id, qboSyncedAt: r.qbo_synced_at,
      partialPaidAmount: r.partial_paid_amount ? parseFloat(r.partial_paid_amount) : null,
      qboPaymentId: r.qbo_payment_id || null,
      ignoredQboPayments: (r.ignored_qbo_payment_ids || '').split(',').filter(Boolean),
      confirmedAt: r.confirmed_date || null,
      items: itemsByOrder[r.id] || [],
    }));
    res.json({ ok: true, orders });
  } catch (err) {
    console.error('Get report-scoped orders error:', err.message);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    await ensureConfirmedAtColumn();   // makes sure order_items.sample_full exists before items are saved
    let { id, acct, rep, date, delivery, status, orderType, po, notes,
            isSample, waiveDelivery, waiveBrokenCase, waiveCRV, items, placedByLabel,
            clientRequestId } = req.body;

    // Makes order submission safe to retry. If the browser's connection drops after this route
    // already created the order but before its response made it back (the response body arrives
    // truncated, so fetch's response.json() throws "Unexpected end of JSON input" -- the order
    // looks like it failed when it actually already went through), the old behavior told the rep
    // to submit again, which created a genuine duplicate order, deducted inventory twice, and
    // sent a second notification email. The frontend now generates one ID per order attempt and
    // resends the SAME one on any retry of that same attempt (a genuinely new order always gets
    // a new ID) -- so a retry that finds a matching client_request_id here just hands back the
    // order that attempt already created, instead of creating a second one.
    if (clientRequestId) {
      const existing = await getOne('SELECT id FROM orders WHERE client_request_id=$1', [clientRequestId]);
      if (existing) return res.json({ ok: true, id: existing.id });
    }

    // Combos: rebuild every combo-tagged line item from scratch server-side (see
    // rebuildComboLineItems above) -- applies to every order, not just customer submissions,
    // since combo pricing/DA/notes must never be trusted from any client.
    if (Array.isArray(items)) {
      const comboIds = [...new Set(items.filter(i => i.comboId).map(i => i.comboId))];
      if (comboIds.length) {
        const combos = await getAll('SELECT * FROM order_combos WHERE id = ANY($1)', [comboIds]);
        const comboMap = {};
        combos.forEach(c => { comboMap[c.id] = { id: c.id, name: c.name, items: c.items || [] }; });
        const comboSkus = [...new Set(combos.flatMap(c => (c.items || []).map(i => i.sku)))];
        const comboProducts = comboSkus.length ? await getAll('SELECT sku,btl,price_brand5 FROM products WHERE sku = ANY($1)', [comboSkus]) : [];
        const comboProdMap = {};
        comboProducts.forEach(p => { comboProdMap[p.sku] = p; });

        const nonComboItems = items.filter(i => !i.comboId);
        let rebuiltComboItems = [];
        for (const comboId of comboIds) {
          const combo = comboMap[comboId];
          if (!combo) return res.status(400).json({ ok: false, error: 'Selected combo no longer exists.' });
          const lines = await rebuildComboLineItems(combo, comboProdMap);
          rebuiltComboItems = rebuiltComboItems.concat(lines);
        }
        items = nonComboItems.concat(rebuiltComboItems);
      }
    }

    {
      const logisticsErr = await validateLogisticsOrder(items, req.user, !!isSample || orderType === 'sample');
      if (logisticsErr) return res.status(400).json({ ok: false, error: logisticsErr });
    }

    // Customers can only ever place orders under their own account --
    // never trust acct/rep values coming from a customer-role client.
    if (req.user.role === 'customer') {
      const cust = await getOne('SELECT acct_id FROM customer_users WHERE id=$1', [req.user.id]);
      if (!cust) return res.status(403).json({ ok: false, error: 'Customer account not found' });
      const custAcct = await getOne('SELECT rep, waive_delivery_always FROM accounts WHERE id=$1', [cust.acct_id]);
      acct = cust.acct_id;
      rep = custAcct ? custAcct.rep : null;
      status = 'unconfirmed';
      // A customer's own request can never decide this -- it's controlled entirely by the
      // account's permanent setting, set by an admin, not something a customer-role
      // submission should ever be able to claim for itself.
      waiveDelivery = !!(custAcct && custAcct.waive_delivery_always);

      // Enforce pricing-tier minimums server-side -- never trust the client's claimed tier.
      if (Array.isArray(items)) {
        const prodItems = items.filter(i => !i._fee);
        const skus = [...new Set(prodItems.map(i => i.sku))];
        const products = skus.length ? await getAll('SELECT sku,btl,producer FROM products WHERE sku = ANY($1)', [skus]) : [];
        const prodMap = {};
        products.forEach(p => { prodMap[p.sku] = p; });
        const bottleCount = (item) => {
          const p = prodMap[item.sku];
          const btl = p ? p.btl : 1;
          return (item.cases||0)*btl + (item.bottles||0);
        };
        const caseEquivalent = (item) => {
          const p = prodMap[item.sku];
          const btl = p ? p.btl : 1;
          return (item.cases||0) + (item.bottles||0)/btl;
        };
        const EPS = 0.001; // floating-point tolerance

        // 12 Btl Mix: 12 bottles total across the WHOLE order (any products), not just the
        // items a customer happened to tag with this tier -- the qualifying quantity can come
        // from anywhere in the cart.
        const hasMix12Item = prodItems.some(i => i.tier === 'mix12');
        const orderTotalBottles = prodItems.reduce((s,i) => s+bottleCount(i), 0);
        if (hasMix12Item && orderTotalBottles < 12) {
          return res.status(400).json({ ok: false, error: `12 Btl Mix pricing requires at least 12 bottles total across your whole order (any products) -- you have ${orderTotalBottles}.` });
        }

        // 3 Case ACS: 3 cases total (case-equivalent) across the WHOLE order (any products),
        // not just the items a customer happened to tag with this tier.
        const hasAcs3Item = prodItems.some(i => i.tier === 'acs3');
        const orderTotalCases = prodItems.reduce((s,i) => s+caseEquivalent(i), 0);
        if (hasAcs3Item && orderTotalCases < 3-EPS) {
          return res.status(400).json({ ok: false, error: `3 Case ACS pricing requires at least 3 cases total across your whole order (any products) -- you have ${orderTotalCases.toFixed(2)}.` });
        }

        // Brand Family tiers: minimum applies per-brand (producer), not per-SKU, measured in cases.
        // Combo-tagged items are exempt from this per-brand minimum -- a combo's own defined
        // bundle is what qualifies every item in it for 5-Case Brand Family pricing, even
        // though no single brand naturally reaches 5 cases within the combo on its own.
        const checkBrandTier = (tierId, minCases, label) => {
          const byBrand = {};
          prodItems.filter(i => i.tier === tierId && !i.comboId).forEach(i => {
            const p = prodMap[i.sku];
            const brand = p ? (p.producer || 'Unknown') : 'Unknown';
            byBrand[brand] = (byBrand[brand] || 0) + caseEquivalent(i);
          });
          for (const [brand, total] of Object.entries(byBrand)) {
            if (total < minCases-EPS) {
              return `${label} pricing requires at least ${minCases} cases of the same brand (${brand}) -- you have ${total.toFixed(2)}.`;
            }
          }
          return null;
        };
        const brand3Err = checkBrandTier('brand3', 3, '3 Case Brand Family');
        if (brand3Err) return res.status(400).json({ ok: false, error: brand3Err });
        const brand5Err = checkBrandTier('brand5', 5, '5 Case Brand Family');
        if (brand5Err) return res.status(400).json({ ok: false, error: brand5Err });
      }
    }

    if (!acct) return res.status(400).json({ ok: false, error: 'Missing required fields' });

    // For admin/rep-submitted orders (not customer, handled above), the order is always
    // credited to whoever the account is actually assigned to -- never whoever happens to
    // be logged in placing it. An admin placing an order for a rep's account must show that
    // rep, not Admin, regardless of what the client computed or sent.
    if (req.user.role !== 'customer') {
      const acctForOrder = await getOne('SELECT rep FROM accounts WHERE id=$1', [acct]);
      rep = (acctForOrder && acctForOrder.rep) || req.user.id;
    }

    // "Never charge this account a delivery fee" is enforced HERE, on the server, for every way an order can
    // arrive (new order, customer portal, PO import, resumed draft, reorder). Previously each screen had to
    // remember to apply it, and any that didn't (or had a stale account list) still added the $6 fee.
    {
      const feeAcct = await getOne('SELECT waive_delivery_always FROM accounts WHERE id=$1', [acct]);
      if (feeAcct && feeAcct.waive_delivery_always === true) {
        waiveDelivery = true;
        if (Array.isArray(items)) items = items.filter(i => i.sku !== '__DELIVERY__');
      }
    }

    // Order IDs are always assigned server-side as a true sequential ACS-NNNNN number --
    // never trust a client-provided id, and never generate one client-side. A number freed
    // by a deleted order is reused first, so deletions never leave a permanent gap in the
    // sequence; only once the reclaim pool is empty does the main counter advance.
    const freed = await getOne(
      `DELETE FROM freed_order_numbers WHERE number = (SELECT MIN(number) FROM freed_order_numbers) RETURNING number`
    );
    if (freed) {
      id = 'ACS-' + freed.number;
    } else {
      const seqRow = await getOne('UPDATE order_code_sequence SET next_seq = next_seq + 1 WHERE id=1 RETURNING next_seq - 1 as claimed');
      id = 'ACS-' + seqRow.claimed;
    }
    try {
      await query(`
        INSERT INTO orders (id,acct_id,rep_id,date,delivery,status,order_type,po,notes,
          is_sample,waive_delivery,waive_broken_case,waive_crv,client_request_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      `, [id, acct, rep, date, delivery, status||'unconfirmed', orderType||'standard',
          po||'', notes||'', !!isSample, !!waiveDelivery, !!waiveBrokenCase, !!waiveCRV, clientRequestId||null]);
    } catch (insertErr) {
      // A near-simultaneous retry (e.g. a double-click before the first request even finished)
      // can lose the race with the SELECT above and reach this INSERT after the first attempt's
      // insert already committed -- the unique index on client_request_id turns that into a
      // constraint violation here instead of a silent duplicate order. Recover by handing back
      // the order the winning request already created, same as the earlier idempotency check.
      if (clientRequestId && /client_request_id/.test(insertErr.message || '')) {
        const existing = await getOne('SELECT id FROM orders WHERE client_request_id=$1', [clientRequestId]);
        if (existing) return res.json({ ok: true, id: existing.id });
      }
      throw insertErr;
    }
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await query(`
          INSERT INTO order_items (order_id,sku,cases,bottles,tier,discount_pct,
            is_fee,fee_amt,fee_count,is_manual,rate,sort_order,notes,sample_full)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        `, [id, item.sku, item.cases||0, item.bottles||0, item.tier||'frontline',
            item.discountPct||0, !!item._fee, item.feeAmt||null, item.count||null,
            !!item._manual, item.rate||null, i, item.notes||null, !!item.sampleFull]);
      }
      // Deduct inventory for real (non-fee) product lines -- case-equivalent quantity per SKU,
      // matching the same calculation already used above for tier-minimum validation.
      const prodSkus = [...new Set(items.filter(i => !i._fee && i.sku).map(i => i.sku))];
      const prodRows = prodSkus.length ? await getAll('SELECT sku, btl FROM products WHERE sku = ANY($1)', [prodSkus]) : [];
      const btlBySku = {};
      prodRows.forEach(r => { btlBySku[r.sku] = r.btl || 1; });
      const caseEquivBySku = {};
      for (const item of items) {
        if (item._fee || !item.sku) continue;
        const btl = btlBySku[item.sku] || 1;
        const caseEquiv = (item.cases||0) + (item.bottles||0)/btl;
        caseEquivBySku[item.sku] = (caseEquivBySku[item.sku]||0) + caseEquiv;
      }
      // One statement for every SKU instead of one round trip per SKU -- an order with many
      // different products used to await a separate UPDATE for each one in sequence, and each
      // extra round trip is extra time this whole request can be caught mid-response by a
      // dropped connection or a proxy timeout (the "order actually went through, but you saw a
      // connection error" bug). unnest() zips the two arrays into per-SKU rows in one query.
      const stockSkus = Object.keys(caseEquivBySku);
      if (stockSkus.length) {
        const stockQtys = stockSkus.map(sku => caseEquivBySku[sku]);
        await query(
          `UPDATE products p SET stock = p.stock - u.qty
           FROM unnest($1::text[], $2::numeric[]) AS u(sku, qty)
           WHERE p.sku = u.sku`,
          [stockSkus, stockQtys]
        );
      }
    }
    sendOrderNotification(id, placedByLabel||req.user.fname+' '+(req.user.lname||''), req.user.email).catch(console.error);
    res.json({ ok: true, id });
  } catch (err) {
    console.error('Create order error:', err.message);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

// Serializes edits to the SAME order. Saving an order replaces all of its line items (delete
// everything, then insert the new set) and applies a stock delta from the old set. If two saves of
// one order overlapped -- a double-click on Save, a retry after a slow response -- both could delete
// before either inserted, leaving every line item (and every fee) on the order twice and applying
// the stock change twice. Running them one at a time makes the second save see the first's result.
const _orderPatchLocks = new Map();
async function withOrderLock(id, fn) {
  const prev = _orderPatchLocks.get(id) || Promise.resolve();
  let release;
  const mine = new Promise(r => { release = r; });
  const chain = prev.then(() => mine);
  _orderPatchLocks.set(id, chain);
  await prev;
  try { return await fn(); }
  finally { release(); if (_orderPatchLocks.get(id) === chain) _orderPatchLocks.delete(id); }
}

async function patchOrderHandler(req, res) {
  try {
    await ensureConfirmedAtColumn();
    if (req.user.role === 'customer') return res.status(403).json({ ok: false, error: 'Not permitted' });
    const { status, paid, paidDate, paidAmount, qboInvoiceId, qboSyncedAt, qboPaymentId,
            date, delivery, po, notes, items: itemsIn, labelsPrinted, partialPaidAmount,
            waiveDelivery, waiveBrokenCase, waiveCRV, isSample, orderType, clearPayment } = req.body;
    let items = itemsIn;
    // Removing a recorded payment (e.g. QuickBooks applied it to the wrong account) is an admin action.
    if (clearPayment && req.user.role !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only an admin can remove a payment' });
    }
    // Confirming an order is a deliberate, admin-only gatekeeping step -- reps can still edit
    // their own orders' other details through this same route, just not move the status itself
    // into confirmed.
    if (status === 'confirmed' && req.user.role !== 'admin') {
      return res.status(403).json({ ok: false, error: 'Only an admin can confirm an order' });
    }
    // "Never charge this account a delivery fee" also applies when an existing order is edited.
    let waiveDeliveryIn = waiveDelivery;
    if (Array.isArray(items) && items.some(i => i && i.sku === '__DELIVERY__')) {
      const own = await getOne('SELECT a.waive_delivery_always AS w FROM orders o JOIN accounts a ON a.id = o.acct_id WHERE o.id=$1', [req.params.id]);
      if (own && own.w === true) { items = items.filter(i => !i || i.sku !== '__DELIVERY__'); waiveDeliveryIn = true; }
    }
    // Checked BEFORE anything is saved, so a rejected edit changes nothing at all.
    if (Array.isArray(items)) {
      let effectiveSample = isSample;
      if (effectiveSample === undefined) {
        const cur = await getOne('SELECT is_sample FROM orders WHERE id=$1', [req.params.id]);
        effectiveSample = !!(cur && cur.is_sample);
      }
      const logisticsErr = await validateLogisticsOrder(items, req.user, !!effectiveSample);
      if (logisticsErr) return res.status(400).json({ ok: false, error: logisticsErr });
    }
    const updates = [], values = [];
    let idx = 1;
    if (clearPayment) {
      // Back to completely unpaid. The QuickBooks payment id being removed is remembered on the order so the
      // next "Fetch payments" skips it instead of re-applying it.
      updates.push(`ignored_qbo_payment_ids = CASE WHEN qbo_payment_id IS NULL OR qbo_payment_id = '' THEN ignored_qbo_payment_ids
                      WHEN COALESCE(ignored_qbo_payment_ids,'') = '' THEN qbo_payment_id ELSE ignored_qbo_payment_ids || ',' || qbo_payment_id END`);
      updates.push(`paid=FALSE`, `paid_date=NULL`, `paid_amount=NULL`, `partial_paid_amount=NULL`, `qbo_payment_id=NULL`);
    }
    if (status !== undefined)       { updates.push(`status=$${idx++}`);         values.push(status); }
    // Moving an order TO delivered permanently flags that its stock physically left the
    // warehouse. This flag is never cleared by any status change (including Unconfirm) --
    // Unconfirm only corrects the record, it doesn't mean the product came back on the shelf.
    if (status === 'delivered')     { updates.push(`ever_delivered=TRUE`); }
    // First time an order is confirmed, stamp when. Kept on later status changes/unconfirm.
    if (status === 'confirmed')     { updates.push(`confirmed_at=COALESCE(confirmed_at, NOW())`); }
    if (paid !== undefined)         { updates.push(`paid=$${idx++}`);            values.push(paid); }
    if (paidDate !== undefined && paidDate !== '')     { updates.push(`paid_date=$${idx++}`);       values.push(paidDate); }
    if (paidAmount !== undefined)   { updates.push(`paid_amount=$${idx++}`);     values.push(paidAmount); }
    if (qboInvoiceId !== undefined) { updates.push(`qbo_invoice_id=$${idx++}`); values.push(qboInvoiceId); }
    if (qboSyncedAt !== undefined)  { updates.push(`qbo_synced_at=$${idx++}`);  values.push(qboSyncedAt); }
    if (qboPaymentId !== undefined) { updates.push(`qbo_payment_id=$${idx++}`); values.push(qboPaymentId); }
    if (date !== undefined && date !== '')         { updates.push(`date=$${idx++}`);           values.push(date); }
    if (delivery !== undefined && delivery !== '') { updates.push(`delivery=$${idx++}`);       values.push(delivery); }
    if (po !== undefined)           { updates.push(`po=$${idx++}`);             values.push(po); }
    if (notes !== undefined)        { updates.push(`notes=$${idx++}`);          values.push(notes); }
    if (labelsPrinted !== undefined){ updates.push(`labels_printed=$${idx++}`); values.push(labelsPrinted); }
    if (partialPaidAmount !== undefined) { updates.push(`partial_paid_amount=$${idx++}`); values.push(partialPaidAmount); }
    if (waiveDeliveryIn !== undefined) { updates.push(`waive_delivery=$${idx++}`);    values.push(waiveDeliveryIn); }
    if (waiveBrokenCase !== undefined) { updates.push(`waive_broken_case=$${idx++}`); values.push(waiveBrokenCase); }
    if (waiveCRV !== undefined)        { updates.push(`waive_crv=$${idx++}`);         values.push(waiveCRV); }
    if (isSample !== undefined)        { updates.push(`is_sample=$${idx++}`);         values.push(isSample); }
    if (orderType !== undefined)       { updates.push(`order_type=$${idx++}`);        values.push(orderType); }
    if (updates.length > 0) {
      values.push(req.params.id);
      await query(`UPDATE orders SET ${updates.join(',')} WHERE id=$${idx}`, values);
    }
    // Replace line items if a new set was provided (order-edit flow)
    if (Array.isArray(items)) {
      // Same server-side combo recomputation as order creation -- an admin/rep adding a combo
      // while editing an existing order must never have its pricing/DA/notes trusted from the
      // client either.
      const editComboIds = [...new Set(items.filter(i => i.comboId).map(i => i.comboId))];
      if (editComboIds.length) {
        const editCombos = await getAll('SELECT * FROM order_combos WHERE id = ANY($1)', [editComboIds]);
        const editComboMap = {};
        editCombos.forEach(c => { editComboMap[c.id] = { id: c.id, name: c.name, items: c.items || [] }; });
        const editComboSkus = [...new Set(editCombos.flatMap(c => (c.items || []).map(i => i.sku)))];
        const editComboProducts = editComboSkus.length ? await getAll('SELECT sku,btl,price_brand5 FROM products WHERE sku = ANY($1)', [editComboSkus]) : [];
        const editComboProdMap = {};
        editComboProducts.forEach(p => { editComboProdMap[p.sku] = p; });
        const editNonComboItems = items.filter(i => !i.comboId);
        let editRebuiltItems = [];
        for (const comboId of editComboIds) {
          const combo = editComboMap[comboId];
          if (!combo) return res.status(400).json({ ok: false, error: 'Selected combo no longer exists.' });
          editRebuiltItems = editRebuiltItems.concat(await rebuildComboLineItems(combo, editComboProdMap));
        }
        items = editNonComboItems.concat(editRebuiltItems);
      }

      // Adjust inventory for the exact delta between old and new quantities per SKU, rather
      // than a blind restore-then-deduct -- a change from 3 cases to 5 should only move
      // stock by the 2-case difference, not the full 3 and then the full 5.
      const oldItems = await getAll('SELECT sku, cases, bottles, is_fee FROM order_items WHERE order_id=$1', [req.params.id]);
      const allSkus = [...new Set([...oldItems, ...items].filter(i => !i.is_fee && !i._fee && i.sku).map(i => i.sku))];
      const prodRows = allSkus.length ? await getAll('SELECT sku, btl FROM products WHERE sku = ANY($1)', [allSkus]) : [];
      const btlBySku = {};
      prodRows.forEach(r => { btlBySku[r.sku] = r.btl || 1; });
      const caseEquiv = (item) => {
        const btl = btlBySku[item.sku] || 1;
        return (item.cases||0) + (item.bottles||0)/btl;
      };
      const deltaBySku = {};
      oldItems.forEach(item => {
        if (item.is_fee || !item.sku) return;
        deltaBySku[item.sku] = (deltaBySku[item.sku]||0) - caseEquiv(item); // remove old commitment
      });
      items.forEach(item => {
        if (item._fee || !item.sku) return;
        deltaBySku[item.sku] = (deltaBySku[item.sku]||0) + caseEquiv(item); // apply new commitment
      });

      await query('DELETE FROM order_items WHERE order_id=$1', [req.params.id]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        await query(`
          INSERT INTO order_items (order_id,sku,cases,bottles,tier,discount_pct,
            is_fee,fee_amt,fee_count,is_manual,rate,sort_order,notes,sample_full)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        `, [req.params.id, item.sku, item.cases||0, item.bottles||0, item.tier||'frontline',
            item.discountPct||0, !!item._fee, item.feeAmt||null, item.count||null,
            !!item._manual, item.rate||null, i, item.notes||null, !!item.sampleFull]);
      }
      // Delta is "new minus old" in case-equivalents -- a positive delta means more was
      // ordered than before, so stock decreases by that amount (and vice versa). Batched into
      // one statement the same way as order creation above, for the same reason.
      const deltaSkus = Object.keys(deltaBySku).filter(sku => deltaBySku[sku] !== 0);
      if (deltaSkus.length) {
        const deltaQtys = deltaSkus.map(sku => deltaBySku[sku]);
        await query(
          `UPDATE products p SET stock = p.stock - u.delta
           FROM unnest($1::text[], $2::numeric[]) AS u(sku, delta)
           WHERE p.sku = u.sku`,
          [deltaSkus, deltaQtys]
        );
      }
    }
    if (updates.length === 0 && !Array.isArray(items)) {
      return res.status(400).json({ ok: false, error: 'Nothing to update' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Update order error:', err.message);
    res.status(500).json({ ok: false, error: 'Could not save order changes: ' + err.message });
  }
}
router.patch('/:id', requireAuth, (req, res) => withOrderLock(req.params.id, () => patchOrderHandler(req, res)));

router.delete('/:id', requireAdmin, async (req, res) => {
  try {
    // Restore inventory before deleting -- reverses exactly what was deducted when this order
    // was originally created -- BUT only when the product is still actually in the warehouse.
    // Checking current `status` here isn't enough: "Unconfirm" moves a 'delivered' order's
    // status back to 'unconfirmed' purely to fix the record (wrong invoice date, wrong PO,
    // etc.) -- it does NOT mean the product came back onto the shelf. So this checks the
    // permanent `ever_delivered` flag instead, which is set once the order is ever marked
    // delivered and is never cleared afterward. An order that's never been delivered (still
    // 'unconfirmed' or 'confirmed', pending delivery per the Deliveries page) still restores
    // normally.
    const orderRow = await getOne('SELECT status, ever_delivered FROM orders WHERE id=$1', [req.params.id]);
    const alreadyDelivered = orderRow && orderRow.ever_delivered;
    const oldItems = await getAll('SELECT sku, cases, bottles, is_fee FROM order_items WHERE order_id=$1', [req.params.id]);
    if (!alreadyDelivered) {
      const prodSkus = [...new Set(oldItems.filter(i => !i.is_fee && i.sku).map(i => i.sku))];
      const prodRows = prodSkus.length ? await getAll('SELECT sku, btl FROM products WHERE sku = ANY($1)', [prodSkus]) : [];
      const btlBySku = {};
      prodRows.forEach(r => { btlBySku[r.sku] = r.btl || 1; });
      const caseEquivBySku = {};
      for (const item of oldItems) {
        if (item.is_fee || !item.sku) continue;
        const btl = btlBySku[item.sku] || 1;
        const caseEquiv = (item.cases||0) + (item.bottles||0)/btl;
        caseEquivBySku[item.sku] = (caseEquivBySku[item.sku]||0) + caseEquiv;
      }
      const restoreSkus = Object.keys(caseEquivBySku);
      if (restoreSkus.length) {
        const restoreQtys = restoreSkus.map(sku => caseEquivBySku[sku]);
        await query(
          `UPDATE products p SET stock = p.stock + u.qty
           FROM unnest($1::text[], $2::numeric[]) AS u(sku, qty)
           WHERE p.sku = u.sku`,
          [restoreSkus, restoreQtys]
        );
      }
    }

    await query('DELETE FROM order_items WHERE order_id=$1', [req.params.id]);
    await query('DELETE FROM orders WHERE id=$1', [req.params.id]);
    // Reclaim this order's number so the next order created reuses it, rather than
    // leaving a permanent gap in the sequence. Only true ACS-NNNNN sequential IDs
    // are reclaimed -- anything else (old date-based test IDs, imported historical
    // IDs) is left alone.
    const match = req.params.id.match(/^ACS-(\d+)$/);
    if (match) {
      await query('INSERT INTO freed_order_numbers (number) VALUES ($1) ON CONFLICT DO NOTHING', [parseInt(match[1])]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete order error:', err.message);
    res.status(500).json({ ok: false, error: 'Server error' });
  }
});

async function sendOrderNotification(orderId, placedByLabel, placedByEmail) {
  try {
    if (!process.env.SENDGRID_API_KEY) {
      console.log('Order notification (no SendGrid):', orderId, 'by', placedByLabel);
      return;
    }
    const order = await getOne(`
      SELECT o.*, a.name as acct_name,
             u.fname as rep_fname, u.lname as rep_lname, u.email as rep_email
      FROM orders o
      LEFT JOIN accounts a ON o.acct_id = a.id
      LEFT JOIN users u ON o.rep_id = u.id
      WHERE o.id=$1`, [orderId]);
    if (!order) return;
    const items = await getAll('SELECT * FROM order_items WHERE order_id=$1 ORDER BY sort_order', [orderId]);
    const to = [...NOTIFY_EMAILS];
    if (order.rep_email && !to.map(e=>e.toLowerCase()).includes(order.rep_email.toLowerCase())) {
      to.push(order.rep_email);
    }

    const prodLines = items.filter(i => !i.is_fee);
    const feeLines   = items.filter(i => i.is_fee);
    const skus = [...new Set(prodLines.map(l => l.sku))];
    const products = skus.length ? await getAll(
      'SELECT sku,name,btl,price_frontline,price_mix12,price_acs3,price_brand3,price_brand5 FROM products WHERE sku = ANY($1)',
      [skus]
    ) : [];
    const prodBySku = {};
    products.forEach(p => { prodBySku[p.sku] = p; });
    const TIER_COL = { frontline:'price_frontline', mix12:'price_mix12', acs3:'price_acs3', brand3:'price_brand3', brand5:'price_brand5' };

    // A line item's tier might be a custom, account-specific pricing lane rather than one of
    // the 5 standard tiers -- look those up too, so they don't silently fall back to whatever
    // the Frontline price happens to be (often $0/unset, since the real price lives on the lane).
    const customLaneRows = prodLines.length ? await getAll(
      `SELECT ptp.sku, ptp.tier_name, ptp.price FROM product_tier_prices ptp
       JOIN order_items oi2 ON oi2.sku = ptp.sku AND oi2.tier = ptp.tier_name
       WHERE oi2.order_id = $1 AND (ptp.account_id = $2 OR ptp.account_id IS NULL)
       ORDER BY ptp.account_id NULLS LAST`,
      [orderId, order.acct_id]
    ) : [];
    const customLaneBySkuTier = {};
    customLaneRows.forEach(r => {
      const key = r.sku + '||' + r.tier_name;
      if (!(key in customLaneBySkuTier)) customLaneBySkuTier[key] = parseFloat(r.price); // first row wins -- account-specific already sorted ahead of the shared default
    });

    let subtotal = 0;
    const linesHtml = prodLines.map(l => {
      const prod = prodBySku[l.sku];
      const name = prod ? prod.name : l.sku;
      const btl = prod ? prod.btl : 1;
      const qtyLabel = (l.cases||0) + ' cs' + (l.bottles>0 ? ' + '+l.bottles+' btl' : '');
      // Price per bottle: a manual override always wins; otherwise prefer a matching custom
      // pricing lane; otherwise use the product's own price for this standard tier.
      let ratePerBottle;
      if (l.is_manual && l.rate !== null && l.rate !== undefined) {
        ratePerBottle = parseFloat(l.rate);
      } else if ((l.sku + '||' + l.tier) in customLaneBySkuTier) {
        ratePerBottle = customLaneBySkuTier[l.sku + '||' + l.tier];
      } else {
        const tierCol = TIER_COL[l.tier];
        ratePerBottle = prod && tierCol && prod[tierCol] !== null && prod[tierCol] !== undefined ? parseFloat(prod[tierCol]) : 0;
      }
      const totalBottles = (l.cases||0)*btl + (l.bottles||0);
      const discount = parseFloat(l.discount_pct)||0;
      const lineTotal = ratePerBottle * totalBottles * (1 - discount/100);
      subtotal += lineTotal;
      return `<tr>
        <td style="padding:6px 12px;border-bottom:1px solid #f0f0f0">${name}</td>
        <td style="padding:6px 12px;border-bottom:1px solid #f0f0f0;text-align:center">${qtyLabel}</td>
        <td style="padding:6px 12px;border-bottom:1px solid #f0f0f0;text-align:right;font-weight:600">$${lineTotal.toFixed(2)}</td>
      </tr>`;
    }).join('');

    const feeLabels = { '__DELIVERY__':'Delivery fee', '__BROKEN_CASE__':'Broken case fee', '__CRV__':'CA CRV' };
    const feesHtml = feeLines.map(f => {
      const label = feeLabels[f.sku] || f.sku;
      const amt = parseFloat(f.fee_amt)||0;
      const count = f.fee_count||1;
      const total = f.sku==='__BROKEN_CASE__' ? amt*count : amt;
      subtotal += total;
      return `<tr><td colspan="2" style="padding:4px 12px;color:#888;font-style:italic">${label}</td><td style="padding:4px 12px;text-align:right;color:#888">$${total.toFixed(2)}</td></tr>`;
    }).join('');

    sgMail.setApiKey(process.env.SENDGRID_API_KEY);
    await sgMail.sendMultiple({
      to,
      from: { email: FROM_EMAIL, name: FROM_NAME },
      subject: `New Order Has Been Placed - ${order.acct_name}`,
      text: `New order ${orderId} placed by ${placedByLabel} for ${order.acct_name}. Total: $${subtotal.toFixed(2)}`,
      html: `<div style="font-family:system-ui;max-width:600px;margin:32px auto">
        <div style="background:#1a1a1a;padding:20px 32px;border-radius:12px 12px 0 0">
          <span style="font-size:20px;font-weight:800;color:#fff">Toast<span style="color:#B8872C;font-weight:400;font-style:italic">ed</span></span>
        </div>
        <div style="background:#B8872C;padding:14px 32px">
          <div style="color:#fff;font-size:16px;font-weight:700">New Order — ${order.acct_name}</div>
          <div style="color:rgba(255,255,255,0.85);font-size:13px">Order ID: ${orderId} &bull; Placed by: ${placedByLabel} (Sales Rep)</div>
        </div>
        <div style="background:#fff;padding:24px 32px;border:1px solid #eee">
          <table style="width:100%;border-collapse:collapse;font-size:13px">
            <tr><td style="color:#888;padding:4px 0;width:140px">Account</td><td style="font-weight:600">${order.acct_name}</td></tr>
            <tr><td style="color:#888;padding:4px 0">Order Date</td><td>${order.date?new Date(order.date).toLocaleDateString():''}</td></tr>
            <tr><td style="color:#888;padding:4px 0">Delivery Date</td><td>${order.delivery?new Date(order.delivery).toLocaleDateString():''}</td></tr>
            <tr><td style="color:#888;padding:4px 0">Sales Rep</td><td>${order.rep_fname||''} ${order.rep_lname||''}${order.rep_email?' &lt;'+order.rep_email+'&gt;':''}</td></tr>
            ${order.po?`<tr><td style="color:#888;padding:4px 0">PO #</td><td>${order.po}</td></tr>`:''}
          </table>
          <div style="margin-top:20px">
            <table style="width:100%;border-collapse:collapse;font-size:13px">
              <thead><tr style="background:#f9f9f9">
                <th style="padding:8px 12px;text-align:left;color:#888;font-size:11px;text-transform:uppercase">Product</th>
                <th style="padding:8px 12px;text-align:center;color:#888;font-size:11px;text-transform:uppercase">Qty</th>
                <th style="padding:8px 12px;text-align:right;color:#888;font-size:11px;text-transform:uppercase">Total</th>
              </tr></thead>
              <tbody>${linesHtml}${feesHtml}</tbody>
              <tfoot><tr style="border-top:2px solid #222">
                <td colspan="2" style="padding:10px 12px;font-weight:700;font-size:15px">Order Total</td>
                <td style="padding:10px 12px;text-align:right;font-weight:700;font-size:15px;color:#B8872C">$${subtotal.toFixed(2)}</td>
              </tr></tfoot>
            </table>
          </div>
          ${order.notes?`<div style="margin-top:16px;padding:12px;background:#fffbe8;border-radius:8px;font-size:13px"><strong>Notes:</strong> ${order.notes}</div>`:''}
        </div>
        <div style="padding:14px 32px;background:#f9f9f9;border:1px solid #eee;border-top:none;border-radius:0 0 12px 12px;font-size:11px;color:#aaa;text-align:center">
          Toasted &mdash; ACS Beverage Co. LLC &bull; accounting@acsbeverage.com
        </div>
      </div>`
    });
    console.log(`Notification sent for ${orderId} to: ${to.join(', ')}`);
  } catch (err) {
    console.error('Order notification error:', err.message);
  }
}

// -- INVOICE EMAILING -------------------------------------------------------
// The PDF is generated in the browser (reusing the exact same invoice layout used for
// viewing/downloading) and passed here as base64 -- avoids duplicating that whole layout
// server-side, and means a scheduled send just re-uses the PDF captured at confirm time.
async function _sendInvoiceEmail({ recipients, subject, body, pdfData, pdfFilename }) {
  sgMail.setApiKey(process.env.SENDGRID_API_KEY);
  await sgMail.send({
    to: recipients,
    from: { email: FROM_EMAIL, name: FROM_NAME },
    subject,
    text: body,
    html: `<div style="font-family:system-ui;max-width:600px;margin:0 auto;white-space:pre-wrap">${body.replace(/</g,'&lt;')}</div>`,
    attachments: [{
      content: pdfData, // base64, no data: prefix
      filename: pdfFilename,
      type: 'application/pdf',
      disposition: 'attachment',
    }],
  });
}

router.post('/:id/send-invoice-email', requireAdmin, async (req, res) => {
  try {
    const { recipients, subject, body, pdfData, pdfFilename } = req.body;
    if (!recipients || !recipients.length) return res.status(400).json({ ok: false, error: 'No recipients selected' });
    if (!pdfData) return res.status(400).json({ ok: false, error: 'No invoice PDF provided' });
    await _sendInvoiceEmail({ recipients, subject, body, pdfData, pdfFilename: pdfFilename || (req.params.id + '.pdf') });
    res.json({ ok: true });
  } catch (err) {
    console.error('Send invoice email error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/:id/schedule-invoice-email', requireAdmin, async (req, res) => {
  try {
    const { recipients, subject, body, pdfData, pdfFilename, scheduledFor, accountId } = req.body;
    if (!recipients || !recipients.length) return res.status(400).json({ ok: false, error: 'No recipients selected' });
    if (!pdfData) return res.status(400).json({ ok: false, error: 'No invoice PDF provided' });
    if (!scheduledFor) return res.status(400).json({ ok: false, error: 'No delivery date to schedule for' });
    await query(
      `INSERT INTO scheduled_invoice_emails (order_id,account_id,recipients,subject,body,pdf_data,pdf_filename,scheduled_for)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.params.id, accountId || null, recipients, subject, body, pdfData, pdfFilename || (req.params.id + '.pdf'), scheduledFor]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Schedule invoice email error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Called on a timer from server.js -- sends any scheduled invoice emails whose delivery
// date has arrived. Exported so server.js can drive it without duplicating this logic.
async function processScheduledInvoiceEmails() {
  // CURRENT_DATE evaluates in the DATABASE's own timezone, which on Render is UTC -- 7-8 hours
  // ahead of ACS's Pacific time. UTC's calendar day flips over at 5pm Pacific the PREVIOUS
  // evening (midnight UTC), so this hourly check used to see "today" already matching tomorrow's
  // delivery date starting at 5pm the day before, and send the invoice right then -- exactly the
  // "accounts are getting their invoice the evening before delivery" complaint. Comparing against
  // the date AND hour in America/Los_Angeles instead fixes the early date entirely, and the >=6
  // hour guard keeps it from firing at, say, 12:05am Pacific -- these are meant to go out in the
  // morning of the delivery date, not merely sometime after midnight on it.
  const due = await getAll(
    `SELECT * FROM scheduled_invoice_emails
     WHERE sent=FALSE
       AND scheduled_for <= (NOW() AT TIME ZONE 'America/Los_Angeles')::date
       AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE 'America/Los_Angeles')) >= 6`
  );
  for (const row of due) {
    try {
      await _sendInvoiceEmail({
        recipients: row.recipients, subject: row.subject, body: row.body,
        pdfData: row.pdf_data, pdfFilename: row.pdf_filename,
      });
      await query('UPDATE scheduled_invoice_emails SET sent=TRUE, sent_at=NOW() WHERE id=$1', [row.id]);
      console.log(`Scheduled invoice email sent for order ${row.order_id}`);
    } catch (err) {
      console.error(`Scheduled invoice email failed for order ${row.order_id}:`, err.message);
      await query('UPDATE scheduled_invoice_emails SET error=$1 WHERE id=$2', [err.message, row.id]);
    }
  }
  return due.length;
}
router.processScheduledInvoiceEmails = processScheduledInvoiceEmails;

module.exports = router;
