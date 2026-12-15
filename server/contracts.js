/**********************************************************************
 * GOVT CONTRACT FINANCE TRACKER  —  separate module
 *
 * Ported from Govt_Contract_Finance_Tracker.xlsx (Contracts, Materials,
 * Labour, Expenses, Billing, Summary and Settings sheets).
 *
 * WHY THIS FILE IS SELF-CONTAINED
 *   The main dashboard is built from SHEETS / STATE_KEY_MAP in config.js
 *   (see logic.getInitialData -> computeDashboard). These tables are
 *   deliberately NOT registered there, so nothing in this module can ever
 *   appear in, or change, the dashboard KPIs, bank balance, GST tracker
 *   or Directors' accounts. It has its own tables (prefix "Gc"), its own
 *   RPC functions (gc*) and is loaded only when its pages are opened.
 *
 * DESIGN RULES (same as the Excel sheet)
 *   - Only INPUTS are stored. GST amounts, totals, net payable, profit,
 *     margin, budget % and alerts are always computed on read, so they can
 *     never go stale.
 *   - Contract ID = the ERP WorkOrderId; it links Materials / Labour /
 *     Expenses / Billing to that work order's contract.
 *   - Everything is per company (FirmId), like the rest of the ERP.
 *   - Percentages are stored as whole numbers (18 = 18 %), matching the
 *     ERP's existing GSTPercent columns. (The Excel file stores 0.18.)
 **********************************************************************/
const { pool, query, getSetting, setSetting } = require('./db');
const store = require('./store');

const TEXT = 'text', NUM = 'num', PCT = 'pct', DATE = 'date';

/* ===================== SCHEMA ===================== */
const ENTITIES = {
  contracts: {
    table: 'GcContracts', idField: 'ContractId', label: 'Contract', required: ['ContractId'],
    cols: [
      ['ContractId', TEXT], ['WorkOrderNo', TEXT], ['Client', TEXT], ['Description', TEXT],
      ['StartDate', DATE], ['EndDate', DATE], ['ContractValue', NUM], ['GstPercent', PCT],
      ['EmdPaid', NUM], ['PerfSecurityPercent', PCT],
      ['BudgetMaterial', NUM], ['BudgetLabour', NUM], ['BudgetOther', NUM],
      ['Status', TEXT], ['Remarks', TEXT]
    ]
  },
  materials: {
    table: 'GcMaterials', idField: 'RowId', prefix: 'GM', label: 'Material purchase', required: ['ContractId', 'Item'],
    cols: [
      ['Date', DATE], ['ContractId', TEXT], ['Item', TEXT], ['Vendor', TEXT], ['InvoiceNo', TEXT],
      ['Qty', NUM], ['Unit', TEXT], ['Rate', NUM], ['GstPercent', PCT], ['PaymentStatus', TEXT]
    ]
  },
  labour: {
    table: 'GcLabour', idField: 'RowId', prefix: 'GL', label: 'Labour entry', required: ['ContractId', 'Worker'],
    cols: [
      ['Date', DATE], ['ContractId', TEXT], ['Worker', TEXT], ['Category', TEXT],
      ['Days', NUM], ['RatePerDay', NUM], ['OtherAmount', NUM], ['PaymentStatus', TEXT], ['Remarks', TEXT]
    ]
  },
  expenses: {
    table: 'GcExpenses', idField: 'RowId', prefix: 'GE', label: 'Expense', required: ['ContractId', 'Category'],
    cols: [
      ['Date', DATE], ['ContractId', TEXT], ['Category', TEXT], ['Description', TEXT], ['PaidTo', TEXT],
      ['BillNo', TEXT], ['Taxable', NUM], ['GstPercent', PCT], ['PaymentStatus', TEXT]
    ]
  },
  billing: {
    table: 'GcBilling', idField: 'RowId', prefix: 'GB', label: 'Bill', required: ['ContractId', 'BillNo'],
    cols: [
      ['Date', DATE], ['ContractId', TEXT], ['BillNo', TEXT], ['BillValue', NUM], ['GstPercent', PCT],
      ['TdsPercent', PCT], ['GstTdsPercent', PCT], ['RetentionPercent', PCT], ['OtherDeductions', NUM],
      ['AmountReceived', NUM], ['DateReceived', DATE], ['Remarks', TEXT]
    ]
  }
};
const CHILDREN = ['materials', 'labour', 'expenses', 'billing'];
const MAX_IMPORT_ROWS = 5000;

