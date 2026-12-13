const store = require('./store');
const logic = require('./logic');
const backup = require('./backup');
<<<<<<< HEAD
const contracts = require('./contracts');
=======
>>>>>>> 0d78764dd90fb612063003e14c03027efba5aabd
const { AsyncLocalStorage } = require('async_hooks');
const { FIRMS } = require('./config');

// The browser tells us (X-Firm-Id header) which company it is looking at, so a save
// made on your phone can never land in the company your PC happens to have selected.
const requestCtx = new AsyncLocalStorage();

async function firm(explicit) {
  if (explicit) return explicit;
  const store_ = requestCtx.getStore();
  if (store_ && store_.firmId) return store_.firmId;
  return await logic.getActiveFirmId();
}

const registry = {};

registry.setActiveFirm = (firmId) => logic.setActiveFirm(firmId);
registry.getInitialData = (firmId, forceRefresh) => logic.getInitialData(firmId, forceRefresh);
registry.setupKgsWorkbook = (firmId) => logic.setupKgsWorkbook(firmId);
registry.getBackingSpreadsheetInfo = (firmId) => logic.getBackingSpreadsheetInfo(firmId);
registry.getAttachmentsFolderInfo = () => logic.getAttachmentsFolderInfo();
registry.getAttachmentBackupInfo = async () => {
  const m = await backup.buildManifest();
  return { count: m.count, unlinked: m.unlinked, totalMB: m.totalMB };
};
registry.saveProfile = async (p) => logic.saveProfile(p, await firm());
registry.getTemplates = () => logic.listTemplates();
registry.saveTemplate = (p) => logic.saveTemplate(p);
registry.deleteTemplate = (id) => logic.deleteTemplate(id);
registry.getDiagnostics = (firmId) => logic.getDiagnostics(firmId);
registry.getCustomerLedger = async (customerId) => logic.getCustomerLedger(customerId, await firm());
registry.getSupplierLedger = async (supplierId) => logic.getSupplierLedger(supplierId, await firm());

function crud(entityKey) {
  return {
    add: async (p) => logic.addRecordWithSideEffects(entityKey, p, await firm()),
    update: async (p) => store.updateRecord(entityKey, p, await firm()),
    del: async (id) => store.deleteRecord(entityKey, id, await firm())
  };
}

const c = {
  Customers: crud('Customers'), Suppliers: crud('Suppliers'),
  WorkOrders: crud('WorkOrders'), PurchaseOrders: crud('PurchaseOrders'),
  Inventory: crud('Inventory'), PaymentsIn: crud('PaymentsIn'),
  ExpensesOut: crud('ExpensesOut'), CashBook: crud('CashBook'),
  Quotations: crud('Quotations'), Bills: crud('Bills'),
  PurchaseBills: crud('PurchaseBills'), GstReturns: crud('GstReturns'),
  BankAccounts: crud('BankAccounts'), BankBalances: crud('BankBalances')
};

registry.addCustomer = c.Customers.add;       registry.updateCustomer = c.Customers.update;       registry.deleteCustomer = c.Customers.del;
registry.addSupplier = c.Suppliers.add;       registry.updateSupplier = c.Suppliers.update;       registry.deleteSupplier = c.Suppliers.del;
registry.addWorkOrder = c.WorkOrders.add;     registry.updateWorkOrder = c.WorkOrders.update;     registry.deleteWorkOrder = c.WorkOrders.del;
registry.addPurchaseOrder = c.PurchaseOrders.add; registry.updatePurchaseOrder = c.PurchaseOrders.update; registry.deletePurchaseOrder = c.PurchaseOrders.del;
registry.addInventoryItem = c.Inventory.add;  registry.updateInventoryItem = c.Inventory.update;  registry.deleteInventoryItem = c.Inventory.del;
registry.addPaymentIn = c.PaymentsIn.add;     registry.updatePaymentIn = c.PaymentsIn.update;     registry.deletePaymentIn = c.PaymentsIn.del;
registry.addExpenseOut = c.ExpensesOut.add;   registry.updateExpenseOut = c.ExpensesOut.update;   registry.deleteExpenseOut = c.ExpensesOut.del;
registry.addCashEntry = c.CashBook.add;       registry.updateCashEntry = c.CashBook.update;       registry.deleteCashEntry = c.CashBook.del;
registry.addQuotation = c.Quotations.add;     registry.updateQuotation = c.Quotations.update;     registry.deleteQuotation = c.Quotations.del;
registry.addBill = c.Bills.add;               registry.updateBill = c.Bills.update;               registry.deleteBill = c.Bills.del;
registry.addPurchaseBill = c.PurchaseBills.add; registry.updatePurchaseBill = c.PurchaseBills.update; registry.deletePurchaseBill = c.PurchaseBills.del;
registry.addGstReturn = c.GstReturns.add;     registry.updateGstReturn = c.GstReturns.update;     registry.deleteGstReturn = c.GstReturns.del;

