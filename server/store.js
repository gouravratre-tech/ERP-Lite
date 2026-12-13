const { pool, query } = require('./db');
const { SHEETS, SHARED_SHEETS } = require('./config');

function today() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function num(v) {
  if (v === '' || v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v).replace(/[₹$,\s]/g, ''));
  return isNaN(n) ? 0 : n;
}

function normKey(k) {
  return String(k || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isShared(cfg) {
  return SHARED_SHEETS.indexOf(cfg.name) > -1;
}

// Every date is stored as YYYY-MM-DD, whatever the user typed / the Excel file held.
// Without this, "07/07/2026" or an Excel serial number sorts in the wrong place and
// breaks the date filters. Day-first (Indian) order is assumed for dd/mm/yyyy.
const DATE_COLUMNS = ['Date', 'DueDate', 'GSTR1FiledDate', 'GSTR3BFiledDate'];
function normDate(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date && !isNaN(v)) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (!s) return '';
  const p = n => String(n).padStart(2, '0');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);                    // 2026-07-07 (also 2026-07-07T..)
  if (m) return m[1] + '-' + p(m[2]) + '-' + p(m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/);              // 07/07/2026, 7-7-2026
  if (m) return m[3] + '-' + p(m[2]) + '-' + p(m[1]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2})$/);               // 07/07/26
  if (m) return (2000 + parseInt(m[3], 10)) + '-' + p(m[2]) + '-' + p(m[1]);
  if (/^\d{5}(\.\d+)?$/.test(s)) {                                     // Excel serial date
    const n = parseFloat(s);
    if (n > 20000 && n < 80000) return new Date(Math.round((n - 25569) * 86400 * 1000)).toISOString().slice(0, 10);
  }
  const d = new Date(s);                                                // "7 Jul 2026", "Jul 7, 2026"
  if (!isNaN(d)) return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  return s;                                                             // unknown text: keep as typed
}

function coerceValue(cfg, col, v) {
  if (cfg.numeric && cfg.numeric.indexOf(col) > -1) return num(v);
  if (DATE_COLUMNS.indexOf(col) > -1) return normDate(v);
  return v === null || v === undefined ? '' : v;
}

// Transport / freight is billed on top of the items. It is optional, and GST on it is optional too:
//   transportGst 'Yes' -> transport is added to the taxable value (taxed at the bill's GST %)
//   otherwise          -> transport is added to the total with no GST.
// Either way:  GST amount = TotalAmount - BaseAmount - TransportAmount - RoundOff.
function isYes(v) { return String(v == null ? '' : v).trim().toLowerCase() === 'yes'; }
function cleanTransport(v) { return Math.max(0, +num(v).toFixed(2)); }
function computeBillTotal(base, gstPercent, transport, transportGst) {
  const b = num(base), g = num(gstPercent), t = cleanTransport(transport);
  const taxable = b + (isYes(transportGst) ? t : 0);
  return +(b + t + (taxable * g / 100)).toFixed(2);
}

// Round-off: bills/purchase bills can be rounded to the nearest rupee. The
// difference is stored separately in RoundOff (can be + or -) so GST figures
// stay exact: GST amount = TotalAmount - BaseAmount - RoundOff.
function autoRoundOff(raw) {
  const r = num(raw);
  return +(Math.round(r) - r).toFixed(2);
}
// roundOffInput: value sent by the form (string/number). undefined/null = not sent.
function computeBillAmounts(base, gstPercent, roundOffInput, existing, transport, transportGst) {
  const raw = computeBillTotal(base, gstPercent, transport, transportGst);
  let ro;
  if (roundOffInput !== undefined && roundOffInput !== null) {
    ro = num(roundOffInput);                       // explicit value from the form ('' = 0)
  } else if (existing) {
    // Edited without a form value: old bills (no round-off stored) stay untouched,
    // bills that had one are re-rounded to match the new amount.
    const had = existing.RoundOff !== undefined && existing.RoundOff !== null && existing.RoundOff !== '';
    ro = had ? autoRoundOff(raw) : 0;
  } else {
    ro = autoRoundOff(raw);                        // new bill created without a form (bulk / PDF scan)
  }
  ro = +ro.toFixed(2);
  return { raw, roundOff: ro, total: +(raw + ro).toFixed(2) };
}