function colsOf(e) { return e.cols.map(c => c[0]); }
function sqlType(t) { return (t === NUM || t === PCT) ? 'NUMERIC' : 'TEXT'; }
function q(name) { return '"' + name + '"'; }

async function ensureSchema() {
  for (const key of Object.keys(ENTITIES)) {
    const e = ENTITIES[key];
    const isContracts = key === 'contracts';
    const defs = ['"FirmId" TEXT NOT NULL', '"Seq" BIGSERIAL'];
    if (!isContracts) defs.push(q(e.idField) + ' TEXT NOT NULL');
    e.cols.forEach(([n, t]) => defs.push(q(n) + ' ' + sqlType(t) + (n === 'ContractId' && isContracts ? ' NOT NULL' : '')));
    defs.push('"CreatedDate" TEXT');
    defs.push('PRIMARY KEY ("FirmId", ' + q(e.idField) + ')');
    await pool.query(`CREATE TABLE IF NOT EXISTS ${q(e.table)} (${defs.join(', ')})`);
    // forward-compatible: add any column introduced later (never drops anything)
    for (const [n, t] of e.cols) await pool.query(`ALTER TABLE ${q(e.table)} ADD COLUMN IF NOT EXISTS ${q(n)} ${sqlType(t)}`);
    if (!isContracts) {
      await pool.query(`CREATE INDEX IF NOT EXISTS ${q('idx_' + e.table + '_contract')} ON ${q(e.table)} ("FirmId", "ContractId")`);
    }
  }
}

let readyPromise = null;
function ready() {
  if (!readyPromise) readyPromise = ensureSchema().catch(err => { readyPromise = null; throw err; });
  return readyPromise;
}

/* ===================== VALUE CLEANING ===================== */
function toNumber(raw, label) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (!isFinite(raw)) throw new Error(label + ' is not a valid number.');
    return raw;
  }
  const s = String(raw).replace(/[₹,\s]/g, '');
  if (s === '') return 0;
  const n = Number(s);
  if (!isFinite(n)) throw new Error(label + ' must be a number (got "' + String(raw).slice(0, 30) + '").');
  return n;
}
function toPercent(raw, label) {
  const n = toNumber(raw, label);
  if (n < 0 || n > 100) throw new Error(label + ' must be between 0 and 100.');
  return n;
}
function toDate(raw, label) {
  const d = store.normDate(raw);
  if (d === '') return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  // round-trip the parts: JavaScript would silently turn 31 Feb into 3 Mar
  const t = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!t || t.getUTCFullYear() !== +m[1] || t.getUTCMonth() !== +m[2] - 1 || t.getUTCDate() !== +m[3]) {
    throw new Error(label + ' is not a valid date (got "' + String(raw).slice(0, 30) + '").');
  }
  return d;
}
const LABELS = {
  ContractId: 'Contract ID', WorkOrderNo: 'Work Order No.', ContractValue: 'Contract value', GstPercent: 'GST %',
  EmdPaid: 'EMD paid', PerfSecurityPercent: 'Performance security %', BudgetMaterial: 'Budget: Material',
  BudgetLabour: 'Budget: Labour', BudgetOther: 'Budget: Other', StartDate: 'Start date', EndDate: 'End date',
  RatePerDay: 'Rate per day', OtherAmount: 'PF / ESI / Other', BillValue: 'Bill value', TdsPercent: 'Income-tax TDS %',
  GstTdsPercent: 'GST-TDS %', RetentionPercent: 'Retention %', OtherDeductions: 'Other deductions',
  AmountReceived: 'Amount received', DateReceived: 'Date received', BillNo: 'Bill No.', InvoiceNo: 'Invoice No.',
  PaymentStatus: 'Payment status', PaidTo: 'Paid to'
};
function label(n) { return LABELS[n] || n; }

// Validates + normalises a payload against an entity. `base` supplies values for fields not in the payload (edits).
function cleanRecord(e, payload, base) {
  payload = payload || {}; base = base || {};
  const out = {};
  for (const [n, t] of e.cols) {
    const raw = payload[n] !== undefined ? payload[n] : base[n];
    if (t === TEXT) out[n] = raw === null || raw === undefined ? '' : String(raw).trim().slice(0, 500);
    else if (t === DATE) out[n] = toDate(raw, label(n));
    else if (t === PCT) out[n] = toPercent(raw, label(n));
    else out[n] = toNumber(raw, label(n));
  }
  e.required.forEach(n => { if (!out[n]) throw new Error(label(n) + ' is required.'); });
  if (e === ENTITIES.contracts && !/^[A-Za-z0-9][A-Za-z0-9 _\-\/.]{0,39}$/.test(out.ContractId)) {
    throw new Error('Contract ID may use letters, numbers, space and - _ / . only (max 40 characters).');
  }
  return out;
}