registry.addBankAccount = c.BankAccounts.add;   registry.updateBankAccount = c.BankAccounts.update;   registry.deleteBankAccount = c.BankAccounts.del;
registry.addBankBalance = c.BankBalances.add;   registry.updateBankBalance = c.BankBalances.update;   registry.deleteBankBalance = c.BankBalances.del;

registry.addDirectorEntry = async (p) => {
  p = p || {};
  if (p.director) p.director = logic.resolveDirectorName(p.director);
  return logic.addRecordWithSideEffects('DirectorsBook', p, await firm());
};
registry.updateDirectorEntry = async (p) => {
  if (p && p.director) p.director = logic.resolveDirectorName(p.director);
  return store.updateRecord('DirectorsBook', p, await firm());
};
registry.deleteDirectorEntry = async (id) => store.deleteRecord('DirectorsBook', id, await firm());

registry.updateBillGstr1Status = async (p) => store.setSingleField('Bills', p.billId, 'GSTR1Filed', p.gstr1Filed === 'Yes' ? 'Yes' : 'No', await firm());
registry.updateExpenseItcStatus = async (p) => {
  const allowed = ['Pending', 'Received', 'Not Received'];
  const v = allowed.indexOf(p.itcStatus) > -1 ? p.itcStatus : 'Pending';
  return store.setSingleField('ExpensesOut', p.expenseId, 'ITCStatus', v, await firm());
};
registry.updatePurchaseBillItcStatus = async (p) => {
  const allowed = ['Pending', 'Received', 'Not Received'];
  const v = allowed.indexOf(p.itcStatus) > -1 ? p.itcStatus : 'Pending';
  return store.setSingleField('PurchaseBills', p.purchaseBillId, 'ITCStatus', v, await firm());
};

registry.processBankStatement = async (transactions) => logic.processBankStatement(transactions, await firm());
registry.bulkUploadRecords = async (entityMap) => logic.bulkUploadRecords(entityMap, await firm());
registry.bulkUploadEntityRecords = async (entityName, records) => logic.bulkUploadEntityRecords(entityName, records, await firm());

<<<<<<< HEAD
/* ===================== GOVT CONTRACT TRACKER (separate module) =====================
 * Own tables + own functions (gc*). Deliberately NOT part of getInitialData, so none of it
 * can reach the main dashboard. See server/contracts.js. */
registry.gcGetData = async () => contracts.getData(await firm());
registry.gcAdd = async (entity, payload) => contracts.add(entity, payload, await firm());
registry.gcUpdate = async (entity, payload) => contracts.update(entity, payload, await firm());
registry.gcDelete = async (entity, id) => contracts.remove(entity, id, await firm());
registry.gcSetItc = async (value) => contracts.setItc(value, await firm());
registry.gcImport = async (payload) => contracts.importData(payload, await firm());

=======
>>>>>>> 0d78764dd90fb612063003e14c03027efba5aabd
async function callRpc(fnName, args, firmId) {
  const fn = registry[fnName];
  if (typeof fn !== 'function') {
    throw new Error('Unknown server function: ' + fnName);
  }
  const valid = FIRMS.some(f => f.id === firmId) ? firmId : '';
  return requestCtx.run({ firmId: valid }, () => fn.apply(null, args || []));
}

module.exports = { callRpc };
