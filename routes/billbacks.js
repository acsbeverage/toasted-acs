// Monthly supplier billbacks.
//
// On the 2nd of each month Toasted takes last month's RA5 (depletions by delivery date), finds every line with a
// Bill Back Total, groups those lines by SUPPLIER (an item's supplier comes from the PO tab -- its ACS Item #), and
// creates ONE QuickBooks invoice per supplier, billed to the QuickBooks customer "<PO-tab supplier name> (Bb)".
// Invoices are created in QuickBooks only -- nothing is emailed to suppliers. A summary goes to the team instead,
// and the team sends the invoices from QuickBooks.
//
// Safety: a supplier+month can only be billed once (recorded in billback_invoices, claimed before QuickBooks is
// called), a supplier with no "(Bb)" customer is skipped and reported (never auto-created), and a line whose item
// can't be tied to a supplier is reported instead of silently dropped.
const router = require('express').Router();
const sgMail = require('@sendgrid/mail');
const { query, getOne, getAll } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const qbo = require('./qbo');
const rs = require('./reportSchedules');

const FROM_EMAIL = process.env.FROM_EMAIL || 'accounting@acsbeverage.com';
const FROM_NAME = process.env.FROM_NAME || 'Toasted -- ACS Beverage Co.';
const NOTICE_TO = (process.env.BILLBACK_NOTICE_EMAILS || 'jessica@acsbeverage.com,kevin@acsbeverage.com').split(',').map(s => s.trim()).filter(Boolean);
const QB_ITEM_NAME = 'Pre-approved Chargeback';
const TERMS_NAME = 'Net 15';
const TERMS_DAYS = 15;
const RUN_FIRST_DAY = 2, RUN_LAST_DAY = 10, RUN_HOUR = 8;   // auto-run window (Pacific): the 2nd, retried hourly until the 10th
const MAX_QB_LINES = 700;                                      // QuickBooks allows 750 lines per invoice

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ── tables (created on first use -- no migration needed) ─────────────────────────────────────────────
let _ready = null;
function ensureTables() {
  if (!_ready) {
    _ready = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS billback_invoices (
        period TEXT NOT NULL, supplier_id INTEGER NOT NULL, supplier_name TEXT, status TEXT,
        qbo_invoice_id TEXT, doc_number TEXT, total NUMERIC(12,2), line_count INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (period, supplier_id))`);
      await query(`CREATE TABLE IF NOT EXISTS billback_runs (
        period TEXT PRIMARY KEY, status TEXT, ran_at TIMESTAMPTZ DEFAULT NOW(), summary JSONB, error_notice_date TEXT)`);
    })().catch(e => { _ready = null; throw e; });
  }
  return _ready;
}

// ── dates ────────────────────────────────────────────────────────────────────────────────────────────
function periodInfo(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) return null;
  const y = +m[1], mo = +m[2];
  if (mo < 1 || mo > 12) return null;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { period, from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}`, label: `${MONTHS[mo - 1]} ${y}` };
}
function previousPeriod() {
  const now = rs.nowPacific();
  let y = now.getFullYear(), mo = now.getMonth();           // getMonth() is 0-based, so this is already "last month"
  if (mo === 0) { mo = 12; y -= 1; }
  return `${y}-${String(mo).padStart(2, '0')}`;
}
const addDays = (dateStr, n) => { const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// ── line wording (matches the existing manual billback invoices) ─────────────────────────────────────
const fmtQty = q => String(Number(Number(q).toFixed(4)));
const fmtRate = r => (Math.abs(r - Math.round(r)) < 0.005 ? String(Math.round(r)) : r.toFixed(2));
function describe(l) {
  const q = fmtQty(l.qty);
  return `${l.wine}: ${l.bonus ? 'Bonus 100% Billback' : l.sample ? 'Sample' : 'DA Support'} ${q} ${Number(q) === 1 ? 'case' : 'cases'} @ $${fmtRate(l.rate)}/case for ${l.account}` +
    (l.rep ? ` - Sales Rep: ${l.rep}` : '') + ` - Invoice ${l.invoice}`;
}

// ── build the plan: RA5 lines -> suppliers ───────────────────────────────────────────────────────────
async function loadSupplierMaps() {
  const rows = await getAll(
    `SELECT pp.vintage, pp.brand_name, ps.id AS sid, ps.name AS sname
       FROM po_products pp JOIN po_suppliers ps ON ps.id = pp.supplier_id`);
  const bySku = new Map(), byBrand = new Map(), bySupplierName = new Map();
  for (const r of rows) {
    const sup = { id: r.sid, name: r.sname };
    const sku = String(r.vintage || '').trim();
    if (sku && !bySku.has(sku)) bySku.set(sku, sup);
    const b = norm(r.brand_name);
    if (b) { if (!byBrand.has(b)) byBrand.set(b, new Map()); byBrand.get(b).set(sup.id, sup); }
  }
  const sups = await getAll('SELECT id, name FROM po_suppliers');
  for (const s of sups) bySupplierName.set(norm(s.name), { id: s.id, name: s.name });
  return { bySku, byBrand, bySupplierName };
}

async function buildPlan(period) {
  const info = periodInfo(period);
  if (!info) throw new Error('Period must look like 2026-10');
  await ensureTables();
  const data = await rs.buildRA5(info.from, info.to, null);
  const H = {}; data.headers.forEach((h, i) => { H[h] = i; });
  const maps = await loadSupplierMaps();
  const groups = new Map();           // supplier id -> { supplier, lines }
  const unmatched = [];
  let considered = 0;

  for (const r of data.rows) {
    const total = Number(r[H['Bill Back Total']]) || 0;
    if (!(total > 0)) continue;   // sample lines are included (FOB-based, see buildRA5)
    considered++;
    const sku = String(r[H['Wine Code']] || '').trim();
    const producer = r[H['Producer']] || '';
    let sup = maps.bySku.get(sku) || null;
    if (!sup) {
      const cand = maps.byBrand.get(norm(producer));
      if (cand && cand.size === 1) sup = [...cand.values()][0];
    }
    if (!sup) sup = maps.bySupplierName.get(norm(producer)) || null;
    const line = {
      date: r[H['Date']], invoice: r[H['Invoice Number']], account: r[H['Account']] || '', rep: (r[H['Sales Rep']] || '').trim(),
      wine: r[H['Wine Name']], sku, producer, qty: Number(r[H['Quantity']]) || 0, rate: Number(r[H['Bill Back Amount']]) || 0, bonus: String(r[H['Notes']] || '').trim() === '100% BB', sample: r[H['Sample Order']] === 'Yes', amount: r2(total),
    };
    line.description = describe(line);
    if (!sup) { unmatched.push({ sku, wine: line.wine, producer, amount: line.amount, account: line.account, invoice: line.invoice }); continue; }
    if (!groups.has(sup.id)) groups.set(sup.id, { supplier: sup, lines: [] });
    groups.get(sup.id).lines.push(line);
  }

  const existing = await getAll('SELECT * FROM billback_invoices WHERE period=$1', [period]);
  const existingBy = new Map(existing.map(e => [e.supplier_id, e]));
  const suppliers = [...groups.values()].map(g => {
    g.lines.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.invoice).localeCompare(String(b.invoice)) || String(a.wine).localeCompare(String(b.wine)));
    const e = existingBy.get(g.supplier.id);
    return {
      supplierId: g.supplier.id, supplier: g.supplier.name, customerName: `${g.supplier.name} (Bb)`,
      lines: g.lines, lineCount: g.lines.length, total: r2(g.lines.reduce((s, l) => s + l.amount, 0)),
      existing: e ? { status: e.status, docNumber: e.doc_number, qboInvoiceId: e.qbo_invoice_id } : null,
    };
  }).sort((a, b) => a.supplier.localeCompare(b.supplier));
  return { ...info, considered, suppliers, unmatched, missingFob: data.missingFob || [], grandTotal: r2(suppliers.reduce((s, x) => s + x.total, 0)) };
}