/* ===================== READ + DERIVED FIELDS ===================== */
function parseRow(e, row) {
  const o = {};
  if (e.idField !== 'ContractId') o[e.idField] = row[e.idField];
  for (const [n, t] of e.cols) {
    const v = row[n];
    o[n] = (t === NUM || t === PCT) ? (v === null || v === undefined ? 0 : Number(v)) : (v === null || v === undefined ? '' : v);
  }
  return o;
}

const pc = (amount, pct) => amount * pct / 100;

// Each decorate* mirrors the formulas of the matching Excel sheet.
function decorateContract(r) {
  r.GstAmount = pc(r.ContractValue, r.GstPercent);
  r.ValueInclGst = r.ContractValue + r.GstAmount;
  r.PerfSecurity = pc(r.ContractValue, r.PerfSecurityPercent);
  r.BudgetedProfit = r.ContractValue - r.BudgetMaterial - r.BudgetLabour - r.BudgetOther;
  r.BudgetedMargin = r.ContractValue === 0 ? 0 : r.BudgetedProfit / r.ContractValue;
  return r;
}
function decorateMaterial(r) {
  r.Taxable = r.Qty * r.Rate; r.GstAmount = pc(r.Taxable, r.GstPercent); r.Total = r.Taxable + r.GstAmount; return r;
}
function decorateLabour(r) {
  r.Wages = r.Days * r.RatePerDay; r.Total = r.Wages + r.OtherAmount; return r;
}
function decorateExpense(r) {
  r.GstAmount = pc(r.Taxable, r.GstPercent); r.Total = r.Taxable + r.GstAmount; return r;
}
function decorateBill(r) {
  r.GstAmount = pc(r.BillValue, r.GstPercent);
  r.Gross = r.BillValue + r.GstAmount;
  r.Tds = pc(r.BillValue, r.TdsPercent);            // income-tax TDS is on the value excl. GST
  r.GstTds = pc(r.BillValue, r.GstTdsPercent);
  r.Retention = pc(r.BillValue, r.RetentionPercent);
  r.NetPayable = r.Gross - r.Tds - r.GstTds - r.Retention - r.OtherDeductions;
  r.BalanceDue = r.NetPayable - r.AmountReceived;
  return r;
}
const DECORATORS = { contracts: decorateContract, materials: decorateMaterial, labour: decorateLabour, expenses: decorateExpense, billing: decorateBill };

const sum = (list, f) => list.reduce((a, x) => a + f(x), 0);
function groupByContract(list) {
  const m = {};
  list.forEach(r => { (m[r.ContractId] = m[r.ContractId] || []).push(r); });
  return m;
}
function alertFor(budgetUsed, profit) {
  if (budgetUsed > 1) return 'OVER BUDGET';
  if (budgetUsed > 0.9) return 'Near budget limit';
  if (profit < 0) return 'Costs exceed contract value';
  return 'OK';
}