// Line items (Bills / Quotations): stored as a JSON array of
// { description, hsn, qty, unit, rate } rows in the "Items" column.
function parseItems(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function itemsTotal(raw) {
  return +parseItems(raw).reduce((a, it) => a + (num(it.qty != null ? it.qty : 1) * num(it.rate)), 0).toFixed(2);
}
// If the payload carries line items, normalize them to clean JSON and make
// them the single source of truth for BaseAmount (Bills) / Amount (Quotations),
// so the two can never drift apart.
function normalizeItemsPayload(cfg, payload) {
  if ((cfg.name === 'Bills' || cfg.name === 'Quotations' || cfg.name === 'PurchaseBills') && payload.items !== undefined) {
    const clean = parseItems(payload.items).map(it => ({
      description: String(it.description || '').trim(),
      hsn: String(it.hsn || '').trim(),
      qty: num(it.qty != null && it.qty !== '' ? it.qty : 1),
      unit: String(it.unit || 'Nos').trim(),
      rate: num(it.rate)
    })).filter(it => it.description || it.rate);
    const sum = +clean.reduce((a, it) => a + it.qty * it.rate, 0).toFixed(2);
    payload = Object.assign({}, payload, { items: JSON.stringify(clean) });
    if (cfg.name === 'Quotations') payload.amount = sum;
    else payload.baseAmount = sum;
    if (!payload.description) payload.description = clean.map(it => it.description).filter(Boolean).join('; ').slice(0, 500);
  }
  return payload;
}

function defaultStatus(sheetName) {
  switch (sheetName) {
    case 'Customers': case 'Suppliers': case 'BankAccounts': return 'Active';
    case 'WorkOrders': case 'PurchaseOrders': return 'Open';
    case 'Quotations': return 'Draft';
    case 'Bills': return 'Unpaid';
    default: return '';
  }
}

function buildRowFromPayload(cfg, payload, id, existing) {
  payload = normalizeItemsPayload(cfg, payload || {});
  const hasRound = cfg.name === 'Bills' || cfg.name === 'PurchaseBills';
  let amounts = null;
  if (hasRound) {
    const rb = payload.baseAmount !== undefined ? payload.baseAmount : (existing ? existing.BaseAmount : 0);
    const rg = payload.gstPercent !== undefined ? payload.gstPercent : (existing ? existing.GSTPercent : 0);
    const rt = payload.transportAmount !== undefined ? payload.transportAmount : (existing ? existing.TransportAmount : 0);
    const rtg = payload.transportGst !== undefined ? payload.transportGst : (existing ? existing.TransportGST : 'No');
    // store clean values (never negative; Yes/No only)
    payload = Object.assign({}, payload, { transportAmount: cleanTransport(rt), transportGst: isYes(rtg) ? 'Yes' : 'No' });
    amounts = computeBillAmounts(rb, rg, payload.roundOff, existing, payload.transportAmount, payload.transportGst);
  }
  const camelByCol = {};
  Object.keys(cfg.fieldMap).forEach(cam => { camelByCol[cfg.fieldMap[cam]] = cam; });
  return cfg.columns.map(col => {
    if (col === cfg.idField) return id;
    if (col === 'CreatedDate') return existing ? (existing.CreatedDate || today()) : today();
    if (col === 'Items' && (cfg.name === 'Bills' || cfg.name === 'Quotations' || cfg.name === 'PurchaseBills')) {
      if (payload.items !== undefined) return payload.items;
      return existing ? (existing.Items || '') : '';
    }
    if (hasRound && col === 'TotalAmount') return amounts.total;
    if (hasRound && col === 'RoundOff') return amounts.roundOff;
    if (col === 'TotalAmount' && (cfg.name === 'Bills' || cfg.name === 'WorkOrders' || cfg.name === 'PurchaseBills')) {
      const base = payload.baseAmount !== undefined ? payload.baseAmount : (existing ? existing.BaseAmount : 0);
      const gst  = payload.gstPercent !== undefined ? payload.gstPercent : (existing ? existing.GSTPercent : 0);
      return computeBillTotal(base, gst);
    }
    if (col === 'AttachmentUrl' && cfg.attachment) {
      return existing ? (existing.AttachmentUrl || '') : '';
    }
    const camel = camelByCol[col];
    let v;
    if (camel && payload[camel] !== undefined) v = payload[camel];
    else if (payload[col] !== undefined) v = payload[col];
    else v = existing ? (existing[col] !== undefined ? existing[col] : '') : '';
    if (v === '' || v === null || v === undefined) {
      if (col === 'Status') v = defaultStatus(cfg.name);
      if (col === 'GSTR1Filed') v = 'No';
      if (col === 'ITCStatus') v = 'Pending';
      if (col === 'TransportGST') v = 'No';
      if (col === 'Source') v = 'Manual';
    }
    return coerceValue(cfg, col, String(v));
  });
}

function payloadToObject(cfg, row) {
  const obj = {};
  cfg.columns.forEach((c, i) => { obj[c] = row[i]; });
  return obj;
}

async function nextIdNum(key, firmId) {
  const cfg = SHEETS[key];
  const where = isShared(cfg) ? '' : 'WHERE "FirmId" = $1';
  const params = isShared(cfg) ? [] : [firmId];
  const rows = await query(`SELECT "${cfg.idField}" as id FROM "${cfg.name}" ${where}`, params);
  let max = 0;
  rows.forEach(r => {
    const m = String(r.id || '').match(/(\d+)\s*$/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  });
  return max + 1;
}

function makeId(cfg, n) {
  return cfg.prefix + '-' + ('0000' + n).slice(-4);
}

// Reads all rows of a table as plain objects, insertion order preserved.
async function rowsToObjects(key, firmId) {
  const cfg = SHEETS[key];
  const cols = cfg.columns.map(c => `"${c}"`).join(', ');
  const where = isShared(cfg) ? '' : 'WHERE "FirmId" = $1';
  const params = isShared(cfg) ? [] : [firmId];
  return query(`SELECT ${cols} FROM "${cfg.name}" ${where} ORDER BY ctid ASC`, params);
}

async function findExisting(key, id, firmId) {
  const cfg = SHEETS[key];
  const cols = cfg.columns.map(c => `"${c}"`).join(', ');
  const where = isShared(cfg) ? `"${cfg.idField}" = $1` : `"${cfg.idField}" = $1 AND "FirmId" = $2`;
  const params = isShared(cfg) ? [id] : [id, firmId];
  const rows = await query(`SELECT ${cols} FROM "${cfg.name}" WHERE ${where}`, params);
  return rows[0] || null;
}

async function addRecord(key, payload, firmId, opts) {
  payload = payload || {};
  const cfg = SHEETS[key];
  const id = (opts && opts.id) ? opts.id : cfg.prefix + '-' + ('0000' + await nextIdNum(key, firmId)).slice(-4);
  const row = buildRowFromPayload(cfg, payload, id, null);

  if (cfg.attachment && payload.attachmentData && payload.attachmentData.base64) {
    const refNo = payload.workOrderNo || payload.purchaseOrderNo || payload.quotationNo || payload.billNo || id;
    row[cfg.columns.indexOf('AttachmentUrl')] = await saveAttachment(payload.attachmentData, cfg.name + '_' + id + '_' + refNo);
  }

  const insertCols = isShared(cfg) ? cfg.columns : ['FirmId'].concat(cfg.columns);
  const insertVals = isShared(cfg) ? row : [firmId].concat(row);
  const placeholders = insertCols.map((_, i) => `$${i + 1}`).join(', ');
  const colList = insertCols.map(c => `"${c}"`).join(', ');
  await pool.query(`INSERT INTO "${cfg.name}" (${colList}) VALUES (${placeholders})`, insertVals);

  return { obj: payloadToObject(cfg, row), payload };
}

async function updateRecord(key, payload, firmId) {
  payload = payload || {};
  const cfg = SHEETS[key];
  const camelId = cfg.idField.charAt(0).toLowerCase() + cfg.idField.slice(1);
  const id = payload[camelId] !== undefined ? payload[camelId] : payload[cfg.idField];
  if (!id) throw new Error('Missing ' + cfg.idField + ' for update.');
  const existing = await findExisting(key, id, firmId);
  if (!existing) throw new Error('Record ' + id + ' not found in ' + cfg.name + '.');

  const row = buildRowFromPayload(cfg, payload, id, existing);

  if (cfg.attachment && payload.attachmentData && payload.attachmentData.base64) {
    const refNo = payload.workOrderNo || payload.purchaseOrderNo || payload.quotationNo || payload.billNo || id;
    row[cfg.columns.indexOf('AttachmentUrl')] = await saveAttachment(payload.attachmentData, cfg.name + '_' + id + '_' + refNo);
  }

  const setClause = cfg.columns.map((c, i) => `"${c}" = $${i + 1}`).join(', ');
  const where = isShared(cfg)
    ? `"${cfg.idField}" = $${row.length + 1}`
    : `"${cfg.idField}" = $${row.length + 1} AND "FirmId" = $${row.length + 2}`;
  const whereParams = isShared(cfg) ? [id] : [id, firmId];
  await pool.query(`UPDATE "${cfg.name}" SET ${setClause} WHERE ${where}`, [...row, ...whereParams]);

  return payloadToObject(cfg, row);
}

async function deleteRecord(key, id, firmId) {
  const cfg = SHEETS[key];
  const where = isShared(cfg) ? `"${cfg.idField}" = $1` : `"${cfg.idField}" = $1 AND "FirmId" = $2`;
  const params = isShared(cfg) ? [id] : [id, firmId];
  const res = await pool.query(`DELETE FROM "${cfg.name}" WHERE ${where}`, params);
  if (res.rowCount === 0) throw new Error('Record ' + id + ' not found in ' + cfg.name + '.');
  return { ok: true, deleted: id };
}

async function setSingleField(key, id, column, value, firmId) {
  const cfg = SHEETS[key];
  if (cfg.columns.indexOf(column) === -1) throw new Error('Column ' + column + ' missing in ' + cfg.name + '.');
  const where = isShared(cfg) ? `"${cfg.idField}" = $2` : `"${cfg.idField}" = $2 AND "FirmId" = $3`;
  const params = isShared(cfg) ? [value, id] : [value, id, firmId];
  const res = await pool.query(`UPDATE "${cfg.name}" SET "${column}" = $1 WHERE ${where}`, params);
  if (res.rowCount === 0) throw new Error('Record ' + id + ' not found in ' + cfg.name + '.');
  return { ok: true };
}

/* ===================== ATTACHMENTS (stored as DB rows — Render's disk isn't persistent) ===================== */
const { MAX_ATTACHMENT_MB } = require('./config');
const crypto = require('crypto');

async function saveAttachment(fileData, label) {
  const sizeMB = (fileData.base64.length * 0.75) / (1024 * 1024);
  if (sizeMB > MAX_ATTACHMENT_MB) {
    throw new Error('Attachment is ' + sizeMB.toFixed(1) + ' MB — max allowed is ' + MAX_ATTACHMENT_MB + ' MB.');
  }
  const id = crypto.randomBytes(12).toString('hex');
  const buf = Buffer.from(fileData.base64, 'base64');
  await pool.query(
    `INSERT INTO "Attachments" ("Id","FileName","MimeType","Data") VALUES ($1,$2,$3,$4)`,
    [id, String(label + '_' + (fileData.fileName || 'file')), fileData.mimeType || 'application/octet-stream', buf]
  );
  return '/attachments/' + id;
}

async function getAttachment(id) {
  const rows = await query(`SELECT "FileName","MimeType","Data" FROM "Attachments" WHERE "Id" = $1`, [id]);
  return rows[0] || null;
}

module.exports = {
  today, num, normKey, normDate, isShared, coerceValue, computeBillTotal, cleanTransport, isYes, autoRoundOff, computeBillAmounts, defaultStatus,
  parseItems, itemsTotal, normalizeItemsPayload,
  buildRowFromPayload, payloadToObject, nextIdNum, makeId, rowsToObjects,
  findExisting, addRecord, updateRecord, deleteRecord, setSingleField,
  saveAttachment, getAttachment
};