// ── QuickBooks helpers ───────────────────────────────────────────────────────────────────────────────
const H_ = () => qbo.helpers;
async function qbConnected() {
  const c = await H_().getConnection();
  return !!(c && c.access_token);
}
async function nextDocNumber() {
  let max = 0;
  const r = await H_().qboQuery(null, `SELECT DocNumber FROM Invoice WHERE DocNumber LIKE 'BB-%' ORDERBY DocNumber DESC MAXRESULTS 50`);
  for (const i of (r.QueryResponse && r.QueryResponse.Invoice) || []) {
    const m = /^BB-(\d+)$/.exec(i.DocNumber || ''); if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  const local = await getOne(`SELECT MAX(CAST(SUBSTRING(doc_number FROM 4) AS INTEGER)) AS m FROM billback_invoices WHERE doc_number ~ '^BB-[0-9]+$'`);
  if (local && local.m) max = Math.max(max, parseInt(local.m, 10));
  return max + 1;
}
const docNo = n => 'BB-' + String(n).padStart(4, '0');

// Finds the supplier's EXISTING QuickBooks customer: "<Supplier> (Bb)" first, then the plain supplier name.
// Toasted never creates customers in QuickBooks.
async function findBbCustomer(sup) {
  const h = H_();
  return (await h.findCustomerByName(sup.customerName)) || (await h.findCustomerByName(sup.supplier)) || null;
}

async function createOne(sup, info, state) {
  const h = H_();
  const customer = await findBbCustomer(sup);
  if (!customer) return { kind: 'noCustomer' };
  if (customer.Active === false) {                      // QuickBooks won't invoice an inactive customer
    const realm = (await h.getConnection()).realm_id;
    await h.qboApi('POST', `/v3/company/${realm}/customer?minorversion=65`, { Id: customer.Id, SyncToken: customer.SyncToken, sparse: true, Active: true });
  }
  if (sup.lines.length > MAX_QB_LINES) throw new Error(`${sup.lines.length} lines is more than one QuickBooks invoice can hold -- create this one by hand`);

  // Claim the supplier+month BEFORE calling QuickBooks, so a second run can never create it twice.
  const claim = await getOne(
    `INSERT INTO billback_invoices (period, supplier_id, supplier_name, status, total, line_count)
     VALUES ($1,$2,$3,'creating',$4,$5) ON CONFLICT (period, supplier_id) DO NOTHING RETURNING period`,
    [info.period, sup.supplierId, sup.supplier, sup.total, sup.lineCount]);
  if (!claim) return { kind: 'existing' };

  try {
    const conn = await h.getConnection();
    const lines = sup.lines.map(l => ({
      DetailType: 'SalesItemLineDetail', Amount: l.amount, Description: l.description,
      SalesItemLineDetail: { ItemRef: { value: state.item.Id, name: state.item.Name }, Qty: l.qty, UnitPrice: Math.round(l.rate * 10000) / 10000, ServiceDate: l.date },
    }));
    const txnDate = rs.todayStr();
    let result = null, number = null, lastErr = null;
    for (let attempt = 0; attempt < 5 && !result; attempt++) {
      number = docNo(state.nextNumber);
      try {
        result = await h.qboApi('POST', `/v3/company/${conn.realm_id}/invoice?minorversion=65`, {
          CustomerRef: { value: customer.Id, name: customer.DisplayName },
          TxnDate: txnDate, DueDate: addDays(txnDate, TERMS_DAYS), DocNumber: number,
          SalesTermRef: state.term ? { value: state.term.Id } : undefined,
          PrivateNote: `Toasted monthly billback -- ${info.label}`,
          Line: lines,
        });
        state.nextNumber++;
      } catch (e) {
        lastErr = e;
        if (/duplicate document number/i.test(e.message || '') || String(e.qboCode) === '6140') { state.nextNumber++; continue; }
        throw e;
      }
    }
    if (!result) throw lastErr || new Error('Could not assign an invoice number');
    const inv = result.Invoice || {};
    await query(`UPDATE billback_invoices SET status='created', qbo_invoice_id=$3, doc_number=$4 WHERE period=$1 AND supplier_id=$2`,
      [info.period, sup.supplierId, String(inv.Id || ''), number]);
    return { kind: 'created', docNumber: number, qboInvoiceId: inv.Id };
  } catch (err) {
    await query(`DELETE FROM billback_invoices WHERE period=$1 AND supplier_id=$2 AND status='creating'`, [info.period, sup.supplierId]);
    throw err;
  }
}

// Creates the invoices for one period. Safe to run again: anything already billed is skipped.
async function runBillbacks(period) {
  await ensureTables();
  if (!(await qbConnected())) throw new Error('Toasted is not connected to QuickBooks');
  const plan = await buildPlan(period);
  const h = H_();
  const itemQ = await h.qboQuery(null, `SELECT * FROM Item WHERE Name = '${QB_ITEM_NAME}'`);
  const item = itemQ.QueryResponse && itemQ.QueryResponse.Item && itemQ.QueryResponse.Item[0];
  if (!item) throw new Error(`QuickBooks has no product/service named "${QB_ITEM_NAME}"`);
  let term = null;
  try { const t = await h.qboQuery(null, `SELECT * FROM Term WHERE Name = '${TERMS_NAME}'`); term = t.QueryResponse && t.QueryResponse.Term && t.QueryResponse.Term[0]; } catch (e) { /* due date is still set */ }
  const state = { item, term, nextNumber: await nextDocNumber() };

  const summary = { period: plan.period, label: plan.label, created: [], alreadyDone: [], noCustomer: [], failed: [], unmatched: plan.unmatched, missingFob: plan.missingFob || [], considered: plan.considered };
  for (const sup of plan.suppliers) {
    try {
      const r = await createOne(sup, plan, state);
      const base = { supplier: sup.supplier, lines: sup.lineCount, total: sup.total };
      if (r.kind === 'created') summary.created.push({ ...base, docNumber: r.docNumber, qboInvoiceId: r.qboInvoiceId });
      else if (r.kind === 'existing') summary.alreadyDone.push({ ...base, docNumber: sup.existing && sup.existing.docNumber });
      else if (r.kind === 'noCustomer') summary.noCustomer.push({ ...base, customerName: sup.customerName });
    } catch (e) {
      console.error(`Billback failed for ${sup.supplier}:`, e.message);
      summary.failed.push({ supplier: sup.supplier, lines: sup.lineCount, total: sup.total, error: e.message });
    }
  }
  summary.createdTotal = r2(summary.created.reduce((s, x) => s + x.total, 0));
  await query(`INSERT INTO billback_runs (period, status, ran_at, summary) VALUES ($1,'done',NOW(),$2)
               ON CONFLICT (period) DO UPDATE SET status='done', ran_at=NOW(), summary=$2`, [period, JSON.stringify(summary)]);
  const noteworthy = summary.created.length || summary.noCustomer.length || summary.failed.length || summary.unmatched.length || summary.missingFob.length;   // a pure re-run with nothing new stays quiet
  summary.emailed = !noteworthy ? false : await sendSummary(summary, plan).catch(e => { console.error('Billback summary email failed:', e.message); return false; });
  return summary;
}

// ── summary email (to the team -- NOT to suppliers) ──────────────────────────────────────────────────
const csvCell = v => '"' + String(v == null ? '' : v).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x00-\x7F]/g, '').replace(/"/g, '""') + '"';
async function sendSummary(s, plan) {
  if (!process.env.SENDGRID_API_KEY || !NOTICE_TO.length) return false;
  sgMail.setApiKey(process.env.SENDGRID_API_KEY);
  const docBy = new Map(s.created.map(c => [c.supplier, c.docNumber]));
  const th = 'style="text-align:left;padding:6px 10px;background:#f3f3f3;border-bottom:1px solid #ddd"', td = 'style="padding:6px 10px;border-bottom:1px solid #eee"';
  const rows = list => list.map(x => `<tr><td ${td}>${esc(x.docNumber || '')}</td><td ${td}>${esc(x.supplier)}</td><td ${td} align="right">${x.lines}</td><td ${td} align="right">${money(x.total)}</td></tr>`).join('');
  let html = `<div style="font-family:Arial,sans-serif;max-width:680px"><h2 style="margin:0 0 4px">${esc(s.label)} billbacks</h2>
    <p style="color:#555;margin:0 0 14px">Created in QuickBooks, <b>not sent</b> -- they are waiting for you to review and send from QuickBooks.</p>`;
  if (s.created.length) html += `<table style="border-collapse:collapse;width:100%;font-size:14px"><tr><th ${th}>Invoice</th><th ${th}>Supplier</th><th ${th} style="text-align:right">Lines</th><th ${th} style="text-align:right">Total</th></tr>${rows(s.created)}
    <tr><td ${td} colspan="3"><b>Total billed</b></td><td ${td} align="right"><b>${money(s.createdTotal)}</b></td></tr></table>`;
  else html += `<p><b>No new invoices were created.</b></p>`;
  const attn = [];
  if (s.noCustomer.length) attn.push(`<p><b>No QuickBooks customer found -- not billed:</b></p><ul>${s.noCustomer.map(x => `<li>${esc(x.supplier)} -- looked for "${esc(x.customerName)}" and "${esc(x.supplier)}" (${x.lines} lines, ${money(x.total)})</li>`).join('')}</ul>`);
  if (s.unmatched.length) attn.push(`<p><b>Billback lines not tied to a supplier -- not billed</b> (add the item # to the supplier's products in the PO tab):</p><ul>${s.unmatched.slice(0, 40).map(x => `<li>${esc(x.sku)} ${esc(x.wine)} (${esc(x.producer)}) -- ${money(x.amount)} on ${esc(x.invoice)}</li>`).join('')}${s.unmatched.length > 40 ? `<li>...and ${s.unmatched.length - 40} more</li>` : ''}</ul>`);
  if (s.missingFob && s.missingFob.length) attn.push(`<p><b>Sample lines with no FOB case price in the PO tab -- billed at $0</b> (add the case price to the item in the PO tab, then run the month again if no invoice was made for that supplier yet):</p><ul>${s.missingFob.slice(0, 40).map(x => `<li>${esc(x.sku)} ${esc(x.wine)} (${esc(x.producer)}) on ${esc(x.invoice)}</li>`).join('')}${s.missingFob.length > 40 ? `<li>...and ${s.missingFob.length - 40} more</li>` : ''}</ul>`);
  if (s.failed.length) attn.push(`<p><b>Failed -- not billed:</b></p><ul>${s.failed.map(x => `<li>${esc(x.supplier)} (${money(x.total)}): ${esc(x.error)}</li>`).join('')}</ul>`);
  if (attn.length) html += `<div style="margin-top:18px;padding:12px 14px;background:#fff6e5;border:1px solid #f0d49a;border-radius:6px"><b>Needs attention</b>${attn.join('')}<p style="margin:6px 0 0;color:#555">After fixing, run the month again from the QuickBooks page in Toasted -- suppliers already billed are skipped.</p></div>`;
  if (s.alreadyDone.length) html += `<p style="color:#777;margin-top:14px">Already billed earlier, skipped: ${s.alreadyDone.map(x => esc(x.supplier) + (x.docNumber ? ' (' + esc(x.docNumber) + ')' : '')).join(', ')}</p>`;
  html += `<p style="margin-top:20px;color:#888;font-size:12px">Sent automatically by Toasted. Line detail is attached.</p></div>`;

  const hdr = ['Invoice', 'Supplier', 'Date', 'Order', 'Account', 'Sales Rep', 'Item #', 'Item', 'Cases', 'Rate per case', 'Amount'];
  const out = [hdr.map(csvCell).join(',')];
  for (const sup of plan.suppliers) for (const l of sup.lines)
    out.push([docBy.get(sup.supplier) || '', sup.supplier, l.date, l.invoice, l.account, l.rep, l.sku, l.wine, l.qty, l.rate, l.amount].map(csvCell).join(','));
  await sgMail.sendMultiple({
    to: NOTICE_TO, from: { email: FROM_EMAIL, name: FROM_NAME },
    subject: `${s.label} billbacks -- ${s.created.length} invoice${s.created.length === 1 ? '' : 's'} created in QuickBooks${attn.length ? ' (needs attention)' : ''}`,
    html,
    attachments: [{ content: Buffer.from(out.join('\n'), 'utf8').toString('base64'), filename: `billbacks_${s.period}.csv`, type: 'text/csv', disposition: 'attachment' }],
  });
  return true;
}

// ── automatic run (called from the hourly scheduler) ─────────────────────────────────────────────────
let _running = false;
async function runDueBillbacks() {
  if (_running) return;
  try {
    const now = rs.nowPacific();
    if (now.getDate() < RUN_FIRST_DAY || now.getDate() > RUN_LAST_DAY || now.getHours() < RUN_HOUR) return;
    _running = true;
    await ensureTables();
    const period = previousPeriod();
    const done = await getOne(`SELECT status FROM billback_runs WHERE period=$1`, [period]);
    if (done && done.status === 'done') return;
    try {
      const s = await runBillbacks(period);
      console.log(`Monthly billbacks ${period}: ${s.created.length} created, ${s.noCustomer.length} no customer, ${s.failed.length} failed, ${s.unmatched.length} unmatched lines`);
    } catch (err) {
      // e.g. QuickBooks disconnected -- retried every hour, but the team is only emailed once a day.
      console.error('Monthly billbacks failed:', err.message);
      const today = rs.todayStr();
      const row = await getOne(`SELECT error_notice_date FROM billback_runs WHERE period=$1`, [period]);
      if (!row || row.error_notice_date !== today) {
        await query(`INSERT INTO billback_runs (period, status, ran_at, error_notice_date) VALUES ($1,'error',NOW(),$2)
                     ON CONFLICT (period) DO UPDATE SET status='error', ran_at=NOW(), error_notice_date=$2`, [period, today]);
        if (process.env.SENDGRID_API_KEY && NOTICE_TO.length) {
          sgMail.setApiKey(process.env.SENDGRID_API_KEY);
          await sgMail.sendMultiple({ to: NOTICE_TO, from: { email: FROM_EMAIL, name: FROM_NAME },
            subject: `Billbacks for ${periodInfo(period).label} could not run`,
            html: `<p>Toasted could not create this month's billback invoices:</p><p><b>${esc(err.message)}</b></p><p>It will keep retrying every hour until the 10th. If QuickBooks was disconnected, reconnect it on the QuickBooks page. You can also run the month by hand from that page.</p>` }).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.error('runDueBillbacks error:', err.message);
  } finally { _running = false; }
}

// ── routes (mounted at /api/billbacks) ───────────────────────────────────────────────────────────────
router.get('/preview', requireAdmin, async (req, res) => {
  try {
    const period = req.query.period || previousPeriod();
    const plan = await buildPlan(period);
    let connected = false;
    try { connected = await qbConnected(); } catch (e) { /* treated as not connected */ }
    for (const s of plan.suppliers) {
      s.customerFound = null;
      if (connected) { try { s.customerFound = !!(await findBbCustomer(s)); } catch (e) { s.customerFound = null; } }
      s.lines = s.lines.slice(0, 3).map(l => l.description).concat(s.lineCount > 3 ? [`...and ${s.lineCount - 3} more line${s.lineCount - 3 === 1 ? '' : 's'}`] : []);
    }
    res.json({ ok: true, connected, plan });
  } catch (err) { console.error('Billback preview error:', err.message); res.status(500).json({ ok: false, error: err.message }); }
});
// Every line behind the preview (not just the first three), plus lines that can't be billed, as CSV text.
router.get('/csv', requireAdmin, async (req, res) => {
  try {
    const period = req.query.period || previousPeriod();
    const plan = await buildPlan(period);
    const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const hdr = ['Status', 'Invoice #', 'Supplier', 'Date', 'Order', 'Account', 'Sales Rep', 'Item #', 'Item', 'Producer', 'Cases', 'Rate per case', 'Amount', 'Sample', 'Note'];
    const out = [hdr.map(q).join(',')];
    for (const sup of plan.suppliers) for (const l of sup.lines)
      out.push([sup.existing ? 'Already billed' : 'To bill', sup.existing && sup.existing.docNumber, sup.supplier, l.date, l.invoice, l.account, l.rep, l.sku, l.wine, l.producer, l.qty, l.rate, l.amount, l.bonus ? 'Bonus 100%' : (l.sample ? 'Yes' : ''), ''].map(q).join(','));
    for (const u of plan.unmatched) out.push(['Not tied to a supplier', '', '', '', u.invoice, u.account, '', u.sku, u.wine, u.producer, '', '', u.amount, '', 'Add item # to a supplier in the PO tab'].map(q).join(','));
    for (const u of plan.missingFob || []) out.push(['Sample, no FOB price', '', '', '', u.invoice, u.account, '', u.sku, u.wine, u.producer, '', '', 0, 'Yes', 'No case price in PO tab'].map(q).join(','));
    res.json({ ok: true, period, csv: out.join('\r\n') });
  } catch (err) { console.error('Billback csv error:', err.message); res.status(500).json({ ok: false, error: err.message }); }
});
router.post('/run', requireAdmin, async (req, res) => {
  try {
    if (_running) return res.status(409).json({ ok: false, error: 'A billback run is already in progress' });
    _running = true;
    try {
      const period = (req.body && req.body.period) || previousPeriod();
      if (!periodInfo(period)) return res.status(400).json({ ok: false, error: 'Bad period' });
      res.json({ ok: true, summary: await runBillbacks(period) });
    } finally { _running = false; }
  } catch (err) { console.error('Billback run error:', err.message); res.status(500).json({ ok: false, error: err.message }); }
});
router.get('/history', requireAdmin, async (req, res) => {
  try {
    await ensureTables();
    const invoices = await getAll(`SELECT period, supplier_name, doc_number, total, line_count, status, created_at FROM billback_invoices ORDER BY period DESC, supplier_name LIMIT 300`);
    res.json({ ok: true, invoices, nextAuto: previousPeriod() });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

module.exports = { router, runDueBillbacks, buildPlan, runBillbacks };