// Contract-wise summary — column for column the same as the Excel "Summary" sheet.
// itcClaimable = 'Yes' : costs exclude purchase GST, Net GST = collected - paid.
//              = 'No'  : purchase GST is added to cost, Net GST = collected.
function computeSummary(data, itcClaimable) {
  const itc = itcClaimable === 'No' ? 'No' : 'Yes';
  const mat = groupByContract(data.materials), lab = groupByContract(data.labour),
        exp = groupByContract(data.expenses), bil = groupByContract(data.billing);
  const rows = data.contracts.map(c => {
    const M = mat[c.ContractId] || [], L = lab[c.ContractId] || [], X = exp[c.ContractId] || [], B = bil[c.ContractId] || [];
    const billed = sum(B, r => r.BillValue);
    const netPayable = sum(B, r => r.NetPayable), received = sum(B, r => r.AmountReceived);
    const materialCost = sum(M, r => r.Taxable) + (itc === 'No' ? sum(M, r => r.GstAmount) : 0);
    const labourCost = sum(L, r => r.Total);
    const otherCost = sum(X, r => r.Taxable) + (itc === 'No' ? sum(X, r => r.GstAmount) : 0);
    const totalCost = materialCost + labourCost + otherCost;
    // Profit is measured against the CONTRACT (work order) value, not against bills raised or money received,
    // so a contract with expenses but no bill yet no longer shows a loss. Billing / receipts are tracked separately.
    const profit = c.ContractValue - totalCost;
    const budget = c.BudgetMaterial + c.BudgetLabour + c.BudgetOther;
    const budgetUsed = budget === 0 ? 0 : totalCost / budget;
    const gstCollected = sum(B, r => r.GstAmount);
    const gstPaid = sum(M, r => r.GstAmount) + sum(X, r => r.GstAmount);
    return {
      ContractId: c.ContractId, Client: c.Client, Status: c.Status,
      ContractValue: c.ContractValue,
      Billed: billed, BilledPct: c.ContractValue === 0 ? 0 : billed / c.ContractValue,
      NetPayable: netPayable, Received: received, Outstanding: netPayable - received,
      RetentionHeld: sum(B, r => r.Retention),
      MaterialCost: materialCost, LabourCost: labourCost, OtherCost: otherCost, TotalCost: totalCost,
      Profit: profit, ProfitMargin: c.ContractValue === 0 ? 0 : profit / c.ContractValue,
      Budget: budget, BudgetUsed: budgetUsed,
      GstCollected: gstCollected, GstPaid: gstPaid,
      NetGstPayable: gstCollected - (itc === 'Yes' ? gstPaid : 0),
      Alert: alertFor(budgetUsed, profit)
    };
  });
  const t = k => sum(rows, r => r[k]);
  const totals = {
    ContractValue: t('ContractValue'), Billed: t('Billed'), NetPayable: t('NetPayable'), Received: t('Received'),
    Outstanding: t('Outstanding'), RetentionHeld: t('RetentionHeld'), MaterialCost: t('MaterialCost'),
    LabourCost: t('LabourCost'), OtherCost: t('OtherCost'), TotalCost: t('TotalCost'), Profit: t('Profit'),
    Budget: t('Budget'), GstCollected: t('GstCollected'), GstPaid: t('GstPaid'), NetGstPayable: t('NetGstPayable')
  };
  totals.BilledPct = totals.ContractValue === 0 ? 0 : totals.Billed / totals.ContractValue;
  totals.ProfitMargin = totals.ContractValue === 0 ? 0 : totals.Profit / totals.ContractValue;
  totals.BudgetUsed = totals.Budget === 0 ? 0 : totals.TotalCost / totals.Budget;
  return { rows, totals, itcClaimable: itc };
}

async function getItc(firmId) {
  return (await getSetting('GC_ITC_' + firmId, 'Yes')) === 'No' ? 'No' : 'Yes';
}

async function readEntity(key, firmId, db, onlyId) {
  const e = ENTITIES[key];
  const list = [e.idField === 'ContractId' ? '"ContractId"' : q(e.idField)].concat(e.cols.filter(c => c[0] !== e.idField).map(c => q(c[0])));
  const where = onlyId === undefined ? '' : ` AND ${q(e.idField)} = $2`;
  const res = await (db || pool).query(`SELECT ${list.join(', ')} FROM ${q(e.table)} WHERE "FirmId" = $1${where} ORDER BY "Seq" ASC`,
    onlyId === undefined ? [firmId] : [firmId, onlyId]);
  return res.rows.map(r => DECORATORS[key](parseRow(e, r)));
}

// Everything the Govt Contracts pages need, in one call.
async function getData(firmId) {
  await ready();
  const keys = Object.keys(ENTITIES);
  const [lists, itc] = await Promise.all([Promise.all(keys.map(k => readEntity(k, firmId))), getItc(firmId)]);
  const data = {};
  keys.forEach((k, i) => { data[k] = lists[i]; });
  data.settings = { itcClaimable: itc };
  data.summary = computeSummary(data, itc);
  return data;
}

/* ===================== WRITE ===================== */
function entityOf(key) {
  const e = ENTITIES[key];
  if (!e) throw new Error('Unknown Govt Contracts section "' + key + '".');
  return e;
}
// Contract IDs match case-insensitively (like Excel's SUMIFS). Returns the stored spelling, or null.
async function canonicalContractId(firmId, contractId, db) {
  const r = await (db || pool).query('SELECT "ContractId" FROM "GcContracts" WHERE "FirmId" = $1 AND LOWER("ContractId") = LOWER($2)', [firmId, contractId]);
  return r.rowCount ? r.rows[0].ContractId : null;
}
// A contract IS an existing ERP work order: its Contract ID is the WorkOrderId from Sales -> Work Orders.
// Read-only lookup of the ERP's own WorkOrders table (this module never writes to it).
const WO_MSG = 'Choose a work order that exists in Sales > Work Orders (add the work order there first).';
async function workOrderIds(firmId, db) {
  const r = await (db || pool).query('SELECT "WorkOrderId" FROM "WorkOrders" WHERE "FirmId" = $1', [firmId]);
  const m = new Map();
  r.rows.forEach(x => m.set(String(x.WorkOrderId).toLowerCase(), x.WorkOrderId));
  return m;
}
async function nextRowIds(e, firmId, count, db) {
  const r = await (db || pool).query(`SELECT ${q(e.idField)} AS id FROM ${q(e.table)} WHERE "FirmId" = $1`, [firmId]);
  let max = 0;
  r.rows.forEach(x => { const m = String(x.id || '').match(/(\d+)\s*$/); if (m) max = Math.max(max, parseInt(m[1], 10)); });
  return Array.from({ length: count }, (_, i) => e.prefix + '-' + String(max + i + 1).padStart(4, '0'));
}
function todayIST() { return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10); }

// Multi-row INSERT in chunks: one round-trip per ~hundreds of rows instead of one per row
// (matters on a hosted database such as Neon, where every query has network latency).
async function insertMany(e, firmId, recs, ids, db) {
  if (!recs.length) return;
  const noId = e.idField === 'ContractId';
  const names = ['FirmId'].concat(noId ? [] : [e.idField], colsOf(e), ['CreatedDate']);
  const chunk = Math.max(1, Math.floor(30000 / names.length)), created = todayIST();
  for (let off = 0; off < recs.length; off += chunk) {
    const params = [], tuples = [];
    recs.slice(off, off + chunk).forEach((rec, j) => {
      const vals = [firmId].concat(noId ? [] : [ids[off + j]], colsOf(e).map(n => rec[n]), [created]);
      tuples.push('(' + vals.map(v => { params.push(v); return '$' + params.length; }).join(', ') + ')');
    });
    await (db || pool).query(`INSERT INTO ${q(e.table)} (${names.map(q).join(', ')}) VALUES ${tuples.join(', ')}`, params);
  }
}
const insertRecord = (e, firmId, rec, id, db) => insertMany(e, firmId, [rec], [id], db);

async function add(key, payload, firmId) {
  await ready();
  const e = entityOf(key);
  const rec = cleanRecord(e, payload);
  if (key === 'contracts') {
    const wo = (await workOrderIds(firmId)).get(rec.ContractId.toLowerCase());
    if (!wo) throw new Error(WO_MSG);
    rec.ContractId = wo;
    if (await canonicalContractId(firmId, rec.ContractId)) throw new Error('This work order is already set up as a contract.');
    await insertRecord(e, firmId, rec, null);
  } else {
    const canon = await canonicalContractId(firmId, rec.ContractId);
    if (!canon) throw new Error('Contract "' + rec.ContractId + '" does not exist. Add the contract first.');
    rec.ContractId = canon;
    for (let attempt = 0; ; attempt++) {
      const id = (await nextRowIds(e, firmId, 1))[0];
      try { await insertRecord(e, firmId, rec, id); break; }
      catch (err) { if (err.code === '23505' && attempt < 3) continue; throw err; }   // id collision: retry
    }
  }
  return getData(firmId);
}

async function update(key, payload, firmId) {
  await ready();
  const e = entityOf(key);
  payload = payload || {};
  const id = payload[e.idField];
  if (!id) throw new Error('Missing ' + e.idField + ' for update.');
  const existing = (await readEntity(key, firmId, null, String(id)))[0];
  if (!existing) throw new Error(e.label + ' "' + id + '" was not found.');
  const rec = cleanRecord(e, payload, existing);
  if (key !== 'contracts') {
    const canon = await canonicalContractId(firmId, rec.ContractId);
    if (!canon) throw new Error('Contract "' + rec.ContractId + '" does not exist.');
    rec.ContractId = canon;
  }
  const names = colsOf(e).filter(n => n !== e.idField);
  const set = names.map((n, i) => q(n) + ' = $' + (i + 1)).join(', ');
  const params = names.map(n => rec[n]).concat([firmId, id]);
  await pool.query(`UPDATE ${q(e.table)} SET ${set} WHERE "FirmId" = $${names.length + 1} AND ${q(e.idField)} = $${names.length + 2}`, params);
  return getData(firmId);
}

async function remove(key, id, firmId) {
  await ready();
  const e = entityOf(key);
  if (!id) throw new Error('Missing ' + e.idField + ' for delete.');
  if (key === 'contracts') {
    const parts = [];
    for (const k of CHILDREN) {
      const r = await pool.query(`SELECT COUNT(*)::int AS n FROM ${q(ENTITIES[k].table)} WHERE "FirmId" = $1 AND "ContractId" = $2`, [firmId, id]);
      if (r.rows[0].n) parts.push(r.rows[0].n + ' ' + k);
    }
    if (parts.length) throw new Error('Contract "' + id + '" still has linked entries (' + parts.join(', ') + '). Delete or move those first so no cost or billing is lost.');
  }
  const r = await pool.query(`DELETE FROM ${q(e.table)} WHERE "FirmId" = $1 AND ${q(e.idField)} = $2`, [firmId, id]);
  if (r.rowCount === 0) throw new Error(e.label + ' "' + id + '" was not found.');
  return getData(firmId);
}

async function setItc(value, firmId) {
  await ready();
  await setSetting('GC_ITC_' + firmId, value === 'No' ? 'No' : 'Yes');
  return getData(firmId);
}

/* ===================== IMPORT (from the Excel tracker) =====================
 * `payload` = { contracts:[{ContractId,...}], materials:[...], labour:[...], expenses:[...], billing:[...] }
 * Field names are the column names above; each row may carry `_row` (Excel row number) for messages.
 * Contract IDs must be existing ERP work order IDs (the screen maps the Excel codes to work orders first).
 * Safe to run more than once:
 *   - a work order that is already a contract is skipped (nothing is overwritten),
 *   - a material / labour / expense / bill row identical to an existing one is skipped,
 *   - rows with problems are reported and skipped, they never block the rest,
 *   - the whole import is one transaction.
 */
function fingerprint(e, rec) {
  return JSON.stringify(colsOf(e).map(n => rec[n]));
}
async function importData(payload, firmId) {
  await ready();
  payload = payload || {};
  const report = { added: {}, skipped: {}, errors: [] };
  Object.keys(ENTITIES).forEach(k => { report.added[k] = 0; report.skipped[k] = 0; });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const woMap = await workOrderIds(firmId, client);
    const canon = new Map();   // lower-case id -> stored spelling
    (await readEntity('contracts', firmId, client)).forEach(r => canon.set(r.ContractId.toLowerCase(), r.ContractId));

    for (const key of ['contracts'].concat(CHILDREN)) {
      const e = ENTITIES[key];
      const rows = Array.isArray(payload[key]) ? payload[key] : [];
      if (rows.length > MAX_IMPORT_ROWS) throw new Error('Too many rows in "' + key + '" (max ' + MAX_IMPORT_ROWS + ').');
      const existingPrints = new Set();
      if (key !== 'contracts') (await readEntity(key, firmId, client)).forEach(r => existingPrints.add(fingerprint(e, r)));
      const fresh = [];

      for (const raw of rows) {
        const where = key + (raw && raw._row ? ' (Excel row ' + raw._row + ')' : '');
        try {
          const rec = cleanRecord(e, raw);
          if (key === 'contracts') {
            const wo = woMap.get(rec.ContractId.toLowerCase());
            if (!wo) throw new Error(WO_MSG.replace('Choose a', '"' + rec.ContractId + '" is not a'));
            rec.ContractId = wo;
            if (canon.has(rec.ContractId.toLowerCase())) { report.skipped.contracts++; continue; }
            canon.set(rec.ContractId.toLowerCase(), rec.ContractId);
          } else {
            const stored = canon.get(rec.ContractId.toLowerCase());
            if (!stored) throw new Error('Contract "' + rec.ContractId + '" does not exist in the tracker.');
            rec.ContractId = stored;
            const fp = fingerprint(e, rec);
            if (existingPrints.has(fp)) { report.skipped[key]++; continue; }
            existingPrints.add(fp);
          }
          fresh.push(rec);
        } catch (err) {
          report.errors.push(where + ': ' + err.message);
        }
      }

      const ids = key === 'contracts' ? [] : await nextRowIds(e, firmId, fresh.length, client);
      await insertMany(e, firmId, fresh, ids, client);
      report.added[key] += fresh.length;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { report, data: await getData(firmId) };
}

module.exports = {
  ENTITIES, ready, getData, add, update, remove, setItc, importData,
  // exported for tests
  computeSummary, cleanRecord, DECORATORS
};
