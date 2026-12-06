// تكوين Firebase الخاص بمشروعك
const firebaseConfig = {
    apiKey: "AIzaSyBAv3wyk1ONLYNg26ePLv3NaySH53J3jNs",
    authDomain: "quarry-management-system-6f034.firebaseapp.com",
    projectId: "quarry-management-system-6f034",
    storageBucket: "quarry-management-system-6f034.firebasestorage.app",
    messagingSenderId: "933605044706",
    appId: "1:933605044706:web:1bb04329cad15d6b77c9bb"
};

firebase.initializeApp(firebaseConfig);
const db = firebase.firestore();

db.enablePersistence().catch(() => {});

const invoicesCollection = db.collection("invoices");
const repaymentsCollection = db.collection("repayments");
const expensesCollection = db.collection("expenses");
const quarriesCollection = db.collection("quarries");
const messagesCollection = db.collection("messages");

// مفاتيح التخزين الخفيف والإعدادات والنسخ الاحتياطي
const OFFLINE_QUEUE_KEY = 'quarry_offline_sync_queue_v2';
const AUTO_BACKUP_EVERY = 100;
const LAST_AUTO_BACKUP_COUNT_KEY = 'quarry_last_auto_backup_count_v1';

// إعدادات قاعدة البيانات المحلية الضخمة (IndexedDB)
const IDB_NAME = 'QuarryManagementDB_v1';
const IDB_VERSION = 1;
const STORE_INVOICES = 'invoices';
const STORE_EXPENSES = 'expenses';
const STORE_REPAYMENTS = 'repayments';
const STORE_MESSAGES = 'messages';

let idbInstance = null;
let activeDebtSubTab = null;
let latestArchiveInvoicesCache = [];
let liveMessagesCache = [];
let unsubscribeMessagesListener = null;
let subscribedMessagesQuarry = null;
let isSyncingQueue = false;

// ==========================================
// أدوات الأمان والتنسيق والعزل الصارم
// ==========================================
function escapeHtml(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeJsArg(val) {
    return String(val ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'");
}

function isPermissionError(err) {
    const msg = String((err && (err.code || err.message)) || '').toLowerCase();
    return msg.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function logNonPermissionError(prefix, err) {
    if (!isPermissionError(err)) {
        console.error(prefix, err);
    }
}

function readJsonStorage(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
        return fallback;
    }
}

function writeJsonStorage(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch (e) {
        console.warn('تعذر الكتابة في localStorage:', key, e);
        return false;
    }
}

function getStrictActiveQuarryName() {
    const saved = (localStorage.getItem('savedQuarryName') || '').trim();
    if (saved) return saved;
    const inputVal = (document.getElementById('quarryName')?.value || '').trim();
    return inputVal;
}

function getActiveQuarryName() {
    return getStrictActiveQuarryName();
}

function belongsToStrictQuarry(record, activeQuarry) {
    const q = String(activeQuarry || '').trim();
    if (!q || !record || typeof record !== 'object') return false;
    const recQuarry = String(record.quarryName || '').trim();
    return recQuarry !== '' && recQuarry === q;
}

// ==========================================
// طبقة IndexedDB (لتخزين آلاف ومئات الآلاف من السجلات بأمان وسرعة)
// ==========================================
function openQuarryIDB() {
    return new Promise((resolve, reject) => {
        if (idbInstance) {
            resolve(idbInstance);
            return;
        }
        if (!('indexedDB' in window)) {
            reject(new Error('IndexedDB غير مدعوم في هذا المتصفح'));
            return;
        }

        const request = indexedDB.open(IDB_NAME, IDB_VERSION);

        request.onupgradeneeded = (event) => {
            const database = event.target.result;

            if (!database.objectStoreNames.contains(STORE_INVOICES)) {
                const invStore = database.createObjectStore(STORE_INVOICES, { keyPath: 'id' });
                invStore.createIndex('quarryName', 'quarryName', { unique: false });
                invStore.createIndex('isoDate', 'isoDate', { unique: false });
                invStore.createIndex('timestamp', 'timestamp', { unique: false });
            }

            if (!database.objectStoreNames.contains(STORE_EXPENSES)) {
                const expStore = database.createObjectStore(STORE_EXPENSES, { keyPath: 'id' });
                expStore.createIndex('quarryName', 'quarryName', { unique: false });
                expStore.createIndex('isoDate', 'isoDate', { unique: false });
                expStore.createIndex('timestamp', 'timestamp', { unique: false });
            }

            if (!database.objectStoreNames.contains(STORE_REPAYMENTS)) {
                const repStore = database.createObjectStore(STORE_REPAYMENTS, { keyPath: 'id' });
                repStore.createIndex('quarryName', 'quarryName', { unique: false });
                repStore.createIndex('date', 'date', { unique: false });
                repStore.createIndex('timestamp', 'timestamp', { unique: false });
            }

            if (!database.objectStoreNames.contains(STORE_MESSAGES)) {
                const msgStore = database.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
                msgStore.createIndex('quarryName', 'quarryName', { unique: false });
                msgStore.createIndex('timestamp', 'timestamp', { unique: false });
            }
        };

        request.onsuccess = (event) => {
            idbInstance = event.target.result;
            resolve(idbInstance);
        };

        request.onerror = (event) => {
            reject(event.target.error || new Error('فشل فتح IndexedDB'));
        };
    });
}

async function idbPutRecord(storeName, record) {
    if (!record || !record.id) return;
    try {
        const dbConn = await openQuarryIDB();
        await new Promise((resolve, reject) => {
            const tx = dbConn.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const req = store.put(record);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    } catch (err) {
        console.warn(`تعذر حفظ سجل في ${storeName}:`, err);
    }
}

async function idbBulkPutRecords(storeName, records) {
    if (!Array.isArray(records) || records.length === 0) return;
    try {
        const dbConn = await openQuarryIDB();
        await new Promise((resolve, reject) => {
            const tx = dbConn.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            records.forEach(rec => {
                if (rec && rec.id) store.put(rec);
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (err) {
        console.warn(`تعذر الحفظ الجماعي في ${storeName}:`, err);
    }
}

async function idbDeleteRecord(storeName, id) {
    if (!id) return;
    try {
        const dbConn = await openQuarryIDB();
        await new Promise((resolve, reject) => {
            const tx = dbConn.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const req = store.delete(String(id));
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    } catch (err) {
        console.warn(`تعذر حذف سجل من ${storeName}:`, err);
    }
}

async function idbGetAllByQuarry(storeName, quarryName = '') {
    const activeQuarry = String(quarryName || '').trim();
    if (!activeQuarry) return [];

    try {
        const dbConn = await openQuarryIDB();
        return await new Promise((resolve, reject) => {
            const tx = dbConn.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            let req;

            if (store.indexNames.contains('quarryName')) {
                req = store.index('quarryName').getAll(activeQuarry);
            } else {
                req = store.getAll();
            }

            req.onsuccess = () => {
                const rows = Array.isArray(req.result) ? req.result : [];
                resolve(rows.filter(r => belongsToStrictQuarry(r, activeQuarry)));
            };
            req.onerror = () => reject(req.error);
        });
    } catch (err) {
        console.warn(`تعذر قراءة ${storeName} من IndexedDB:`, err);
        return [];
    }
}

async function idbUpdateCustomerName(oldName, newName, quarryName = '') {
    const activeQuarry = String(quarryName || '').trim();
    if (!activeQuarry) return;

    const stores = [STORE_INVOICES, STORE_REPAYMENTS];
    for (const storeName of stores) {
        const rows = await idbGetAllByQuarry(storeName, activeQuarry);
        const toUpdate = rows.filter(
            r => belongsToStrictQuarry(r, activeQuarry) && (r.customerName || '').trim() === oldName
        );
        if (toUpdate.length > 0) {
            await idbBulkPutRecords(
                storeName,
                toUpdate.map(r => Object.assign({}, r, { customerName: newName, updatedAt: Date.now() }))
            );
        }
    }
}

function normalizeInvoiceRecord(raw) {
    const id = String(raw.id || raw.localId || raw.firestoreDocId || raw.firebaseId || ('inv_' + Date.now()));
    return Object.assign({}, raw, {
        id,
        localId: raw.localId || id,
        firestoreDocId: raw.firestoreDocId || id,
        firebaseId: raw.firebaseId || id,
        quarryName: String(raw.quarryName || getStrictActiveQuarryName() || '').trim(),
        isoDate: raw.isoDate || raw.date || new Date().toLocaleDateString('en-CA'),
        time: raw.time || new Date().toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit' }),
        timestamp: Number(raw.timestamp || Date.now())
    });
}

function normalizeExpenseRecord(raw) {
    const id = String(raw.id || raw.localId || ('exp_' + Date.now()));
    return Object.assign({}, raw, {
        id,
        localId: raw.localId || id,
        quarryName: String(raw.quarryName || getStrictActiveQuarryName() || '').trim(),
        isoDate: raw.isoDate || raw.date || new Date().toLocaleDateString('en-CA'),
        timestamp: Number(raw.timestamp || Date.now())
    });
}

function normalizeRepaymentRecord(raw) {
    const id = String(raw.id || raw.localId || ('rep_' + Date.now()));
    return Object.assign({}, raw, {
        id,
        localId: raw.localId || id,
        quarryName: String(raw.quarryName || getStrictActiveQuarryName() || '').trim(),
        date: raw.date || new Date().toLocaleDateString('en-CA'),
        timestamp: Number(raw.timestamp || Date.now())
    });
}

// ==========================================
// طابور المزامنة وشريط الحالة
// ==========================================
function getOfflineQueue() {
    const q = readJsonStorage(OFFLINE_QUEUE_KEY, []);
    return Array.isArray(q) ? q : [];
}

function saveOfflineQueue(queue) {
    writeJsonStorage(OFFLINE_QUEUE_KEY, queue);
    updateOfflineSyncIndicator();
}

function enqueueOfflineAction(type, collectionName, payload, localId) {
    const activeQuarry = String((payload && payload.quarryName) || getStrictActiveQuarryName() || '').trim();
    if (!activeQuarry) return;

    const queue = getOfflineQueue();
    const id = localId || (type + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    const existingIdx = queue.findIndex(item => item.queueId === id);
    const entryObj = {
        queueId: id,
        type, // 'invoice' | 'repayment' | 'expense' | 'quarry'
        collectionName,
        payload: Object.assign({}, payload, { id, localId: id, quarryName: activeQuarry }),
        createdAt: Date.now()
    };
    if (existingIdx >= 0) {
        queue[existingIdx] = entryObj;
    } else {
        queue.push(entryObj);
    }
    saveOfflineQueue(queue);
}

function getPendingItemsByType(type, quarryName = '') {
    const activeQuarry = String(quarryName || '').trim();
    if (!activeQuarry) return [];

    return getOfflineQueue()
        .filter(item => item && item.type === type && item.payload)
        .filter(item => belongsToStrictQuarry(item.payload, activeQuarry))
        .map(item => Object.assign({}, item.payload, { _localId: item.queueId, _isOfflinePending: true }));
}

function updateOfflineSyncIndicator() {
    const badge = document.getElementById('offlineSyncBadge');
    if (badge) {
        badge.style.display = 'none';
    }
}

window.syncOfflineQueueToFirestore = async function(showAlertIfEmpty = false) {
    if (isSyncingQueue) return;
    if (!navigator.onLine) {
        if (showAlertIfEmpty) {
            alert("لا يوجد اتصال بالإنترنت حالياً. البيانات محفوظة محلياً وستُرسل تلقائياً عند توفر الشبكة.");
        }
        updateOfflineSyncIndicator();
        return;
    }

    const queue = getOfflineQueue();
    if (queue.length === 0) {
        if (showAlertIfEmpty) {
            alert("جميع البيانات مزامَنة ومحمية محلياً وسحابياً.");
        }
        updateOfflineSyncIndicator();
        return;
    }

    isSyncingQueue = true;
    const remaining = [];
    let syncedAny = false;

    for (const item of queue) {
        try {
            const targetCol = db.collection(item.collectionName);
            const docId = (item.payload && (item.payload.firestoreDocId || item.payload.id)) || item.queueId;
            await targetCol.doc(String(docId)).set(item.payload, { merge: true });
            syncedAny = true;
        } catch (err) {
            if (!isPermissionError(err)) {
                console.warn("تأجيل مزامنة عنصر من الطابور:", item.queueId, err);
            }
            remaining.push(item);
        }
    }

    saveOfflineQueue(remaining);
    isSyncingQueue = false;

    if (syncedAny) {
        await refreshAllViews();
        if (showAlertIfEmpty && remaining.length === 0) {
            alert("تمت مزامنة كافة السجلات المعلقة بنجاح!");
        }
    } else if (showAlertIfEmpty) {
        alert("البيانات محفوظة محلياً على الجهاز في وضع العمل/التجربة.");
    }
};

window.addEventListener('online', () => {
    updateOfflineSyncIndicator();
    syncOfflineQueueToFirestore(false);
});
window.addEventListener('offline', () => {
    updateOfflineSyncIndicator();
});

async function refreshAllViews() {
    await Promise.allSettled([
        loadInvoices(),
        loadDebtsTable(),
        loadExpensesTable(),
        calculateCashflow(),
        loadDailyMaterialsStats(),
        loadComprehensiveMaterialsStats(),
        loadGeneralMovementStats()
    ]);
}

// ==========================================
// نسخ احتياطي تلقائي على اللابتوب كل 100 فاتورة
// ==========================================
function buildFullBackupSnapshot(allInvoices, allRepayments, allExpenses, quarryName) {
    const materialsSummary = {};
    let totalSalesDollar = 0;
    let totalCashDollar = 0;
    let totalCreditDollar = 0;
    const customerDebtMap = {};

    allInvoices.forEach(inv => {
        const amount = Number(inv.grandTotal || 0);
        totalSalesDollar += amount;
        if (inv.paymentStatus === 'دين') {
            totalCreditDollar += amount;
            const cust = (inv.customerName || 'غير مسمى').trim();
            customerDebtMap[cust] = (customerDebtMap[cust] || 0) + amount;
        } else {
            totalCashDollar += amount;
        }

        if (Array.isArray(inv.items)) {
            inv.items.forEach(item => {
                const matName = (item.name || 'مادة عامة').trim();
                const qty = Number(item.qty || 0);
                const lineTotal = Number(item.total || (qty * Number(item.price || 0)) || 0);
                if (!materialsSummary[matName]) {
                    materialsSummary[matName] = { qtyCubicMeters: 0, totalDollar: 0 };
                }
                materialsSummary[matName].qtyCubicMeters += qty;
                materialsSummary[matName].totalDollar += lineTotal;
            });
        }
    });

    allRepayments.forEach(rep => {
        const cust = (rep.customerName || 'غير مسمى').trim();
        const paid = Number(rep.amount || 0);
        if (customerDebtMap[cust] !== undefined) {
            customerDebtMap[cust] = Math.max(0, customerDebtMap[cust] - paid);
        }
    });

    return {
        exportedAt: new Date().toISOString(),
        quarryName: quarryName || 'مقلع غير محدد',
        invoicesCount: allInvoices.length,
        totalsDollar: {
            totalSales: Number(totalSalesDollar.toFixed(2)),
            cashSales: Number(totalCashDollar.toFixed(2)),
            creditSales: Number(totalCreditDollar.toFixed(2))
        },
        materialsSummary,
        remainingCustomerDebts: customerDebtMap,
        invoices: allInvoices,
        repayments: allRepayments,
        expenses: allExpenses,
        recentReceipts: readJsonStorage('recent_receipts', [])
    };
}

function triggerLaptopBackupFile(snapshot, tag = '100-invoices') {
    const safeQuarry = (snapshot.quarryName || 'quarry').replace(/[^\w\u0600-\u06FF-]+/g, '_');
    const datePart = new Date().toISOString().slice(0, 10);
    const fileName = `${safeQuarry}-backup-${tag}-${datePart}.json`;

    const jsonText = JSON.stringify(snapshot, null, 2);
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

window.checkAutoBackupEvery100Invoices = async function(currentCount) {
    const count = Number(currentCount || 0);
    if (count < AUTO_BACKUP_EVERY) return;

    const quarry = getStrictActiveQuarryName();
    if (!quarry) return;

    const milestone = Math.floor(count / AUTO_BACKUP_EVERY) * AUTO_BACKUP_EVERY;
    const lastMilestone = Number(localStorage.getItem(LAST_AUTO_BACKUP_COUNT_KEY) || 0);

    if (milestone > lastMilestone) {
        const [invs, reps, exps] = await Promise.all([
            idbGetAllByQuarry(STORE_INVOICES, quarry),
            idbGetAllByQuarry(STORE_REPAYMENTS, quarry),
            idbGetAllByQuarry(STORE_EXPENSES, quarry)
        ]);
        const snap = buildFullBackupSnapshot(invs, reps, exps, quarry);
        snap.milestone = milestone;
        triggerLaptopBackupFile(snap, `${milestone}-invoices`);
        localStorage.setItem(LAST_AUTO_BACKUP_COUNT_KEY, String(milestone));
    }
};

// ==========================================
// التبديل بين التبويبات (موحد بدون تكرار أو أخطاء نطاق)
// ==========================================
window.switchTab = function(tabName) {
    const tabMap = {
        sales: 'tabSales',
        expenses: 'tabExpenses',
        debts: 'tabDebts',
        cashflow: 'tabCashflow',
        generalMovement: 'tabGeneralMovement',
        materials: 'tabMaterials',
        archive: 'tabArchive',
        chat: 'tabChat'
    };

    const targetId = tabMap[tabName] || 'tabSales';

    document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
        content.style.display = 'none';
    });

    const activeBtn = Array.from(document.querySelectorAll('.tab-btn')).find(btn => {
        const oc = btn.getAttribute('onclick') || '';
        return oc.includes(`'${tabName}'`) || oc.includes(`"${tabName}"`);
    });
    if (activeBtn) {
        activeBtn.classList.add('active');
    }

    const activeContent = document.getElementById(targetId);
    if (activeContent) {
        activeContent.classList.add('active');
        activeContent.style.display = 'block';
    }

    if (tabName === 'expenses') {
        loadExpensesTable();
    } else if (tabName === 'debts') {
        loadDebtsTable();
    } else if (tabName === 'cashflow') {
        const cashDateEl = document.getElementById('cashDateFilter');
        if (cashDateEl && !cashDateEl.value) {
            cashDateEl.valueAsDate = new Date();
        }
        calculateCashflow();
    } else if (tabName === 'generalMovement') {
        loadGeneralMovementStats();
    } else if (tabName === 'materials') {
        const dateInput = document.getElementById('dailyMaterialsDateFilter');
        if (dateInput && !dateInput.value) {
            dateInput.valueAsDate = new Date();
        }
        loadDailyMaterialsStats();
        loadComprehensiveMaterialsStats();
    } else if (tabName === 'archive') {
        loadInvoices();
    } else if (tabName === 'chat') {
        loadChatMessages();
    }

    if (typeof window.syncFloatingReturnButton === 'function') {
        setTimeout(window.syncFloatingReturnButton, 50);
    }
};

// ==========================================
// إدارة بنود الفاتورة ورقم الدور والحفظ والطباعة
// ==========================================
const btnAddRowEl = document.getElementById('btnAddRow');
if (btnAddRowEl) {
    btnAddRowEl.addEventListener('click', function() {
        const tbody = document.getElementById('itemsBody');
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>
                <select class="item-name">
                    <option value="بحص صب">بحص صب</option>
                    <option value="جماش">جماش</option>
                    <option value="خليط">خليط</option>
                    <option value="رمل صب">رمل صب</option>
                    <option value="زرادة عفاس">زرادة عفاس</option>
                    <option value="زرادة كسارة">زرادة كسارة</option>
                    <option value="نحاته ناعمة">نحاته ناعمة</option>
                    <option value="فرازة">فرازة</option>
                    <option value="كرابية">كرابية</option>
                    <option value="كرابية بلوك">كرابية بلوك</option>
                    <option value="مواد أخرى">مواد أخرى</option>
                </select>
            </td>
            <td><input type="number" class="item-qty" value="" min="0" placeholder=""></td>
            <td><input type="number" class="item-price" value="" min="0" placeholder=""></td>
            <td><input type="text" class="item-total" value="0.00 $" readonly></td>
            <td><button type="button" class="btn-del-row" onclick="removeRow(this)">X</button></td>
        `;
        tbody.appendChild(tr);
        attachEventsToRows();
    });
}

window.removeRow = function(btn) {
    const tbody = document.getElementById('itemsBody');
    if (tbody && tbody.querySelectorAll('tr').length > 1) {
        btn.closest('tr').remove();
        calculateGrandTotal();
    }
};

function attachEventsToRows() {
    const rows = document.querySelectorAll('#itemsBody tr');
    rows.forEach(row => {
        const qty = row.querySelector('.item-qty');
        const price = row.querySelector('.item-price');
        if (qty) qty.oninput = calculateGrandTotal;
        if (price) price.oninput = calculateGrandTotal;
    });
}

function calculateGrandTotal() {
    const rows = document.querySelectorAll('#itemsBody tr');
    let totalAll = 0;

    rows.forEach(row => {
        const q = parseFloat(row.querySelector('.item-qty')?.value) || 0;
        const p = parseFloat(row.querySelector('.item-price')?.value) || 0;
        const total = q * p;

        const totalInput = row.querySelector('.item-total');
        if (totalInput) {
            totalInput.value = total.toFixed(2) + ' $';
        }
        totalAll += total;
    });

    const grandTotalEl = document.getElementById('grandTotal');
    if (grandTotalEl) {
        grandTotalEl.innerText = totalAll.toFixed(2) + ' $';
    }
}

function getQuarryQueueStorageKeys(quarryName) {
    const cleanQuarry = String(quarryName || getStrictActiveQuarryName() || 'default').trim();
    const encodedQuarry = encodeURIComponent(cleanQuarry);
    return {
        numKey: `lastQueueNum_${encodedQuarry}`,
        dateKey: `lastQueueDate_${encodedQuarry}`
    };
}

function generateQueueNumber(quarryName = '') {
    const activeQuarry = String(quarryName || getStrictActiveQuarryName() || '').trim();
    const todayStrFixed = new Date().toLocaleDateString('en-CA');
    const { numKey, dateKey } = getQuarryQueueStorageKeys(activeQuarry);

    const lastSavedDate = localStorage.getItem(dateKey);
    let lastQueueNum = parseInt(localStorage.getItem(numKey), 10) || 0;

    const queueNumber = (lastSavedDate === todayStrFixed && lastQueueNum > 0)
        ? lastQueueNum + 1
        : 1;

    localStorage.setItem(numKey, String(queueNumber));
    localStorage.setItem(dateKey, todayStrFixed);

    return `A-${queueNumber}`;
}

const btnSaveAndPrintEl = document.getElementById('btnSaveAndPrint');
if (btnSaveAndPrintEl) {
    btnSaveAndPrintEl.addEventListener('click', async function() {
        const activeQuarry = getStrictActiveQuarryName();
        if (!activeQuarry) {
            alert("يرجى تثبيت اسم المقلع أولاً قبل حفظ أو طباعة الفواتير!");
            return;
        }

        const customerName = document.getElementById('customerName')?.value.trim() || '';
        const carNumber = document.getElementById('carNumber')?.value.trim() || '';
        const paymentStatus = document.getElementById('paymentStatus')?.value || 'نقداً';

        if (!customerName) {
            alert("يرجى إدخال اسم الشركة أولاً!");
            return;
        }

        const items = [];
        document.querySelectorAll('#itemsBody tr').forEach(row => {
            items.push({
                name: row.querySelector('.item-name')?.value || 'مادة عامة',
                qty: parseFloat(row.querySelector('.item-qty')?.value) || 0,
                price: parseFloat(row.querySelector('.item-price')?.value) || 0,
                total: parseFloat(String(row.querySelector('.item-total')?.value || '0').replace('$', '')) || 0
            });
        });

        const grandTotalText = document.getElementById('grandTotal')?.innerText || '0';
        const numericGrandTotal = parseFloat(grandTotalText.replace('$', '')) || 0;

        const currentTurn = generateQueueNumber(activeQuarry);
        const { numKey } = getQuarryQueueStorageKeys(activeQuarry);
        const currentQueueNum = parseInt(localStorage.getItem(numKey), 10) || 1;
        const currentTime = new Date().toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit' });

        const quarryName = activeQuarry;
        const quarryAddress = document.getElementById('quarryAddress')?.value.trim() || localStorage.getItem('savedQuarryAddress') || '---';
        const quarryPhone = document.getElementById('quarryPhone')?.value.trim() || localStorage.getItem('savedQuarryPhone') || '---';

        const localInvoiceId = 'inv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

        const newInvoice = normalizeInvoiceRecord({
            id: localInvoiceId,
            localId: localInvoiceId,
            firestoreDocId: localInvoiceId,
            firebaseId: localInvoiceId,
            queueNumber: currentQueueNum,
            turnNumber: currentTurn,
            quarryName,
            quarryAddress,
            quarryPhone,
            date: new Date().toLocaleDateString('ar-SY'),
            isoDate: new Date().toLocaleDateString('en-CA'),
            time: currentTime,
            customerName,
            carNumber: carNumber || '---',
            paymentStatus,
            items,
            grandTotal: numericGrandTotal,
            timestamp: Date.now()
        });

        // 1. الحفظ الفوري في IndexedDB والطابور وآخر الإيصالات + الطباعة الفورية
        await idbPutRecord(STORE_INVOICES, newInvoice);
        enqueueOfflineAction('invoice', 'invoices', newInvoice, localInvoiceId);
        addRecentReceipt(newInvoice);
        printInvoiceData(newInvoice);

        // 2. تحديث الواجهات وفحص النسخ الاحتياطي كل 100 فاتورة
        await refreshAllViews();
        const allQuarryInvoices = await idbGetAllByQuarry(STORE_INVOICES, quarryName);
        checkAutoBackupEvery100Invoices(allQuarryInvoices.length);

        // 3. المزامنة السحابية عند توفر الإنترنت
        if (navigator.onLine) {
            invoicesCollection.doc(localInvoiceId).set(newInvoice, { merge: true })
                .then(() => {
                    const updatedQueue = getOfflineQueue().filter(q => q.queueId !== localInvoiceId);
                    saveOfflineQueue(updatedQueue);
                })
                .catch((error) => {
                    if (!isPermissionError(error)) {
                        console.warn("الفاتورة محفوظة في IndexedDB وستُزامن لاحقاً:", error);
                    }
                });
        }

        resetForm();
    });
}

// ==========================================
// قائمة آخر 5 إيصالات والطباعة
// ==========================================
function addRecentReceipt(inv) {
    const recent = readJsonStorage('recent_receipts', []);
    recent.push(inv);
    if (recent.length > 5) {
        recent.shift();
    }
    writeJsonStorage('recent_receipts', recent);
    renderRecentReceipts();
}

function renderRecentReceipts() {
    const section = document.getElementById('latestReceiptSection');
    const container = document.getElementById('recentReceiptsList');
    const activeQuarry = getStrictActiveQuarryName();
    const allRecent = readJsonStorage('recent_receipts', []);
    const recent = activeQuarry
        ? allRecent.filter(inv => belongsToStrictQuarry(inv, activeQuarry))
        : [];

    if (!section || !container) return;

    if (recent.length === 0) {
        section.style.display = 'none';
        return;
    }

    section.style.display = 'block';
    container.innerHTML = '';

    recent.slice().reverse().forEach((inv) => {
        const actualIndex = allRecent.findIndex(r => r && r.id && r.id === inv.id);
        if (actualIndex < 0) return;

        const itemDiv = document.createElement('div');
        itemDiv.style.cssText = "display: flex; justify-content: space-between; align-items: center; background: #fff; padding: 8px 12px; border: 1px solid #ddd; border-radius: 5px; font-size: 13px;";
        itemDiv.innerHTML = `
            <span>🧾 الزبون: <b>${escapeHtml(inv.customerName)}</b> - الدور (${escapeHtml(inv.turnNumber)}) - الإجمالي ($${Number(inv.grandTotal || 0).toFixed(2)})</span>
            <div>
                <button type="button" onclick="printSpecificReceipt(${actualIndex})" style="background: #2980b9; color: white; border: none; padding: 5px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; margin-left: 5px;">🖨️ طباعة</button>
                <button type="button" onclick="deleteRecentReceipt(${actualIndex})" style="background: #e74c3c; color: white; border: none; padding: 5px 10px; border-radius: 4px; cursor: pointer; font-size: 12px;">🗑️ حذف</button>
            </div>
        `;
        container.appendChild(itemDiv);
    });
}

window.printSpecificReceipt = function(index) {
    const activeQuarry = getStrictActiveQuarryName();
    const recent = readJsonStorage('recent_receipts', []);
    if (recent[index] && belongsToStrictQuarry(recent[index], activeQuarry)) {
        printInvoiceData(recent[index]);
    }
};

window.deleteRecentReceipt = function(index) {
    const activeQuarry = getStrictActiveQuarryName();
    const recent = readJsonStorage('recent_receipts', []);
    if (!recent[index] || !belongsToStrictQuarry(recent[index], activeQuarry)) return;

    if (confirm("هل تريد إزالة هذا الإيصال من قائمة الإيصالات السريعة؟")) {
        recent.splice(index, 1);
        writeJsonStorage('recent_receipts', recent);
        renderRecentReceipts();
    }
};

function printInvoiceData(inv) {
    const fallbackQuarryName =
        (typeof getStrictActiveQuarryName === 'function' && getStrictActiveQuarryName()) ||
        (localStorage.getItem('savedQuarryName') || '').trim() ||
        'مقلع غير مسمى';

    const quarryTitle = (inv && inv.quarryName && String(inv.quarryName).trim()) || fallbackQuarryName;

    const headerEl = document.getElementById('pQuarryHeader');
    if (headerEl) {
        headerEl.innerText = quarryTitle;
    }

    if (document.getElementById('pQuarryAddressPhone')) {
        const addr = (inv && inv.quarryAddress) || localStorage.getItem('savedQuarryAddress') || '---';
        const phn = (inv && inv.quarryPhone) || localStorage.getItem('savedQuarryPhone') || '---';
        document.getElementById('pQuarryAddressPhone').innerText = `العنوان: ${addr} | هاتف: ${phn}`;
    }

    if (document.getElementById('pDate')) document.getElementById('pDate').innerText = 'التاريخ: ' + ((inv && inv.date) || '');
    if (document.getElementById('pTime')) {
        const timeText = (inv && inv.time) || new Date().toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit' });
        document.getElementById('pTime').innerText = 'الوقت: ' + timeText;
    }
    if (document.getElementById('pQueueNum')) document.getElementById('pQueueNum').innerText = (inv && (inv.turnNumber || ('A-' + (inv.queueNumber || 1)))) || 'A-1';
    if (document.getElementById('pCustomer')) document.getElementById('pCustomer').innerText = (inv && inv.customerName) || '';
    if (document.getElementById('pDriver')) document.getElementById('pDriver').innerText = (inv && inv.carNumber) || '---';
    if (document.getElementById('pPayment')) document.getElementById('pPayment').innerText = (inv && inv.paymentStatus) || '';

    const container = document.getElementById('pItemsTableContainer');
    if (container && inv && Array.isArray(inv.items)) {
        container.innerHTML = '';
        if (inv.items.length >= 2) {
            container.innerHTML = `
                <tr>
                    <td class="bg-gray bold text-center" style="width: 50%;">البضاعة 2</td>
                    <td class="bg-gray bold text-center" style="width: 50%;">البضاعة 1</td>
                </tr>
                <tr>
                    <td class="text-center" style="width: 50%; border-left: 1px solid #000;">${escapeHtml(inv.items[1].name)}</td>
                    <td class="text-center" style="width: 50%;">${escapeHtml(inv.items[0].name)}</td>
                </tr>
                <tr>
                    <td class="bg-gray bold text-center" style="border-left: 1px solid #000;">كمية 2</td>
                    <td class="bg-gray bold text-center">كمية 1</td>
                </tr>
                <tr>
                    <td class="bold text-center" style="border-left: 1px solid #000;">${escapeHtml(inv.items[1].qty)} متر</td>
                    <td class="bold text-center">${escapeHtml(inv.items[0].qty)} متر</td>
                </tr>
            `;
        } else if (inv.items.length === 1) {
            container.innerHTML = `
                <tr>
                    <td class="bg-gray bold text-center" style="width: 50%;">البضاعة</td>
                    <td class="text-center" style="width: 50%;">${escapeHtml(inv.items[0].name)}</td>
                </tr>
                <tr>
                    <td class="bg-gray bold text-center">الكمية</td>
                    <td class="bold text-center">${escapeHtml(inv.items[0].qty)} متر</td>
                </tr>
            `;
        }
    }

    setTimeout(() => {
        try {
            window.focus();
            window.print();
        } catch (err) {
            console.warn('تعذر فتح نافذة الطباعة تلقائياً:', err);
        }
    }, 250);
}
// ==========================================
// المصاريف
// ==========================================
window.saveExpenseData = async function() {
    const activeQuarry = getStrictActiveQuarryName();
    if (!activeQuarry) {
        alert("يرجى تثبيت اسم المقلع أولاً قبل تسجيل المصاريف!");
        return;
    }

    const noteInput = document.getElementById('expenseNote') || document.querySelector('#tabExpenses input[type="text"]');
    const amountInput = document.getElementById('expenseAmount') || document.querySelector('#tabExpenses input[type="number"]');

    const note = noteInput ? noteInput.value.trim() : '';
    const amount = amountInput ? parseFloat(amountInput.value) || 0 : 0;
    const todayIso = new Date().toLocaleDateString('en-CA');
    const todayAr = new Date().toLocaleDateString('ar-SY');
    const currentTime = new Date().toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit' });

    if (!note || amount <= 0) {
        alert("يرجى إدخال بيان المصروف والمبلغ بشكل صحيح!");
        return;
    }

    const currentQuarryName = activeQuarry;
    const localExpId = 'exp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

    const expenseData = normalizeExpenseRecord({
        id: localExpId,
        localId: localExpId,
        note,
        amount,
        quarryName: currentQuarryName,
        date: todayAr,
        isoDate: todayIso,
        time: currentTime,
        timestamp: Date.now()
    });

    await idbPutRecord(STORE_EXPENSES, expenseData);
    enqueueOfflineAction('expense', 'expenses', expenseData, localExpId);

    if (noteInput) noteInput.value = '';
    if (amountInput) amountInput.value = '';

    await Promise.all([loadExpensesTable(), calculateCashflow()]);
    alert("تم حفظ المصروف وتحديث الصندوق بنجاح!");

    if (navigator.onLine) {
        expensesCollection.doc(localExpId).set(expenseData, { merge: true })
            .then(() => {
                const updatedQueue = getOfflineQueue().filter(q => q.queueId !== localExpId);
                saveOfflineQueue(updatedQueue);
            })
            .catch((error) => {
                if (!isPermissionError(error)) {
                    console.warn("المصروف محفوظ في IndexedDB وسيُزامن لاحقاً:", error);
                }
            });
    }
};

function renderExpensesList(expensesList) {
    const expensesContainer = document.getElementById('expensesListTable');
    if (!expensesContainer) return;

    const activeQuarry = getStrictActiveQuarryName();
    if (!activeQuarry) {
        expensesContainer.innerHTML = "<p style='padding:10px; color:#666; font-size:13px;'>يرجى تثبيت اسم المقلع أولاً لعرض مصاريفه فقط.</p>";
        return;
    }

    if (!expensesList || expensesList.length === 0) {
        expensesContainer.innerHTML = "<p style='padding:10px; color:#666; font-size:13px;'>لا توجد مصاريف أو واردات مسجلة حتى الآن.</p>";
        return;
    }

    let tableHTML = `
        <table class="items-table" style="width:100%; border-collapse: collapse; background:#fff;">
            <thead>
                <tr style="background:#eaf2f8;">
                    <th style="padding:10px; border:1px solid #ddd; text-align:right;">التاريخ والوقت</th>
                    <th style="padding:10px; border:1px solid #ddd; text-align:right;">بيان المصروف (أجور عمال، وقود، صيانة...)</th>
                    <th style="padding:10px; border:1px solid #ddd; text-align:right;">المبلغ ($)</th>
                    <th style="padding:10px; border:1px solid #ddd; text-align:center;">إجراء</th>
                </tr>
            </thead>
            <tbody>
    `;

    expensesList.forEach((exp) => {
        if (!belongsToStrictQuarry(exp, activeQuarry)) return;
        const dateTimeStr = `${exp.date || '---'} ${exp.time ? '(' + exp.time + ')' : ''}`;
        const pendingTag = exp._isOfflinePending
            ? ` <span style="background:#f39c12; color:#fff; font-size:10px; padding:1px 6px; border-radius:3px;">بانتظار الإرسال</span>`
            : '';
        const safeId = escapeJsArg(exp.id);

        tableHTML += `
            <tr>
                <td style="padding:10px; border:1px solid #ddd; font-size:13px;">${escapeHtml(dateTimeStr)}</td>
                <td style="padding:10px; border:1px solid #ddd;"><b>${escapeHtml(exp.note || '---')}</b>${pendingTag}</td>
                <td style="padding:10px; border:1px solid #ddd; font-weight:bold; color:#c0392b;">$${Number(exp.amount || 0).toFixed(2)}</td>
                <td style="padding:10px; border:1px solid #ddd; text-align:center;">
                    <button type="button" onclick="deleteExpense('${safeId}')" style="background:#e74c3c; color:white; border:none; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">حذف X</button>
                </td>
            </tr>
        `;
    });

    tableHTML += `</tbody></table>`;
    expensesContainer.innerHTML = tableHTML;
}

async function loadExpensesTable() {
    const expensesContainer = document.getElementById('expensesListTable');
    if (!expensesContainer) return;

    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        renderExpensesList([]);
        return;
    }

    const mapByKey = new Map();

    const idbRows = await idbGetAllByQuarry(STORE_EXPENSES, currentQuarry);
    idbRows.forEach(exp => {
        if (!belongsToStrictQuarry(exp, currentQuarry)) return;
        const key = String(exp.id || exp.localId);
        mapByKey.set(key, Object.assign({}, exp, { id: key }));
    });

    getPendingItemsByType('expense', currentQuarry).forEach(exp => {
        if (!belongsToStrictQuarry(exp, currentQuarry)) return;
        const key = String(exp.localId || exp._localId || exp.id);
        if (!mapByKey.has(key)) {
            mapByKey.set(key, Object.assign({}, exp, { id: key }));
        }
    });

    const sorted = Array.from(mapByKey.values()).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    renderExpensesList(sorted);
}

window.deleteExpense = async function(id) {
    if (!id) return;
    if (confirm("هل أنت متأكد من حذف هذا السجل نهائياً؟")) {
        await idbDeleteRecord(STORE_EXPENSES, id);
        const filteredQueue = getOfflineQueue().filter(q => q.queueId !== id);
        saveOfflineQueue(filteredQueue);
        await Promise.all([loadExpensesTable(), calculateCashflow()]);

        if (navigator.onLine && !String(id).startsWith('exp_')) {
            expensesCollection.doc(String(id)).delete().catch((error) => {
                logNonPermissionError("خطأ في حذف المصروف: ", error);
            });
        }
    }
};

window.filterExpenses = function() {
    const input = (document.getElementById('searchExpenseNote')?.value || '').toLowerCase();
    const rows = document.querySelectorAll('#expensesListTable tbody tr');
    rows.forEach(row => {
        const noteText = row.cells[1] ? row.cells[1].textContent.toLowerCase() : '';
        row.style.display = noteText.includes(input) ? "" : "none";
    });
};

// ==========================================
// الديون والدفعات وكشف الحساب التفصيلي
// ==========================================
window.clearCustomerDebtMaterials = function(customerName) {
    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) return;
    const storageKey = `clearedDebtMaterials_${currentQuarry}`;
    const clearedList = readJsonStorage(storageKey, []);
    if (!clearedList.includes(customerName)) {
        clearedList.push(customerName);
        writeJsonStorage(storageKey, clearedList);
    }
    loadDebtsTable();
};

window.renameCustomerName = async function(oldName) {
    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        alert("يرجى تثبيت اسم المقلع أولاً!");
        return;
    }

    const cleanOld = (oldName || '').trim();
    if (!cleanOld) return;

    const inputNew = prompt(`تعديل اسم الزبون من "${cleanOld}" إلى الاسم الصحيح:`, cleanOld);
    if (inputNew === null) return;

    const cleanNew = inputNew.trim();
    if (!cleanNew) {
        alert("يرجى إدخال اسم صحيح للزبون!");
        return;
    }
    if (cleanNew === cleanOld) return;

    await idbUpdateCustomerName(cleanOld, cleanNew, currentQuarry);

    const updatedQueue = getOfflineQueue().map(item => {
        if (!item || !item.payload) return item;
        if (belongsToStrictQuarry(item.payload, currentQuarry) && (item.payload.customerName || '').trim() === cleanOld) {
            return Object.assign({}, item, {
                payload: Object.assign({}, item.payload, { customerName: cleanNew })
            });
        }
        return item;
    });
    saveOfflineQueue(updatedQueue);

    const clearedKey = `clearedDebtMaterials_${currentQuarry}`;
    let clearedList = readJsonStorage(clearedKey, []);
    if (clearedList.includes(cleanOld)) {
        clearedList = clearedList.filter(c => c !== cleanOld);
        if (!clearedList.includes(cleanNew)) clearedList.push(cleanNew);
        writeJsonStorage(clearedKey, clearedList);
    }

    if (navigator.onLine) {
        try {
            const invQuery = invoicesCollection.where('quarryName', '==', currentQuarry);
            const repQuery = repaymentsCollection.where('quarryName', '==', currentQuarry);

            const [invSnap, repSnap] = await Promise.all([invQuery.get(), repQuery.get()]);
            const batch = db.batch();
            let batchOps = 0;

            invSnap.forEach(doc => {
                const data = doc.data();
                if (belongsToStrictQuarry(data, currentQuarry) && (data.customerName || '').trim() === cleanOld) {
                    batch.update(doc.ref, { customerName: cleanNew });
                    batchOps++;
                }
            });

            repSnap.forEach(doc => {
                const data = doc.data();
                if (belongsToStrictQuarry(data, currentQuarry) && (data.customerName || '').trim() === cleanOld) {
                    batch.update(doc.ref, { customerName: cleanNew });
                    batchOps++;
                }
            });

            if (batchOps > 0) {
                await batch.commit();
            }
        } catch (err) {
            logNonPermissionError("تحديث الاسم في Firestore مؤجل:", err);
        }
    }

    alert(`تم تعديل الاسم من "${cleanOld}" إلى "${cleanNew}" بنجاح.`);
    await Promise.all([loadDebtsTable(), loadInvoices(), calculateCashflow()]);
};

window.openCustomerLedgerModal = async function(customerName) {
    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry || !customerName) return;

    const [invs, reps] = await Promise.all([
        idbGetAllByQuarry(STORE_INVOICES, currentQuarry),
        idbGetAllByQuarry(STORE_REPAYMENTS, currentQuarry)
    ]);

    const movements = [];
    const seenInv = new Set();
    const seenRep = new Set();
    const targetCust = customerName.trim();

    const pushInvoiceMovements = (inv) => {
        if (!belongsToStrictQuarry(inv, currentQuarry)) return;
        if (inv.paymentStatus !== 'دين') return;
        if ((inv.customerName || '').trim() !== targetCust) return;

        const ts = Number(inv.timestamp || new Date(inv.isoDate || Date.now()).getTime() || Date.now());
        const dateLabel = inv.date || inv.isoDate || '---';
        const turnLabel = inv.turnNumber ? `دور #${inv.turnNumber}` : 'فاتورة دين';

        if (Array.isArray(inv.items) && inv.items.length > 0) {
            const totalItemsAmount = inv.items.reduce((acc, it) => acc + (Number(it.total) || 0), 0);
            const fallbackTotal = Number(inv.grandTotal || 0);

            inv.items.forEach((it, idx) => {
                const matName = (it.name || 'مادة عامة').trim();
                const qty = Number(it.qty || 0);
                const price = Number(it.price || 0);
                const itemAmount = totalItemsAmount > 0
                    ? (Number(it.total) || 0)
                    : (idx === 0 ? fallbackTotal : 0);

                movements.push({
                    sortKey: ts + idx,
                    date: dateLabel,
                    operation: `${turnLabel} (سيارة: ${inv.carNumber || '---'})`,
                    materialName: matName,
                    qty,
                    unitPrice: price,
                    debitAdd: itemAmount,
                    creditPaid: 0
                });
            });
        } else {
            movements.push({
                sortKey: ts,
                date: dateLabel,
                operation: `${turnLabel} (سيارة: ${inv.carNumber || '---'})`,
                materialName: 'مواد عامة',
                qty: 0,
                unitPrice: 0,
                debitAdd: Number(inv.grandTotal || 0),
                creditPaid: 0
            });
        }
    };

    invs.forEach(inv => {
        const k = String(inv.id || inv.localId || inv.firestoreDocId || '');
        if (k && !seenInv.has(k)) {
            seenInv.add(k);
            pushInvoiceMovements(inv);
        }
    });

    getPendingItemsByType('invoice', currentQuarry).forEach(inv => {
        const k = String(inv.id || inv.localId || inv._localId || '');
        if (k && !seenInv.has(k)) {
            seenInv.add(k);
            pushInvoiceMovements(inv);
        }
    });

    const pushRepaymentMovement = (rep) => {
        if (!belongsToStrictQuarry(rep, currentQuarry)) return;
        if ((rep.customerName || '').trim() !== targetCust) return;
        const ts = Number(rep.timestamp || new Date(rep.date || Date.now()).getTime() || Date.now());
        movements.push({
            sortKey: ts,
            date: rep.date || '---',
            operation: 'دفعة محصلة من الدين',
            materialName: '--- (دفعة نقدية)',
            qty: 0,
            unitPrice: 0,
            debitAdd: 0,
            creditPaid: Number(rep.amount || 0)
        });
    };

    reps.forEach(rep => {
        const k = String(rep.id || rep.localId || '');
        if (k && !seenRep.has(k)) {
            seenRep.add(k);
            pushRepaymentMovement(rep);
        }
    });

    getPendingItemsByType('repayment', currentQuarry).forEach(rep => {
        const k = String(rep.id || rep.localId || rep._localId || '');
        if (k && !seenRep.has(k)) {
            seenRep.add(k);
            pushRepaymentMovement(rep);
        }
    });

    movements.sort((a, b) => a.sortKey - b.sortKey);

    let runningBalance = 0;
    let totalQtyAll = 0;
    let totalDebitAll = 0;
    let totalPaidAll = 0;

    let rowsHtml = '';
    movements.forEach((m, index) => {
        runningBalance += (m.debitAdd - m.creditPaid);
        totalQtyAll += m.qty;
        totalDebitAll += m.debitAdd;
        totalPaidAll += m.creditPaid;

        const isPayment = m.creditPaid > 0 && m.debitAdd === 0;
        const rowBg = isPayment ? '#eafaf1' : (index % 2 === 0 ? '#ffffff' : '#fafafa');
        const qtyText = m.qty > 0 ? `${m.qty.toFixed(2)} م3` : '---';
        const priceText = m.unitPrice > 0 ? `$${m.unitPrice.toFixed(2)}` : '---';
        const debitText = m.debitAdd > 0 ? `$${m.debitAdd.toFixed(2)}` : '---';
        const paidText = m.creditPaid > 0 ? `$${m.creditPaid.toFixed(2)}` : '---';

        rowsHtml += `
            <tr style="background:${rowBg};">
                <td style="padding:8px; border:1px solid #ccc; text-align:center;">${index + 1}</td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center;">${escapeHtml(m.date)}</td>
                <td style="padding:8px; border:1px solid #ccc;">${escapeHtml(m.operation)}</td>
                <td style="padding:8px; border:1px solid #ccc;"><b>${escapeHtml(m.materialName)}</b></td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center; color:#2980b9;"><b>${qtyText}</b></td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center;">${priceText}</td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center; color:#c0392b; font-weight:bold;">${debitText}</td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center; color:#27ae60; font-weight:bold;">${paidText}</td>
                <td style="padding:8px; border:1px solid #ccc; text-align:center; font-weight:bold; color:#2c3e50;">$${runningBalance.toFixed(2)}</td>
            </tr>
        `;
    });

    if (!rowsHtml) {
        rowsHtml = `<tr><td colspan="9" style="padding:14px; text-align:center; color:#666;">لا توجد حركات مسجلة لهذا الزبون.</td></tr>`;
    }

    let modal = document.getElementById('customerLedgerModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'customerLedgerModal';
        modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.55); z-index:10000; display:flex; align-items:center; justify-content:center; padding:16px;';
        document.body.appendChild(modal);
    }

    modal.style.display = 'flex';
    modal.innerHTML = `
        <div style="background:#fff; width:100%; max-width:1050px; max-height:90vh; overflow:auto; border-radius:8px; padding:18px; box-shadow:0 8px 28px rgba(0,0,0,0.3); direction:rtl;">
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #8B5A2B; padding-bottom:10px; margin-bottom:14px;">
                <div>
                    <h3 style="margin:0; color:#2c3e50;">📊 كشف حساب الزبون التفصيلي: <span style="color:#8B5A2B;">${escapeHtml(targetCust)}</span></h3>
                    <small style="color:#666;">المقلع: ${escapeHtml(currentQuarry)} — سجل تفصيلي بالمواد والكميات والدفعات والرصيد المتبقي</small>
                </div>
                <div style="display:flex; gap:8px;">
                    <button type="button" onclick="window.print()" style="background:#2980b9; color:#fff; border:none; padding:6px 12px; border-radius:5px; cursor:pointer; font-size:13px;">🖨️ طباعة الكشف</button>
                    <button type="button" onclick="document.getElementById('customerLedgerModal').style.display='none'" style="background:#e74c3c; color:#fff; border:none; padding:6px 12px; border-radius:5px; cursor:pointer; font-size:13px;">إغلاق ✖</button>
                </div>
            </div>

            <div style="overflow-x:auto;">
                <table style="width:100%; border-collapse:collapse; font-size:13px;">
                    <thead>
                        <tr style="background:#8B5A2B; color:#fff;">
                            <th style="padding:9px; border:1px solid #ccc; width:45px;">#</th>
                            <th style="padding:9px; border:1px solid #ccc;">التاريخ</th>
                            <th style="padding:9px; border:1px solid #ccc;">البيان / الحركة</th>
                            <th style="padding:9px; border:1px solid #ccc;">المادة</th>
                            <th style="padding:9px; border:1px solid #ccc;">الكمية</th>
                            <th style="padding:9px; border:1px solid #ccc;">سعر المتر</th>
                            <th style="padding:9px; border:1px solid #ccc;">دين مضاف ($)</th>
                            <th style="padding:9px; border:1px solid #ccc;">مدفوع ($)</th>
                            <th style="padding:9px; border:1px solid #ccc;">المتبقي ($)</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rowsHtml}
                        <tr style="background:#f2f4f4; font-weight:bold; font-size:14px;">
                            <td colspan="4" style="padding:10px; border:1px solid #ccc; text-align:right;">الإجمالي العام للزبون:</td>
                            <td style="padding:10px; border:1px solid #ccc; text-align:center; color:#2980b9;">${totalQtyAll.toFixed(2)} م3</td>
                            <td style="padding:10px; border:1px solid #ccc; text-align:center;">---</td>
                            <td style="padding:10px; border:1px solid #ccc; text-align:center; color:#c0392b;">$${totalDebitAll.toFixed(2)}</td>
                            <td style="padding:10px; border:1px solid #ccc; text-align:center; color:#27ae60;">$${totalPaidAll.toFixed(2)}</td>
                            <td style="padding:10px; border:1px solid #ccc; text-align:center; color:#c0392b;">$${runningBalance.toFixed(2)}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
        </div>
    `;
};

function buildCustomerAutocompleteList(inputEl, customerNames, onSelectCallback) {
    if (!inputEl) return;

    const listId = inputEl.id + '_autocomplete_box';
    let box = document.getElementById(listId);
    if (!box) {
        box = document.createElement('div');
        box.id = listId;
        box.style.cssText = 'position:absolute; top:100%; right:0; left:0; background:#fff; border:1px solid #8B5A2B; border-radius:0 0 6px 6px; max-height:190px; overflow-y:auto; z-index:999; box-shadow:0 6px 16px rgba(0,0,0,0.15); display:none;';
        if (inputEl.parentElement) {
            inputEl.parentElement.style.position = 'relative';
            inputEl.parentElement.appendChild(box);
        }
    }

    const renderMatches = () => {
        const query = (inputEl.value || '').trim().toLowerCase();
        const matches = customerNames.filter(name => !query || name.toLowerCase().includes(query));

        if (matches.length === 0) {
            box.style.display = 'none';
            return;
        }

        box.innerHTML = matches.map(name => {
            const safeName = escapeJsArg(name);
            return `<div onclick="window.__pickCustomerSuggestion('${escapeJsArg(inputEl.id)}', '${safeName}')" style="padding:8px 12px; cursor:pointer; border-bottom:1px solid #f0f0f0; font-size:13px; text-align:right; color:#2c3e50;" onmouseover="this.style.background='#fdf5e6'" onmouseout="this.style.background='#fff'">${escapeHtml(name)}</div>`;
        }).join('');
        box.style.display = 'block';
    };

    window.__pickCustomerSuggestion = window.__pickCustomerSuggestion || function(targetInputId, chosenName) {
        const targetInput = document.getElementById(targetInputId);
        const dropdownBox = document.getElementById(targetInputId + '_autocomplete_box');
        if (targetInput) {
            targetInput.value = chosenName;
            targetInput.dispatchEvent(new Event('input'));
        }
        if (dropdownBox) dropdownBox.style.display = 'none';
        if (typeof onSelectCallback === 'function') onSelectCallback(chosenName);
    };

    inputEl.removeEventListener('focus', renderMatches);
    inputEl.removeEventListener('input', renderMatches);
    inputEl.addEventListener('focus', renderMatches);
    inputEl.addEventListener('input', renderMatches);

    if (!box.__outsideClickBound) {
        box.__outsideClickBound = true;
        document.addEventListener('click', (e) => {
            if (e.target !== inputEl && !box.contains(e.target)) {
                box.style.display = 'none';
            }
        });
    }
}

window.toggleDebtSubTab = function(tabType) {
    activeDebtSubTab = (activeDebtSubTab === tabType) ? null : tabType;
    updateDebtSubTabUI();
};

function updateDebtSubTabUI() {
    const btnApproved = document.getElementById('btnSelectApprovedDebts');
    const btnNew = document.getElementById('btnSelectNewDebts');
    const panelApproved = document.getElementById('panelApprovedDebts');
    const panelNew = document.getElementById('panelNewDebts');

    if (btnApproved) {
        const isSelected = activeDebtSubTab === 'approved';
        btnApproved.style.background = isSelected ? '#27ae60' : '#f4fbf7';
        btnApproved.style.color = isSelected ? '#fff' : '#1e8449';
        btnApproved.style.borderColor = '#27ae60';
        btnApproved.style.boxShadow = isSelected ? '0 4px 12px rgba(39,174,96,0.28)' : 'none';
    }

    if (btnNew) {
        const isSelected = activeDebtSubTab === 'new';
        btnNew.style.background = isSelected ? '#2980b9' : '#f2f8fc';
        btnNew.style.color = isSelected ? '#fff' : '#1f618d';
        btnNew.style.borderColor = '#2980b9';
        btnNew.style.boxShadow = isSelected ? '0 4px 12px rgba(41,128,185,0.28)' : 'none';
    }

    if (panelApproved) panelApproved.style.display = (activeDebtSubTab === 'approved') ? 'block' : 'none';
    if (panelNew) panelNew.style.display = (activeDebtSubTab === 'new') ? 'block' : 'none';
}

function buildDebtPanelContent(panelId, title, listItems, clearedCustomers) {
    if (!listItems || listItems.length === 0) {
        return `
            <div id="${panelId}" style="display:none; background:#fff; border:1px solid #ddd; border-radius:8px; padding:14px; margin-top:12px;">
                <h4 style="margin:0 0 8px 0; color:#2c3e50;">${escapeHtml(title)}</h4>
                <p style="margin:0; color:#777; font-size:13px;">لا يوجد زبائن في هذه الخانة حالياً.</p>
            </div>
        `;
    }

    let rowsHtml = '';
    listItems.forEach(item => {
        const cust = item.name;
        const remainingDebt = item.remainingDebt;
        const safeCustBtn = escapeJsArg(cust);

        let materialsInner = '<span style="color:#888;">لا توجد مواد مفصلة</span>';
        if (!clearedCustomers.includes(cust) && Array.isArray(item.entries) && item.entries.length > 0) {
            const matRows = item.entries.map(en => `
                <tr>
                    <td style="padding:4px 8px; border:1px solid #e5e5e5; font-size:12px;">${escapeHtml(en.matName)}</td>
                    <td style="padding:4px 8px; border:1px solid #e5e5e5; font-size:12px; color:#2980b9; font-weight:bold; text-align:center;">${Number(en.qty || 0).toFixed(2)} م3</td>
                    <td style="padding:4px 8px; border:1px solid #e5e5e5; font-size:12px; color:#2c3e50; text-align:center;">${escapeHtml(en.date)}</td>
                </tr>
            `).join('');

            materialsInner = `
                <div style="display:flex; flex-direction:column; gap:6px;">
                    <table style="width:100%; border-collapse:collapse; background:#fafafa;">
                        <thead>
                            <tr style="background:#eef2f5;">
                                <th style="padding:4px 8px; border:1px solid #e5e5e5; font-size:11px; text-align:right;">المادة</th>
                                <th style="padding:4px 8px; border:1px solid #e5e5e5; font-size:11px; text-align:center;">الكمية</th>
                                <th style="padding:4px 8px; border:1px solid #e5e5e5; font-size:11px; text-align:center;">التاريخ</th>
                            </tr>
                        </thead>
                        <tbody>${matRows}</tbody>
                    </table>
                    <div style="text-align:left;">
                        <button type="button" onclick="clearCustomerDebtMaterials('${safeCustBtn}')" title="إخفاء سجل المواد لهذا الزبون" style="background:#e67e22; color:white; border:none; padding:2px 8px; border-radius:3px; cursor:pointer; font-size:11px;">حذف المواد</button>
                    </div>
                </div>
            `;
        }

        rowsHtml += `
            <tr data-customer-name="${escapeHtml(cust.toLowerCase())}">
                <td style="padding:10px; border:1px solid #ddd; vertical-align:top;">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                        <button type="button" onclick="openCustomerLedgerModal('${safeCustBtn}')" title="فتح كشف الحساب التفصيلي للزبون" style="background:none; border:none; color:#1f618d; text-decoration:underline; font-weight:bold; cursor:pointer; font-size:14px; padding:0;">
                            ${escapeHtml(cust)} 📊
                        </button>
                        <button type="button" onclick="renameCustomerName('${safeCustBtn}')" title="تعديل اسم الزبون" style="background:#f39c12; color:white; border:none; padding:2px 8px; border-radius:4px; cursor:pointer; font-size:11px; white-space:nowrap;">
                            ✏️ تعديل الاسم
                        </button>
                    </div>
                </td>
                <td style="padding:10px; border:1px solid #ddd; color:#c0392b; font-weight:bold; vertical-align:top;">$${remainingDebt.toFixed(2)}</td>
                <td style="padding:10px; border:1px solid #ddd; vertical-align:top;">${materialsInner}</td>
            </tr>
        `;
    });

    return `
        <div id="${panelId}" style="display:none; background:#fff; border:1px solid #ddd; border-radius:8px; padding:14px; margin-top:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                <h4 style="margin:0; color:#2c3e50;">${escapeHtml(title)}</h4>
                <button type="button" onclick="toggleDebtSubTab(null)" style="background:#95a5a6; color:#fff; border:none; padding:4px 10px; border-radius:4px; cursor:pointer; font-size:12px;">إغلاق الخانة ✖</button>
            </div>
            <div style="overflow-x:auto;">
                <table class="items-table" style="width:100%; border-collapse: collapse; background:#fff;">
                    <thead>
                        <tr style="background:#f2f2f2;">
                            <th style="padding:10px; border:1px solid #ddd; text-align:right; width:28%;">اسم الزبون / الشركة</th>
                            <th style="padding:10px; border:1px solid #ddd; text-align:right; width:18%;">إجمالي الدين المتبقي ($)</th>
                            <th style="padding:10px; border:1px solid #ddd; text-align:right; width:54%;">جدول المواد المسحوبة بالدين</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        </div>
    `;
}

async function loadDebtsTable() {
    const debtsContainer = document.getElementById('debtsListTable');
    const repaidContainer = document.getElementById('repaidDebtsListTable');
    if (!debtsContainer) return;

    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        debtsContainer.innerHTML = "<p style='color:#666; font-size:13px;'>يرجى تثبيت اسم المقلع أولاً لعرض ديونه ودفعاته فقط.</p>";
        if (repaidContainer) {
            repaidContainer.innerHTML = "<p style='color:#666; font-size:13px;'>يرجى تثبيت اسم المقلع أولاً.</p>";
        }
        const totalGeneralDebtsEl = document.getElementById('totalGeneralDebts');
        if (totalGeneralDebtsEl) totalGeneralDebtsEl.innerText = "0.00 $";
        return;
    }

    const clearedKey = `clearedDebtMaterials_${currentQuarry}`;
    let clearedCustomers = readJsonStorage(clearedKey, []);

    const [invs, reps] = await Promise.all([
        idbGetAllByQuarry(STORE_INVOICES, currentQuarry),
        idbGetAllByQuarry(STORE_REPAYMENTS, currentQuarry)
    ]);

    const customersDebtMap = {};
    const customersEntriesMap = {};
    const customerHistoryCount = {};
    const repaymentsList = [];
    const seenInvIds = new Set();
    const seenRepIds = new Set();

    const recordInvoiceForCustomer = (inv) => {
        if (!belongsToStrictQuarry(inv, currentQuarry)) return;
        if (!inv || !inv.customerName) return;
        const name = inv.customerName.trim();
        if (!name) return;

        customerHistoryCount[name] = (customerHistoryCount[name] || 0) + 1;

        if (inv.paymentStatus === 'دين') {
            const amount = Number(inv.grandTotal || 0);
            customersDebtMap[name] = (customersDebtMap[name] || 0) + amount;

            if (!customersEntriesMap[name]) customersEntriesMap[name] = [];
            if (Array.isArray(inv.items)) {
                inv.items.forEach(item => {
                    customersEntriesMap[name].push({
                        matName: (item.name || 'مادة عامة').trim(),
                        qty: Number(item.qty || 0),
                        date: inv.date || inv.isoDate || '---'
                    });
                });
            }
        }
    };

    invs.forEach(inv => {
        const k = String(inv.id || inv.localId || inv.firestoreDocId || '');
        if (k && !seenInvIds.has(k)) {
            seenInvIds.add(k);
            recordInvoiceForCustomer(inv);
        }
    });

    getPendingItemsByType('invoice', currentQuarry).forEach(inv => {
        const k = String(inv.id || inv.localId || inv._localId || '');
        if (k && !seenInvIds.has(k)) {
            seenInvIds.add(k);
            recordInvoiceForCustomer(inv);
        }
    });

    const recordRepaymentForCustomer = (rep, idForRow) => {
        if (!belongsToStrictQuarry(rep, currentQuarry)) return;
        const name = (rep.customerName || '').trim();
        if (!name) return;
        customerHistoryCount[name] = (customerHistoryCount[name] || 0) + 1;
        repaymentsList.push(Object.assign({}, rep, { id: idForRow }));
        const amount = Number(rep.amount || 0);
        if (customersDebtMap[name] !== undefined) {
            customersDebtMap[name] -= amount;
        } else {
            customersDebtMap[name] = -amount;
        }
    };

    reps.forEach(rep => {
        const k = String(rep.id || rep.localId || '');
        if (k && !seenRepIds.has(k)) {
            seenRepIds.add(k);
            recordRepaymentForCustomer(rep, k);
        }
    });

    getPendingItemsByType('repayment', currentQuarry).forEach(rep => {
        const k = String(rep.id || rep.localId || rep._localId || '');
        if (k && !seenRepIds.has(k)) {
            seenRepIds.add(k);
            recordRepaymentForCustomer(rep, k);
        }
    });

    if (repaidContainer) {
        if (repaymentsList.length === 0) {
            repaidContainer.innerHTML = "<p style='color:#666; font-size:13px;'>لا توجد دفعات ديون مسجلة حتى الآن.</p>";
        } else {
            let repHtml = `
                <table class="items-table" style="width:100%; border-collapse: collapse; background:#fff;">
                    <thead>
                        <tr style="background:#eaf2f8;">
                            <th style="padding:8px; border:1px solid #ddd; text-align:right;">اسم الزبون</th>
                            <th style="padding:8px; border:1px solid #ddd; text-align:right;">المبلغ المحصل ($)</th>
                            <th style="padding:8px; border:1px solid #ddd; text-align:right;">التاريخ</th>
                            <th style="padding:8px; border:1px solid #ddd; text-align:center;">إجراء</th>
                        </tr>
                    </thead>
                    <tbody>
            `;
            repaymentsList.slice().reverse().forEach(rep => {
                const pendingTag = rep._isOfflinePending
                    ? ` <span style="background:#f39c12; color:#fff; font-size:10px; padding:1px 6px; border-radius:3px;">بانتظار الإرسال</span>`
                    : '';
                repHtml += `
                    <tr>
                        <td style="padding:8px; border:1px solid #ddd;"><b>${escapeHtml(rep.customerName)}</b>${pendingTag}</td>
                        <td style="padding:8px; border:1px solid #ddd; color:#27ae60; font-weight:bold;">$${Number(rep.amount || 0).toFixed(2)}</td>
                        <td style="padding:8px; border:1px solid #ddd;">${escapeHtml(rep.date)}</td>
                        <td style="padding:8px; border:1px solid #ddd; text-align:center;">
                            <button type="button" onclick="deleteRepayment('${escapeJsArg(rep.id)}')" style="background:#e74c3c; color:white; border:none; padding:3px 8px; border-radius:3px; cursor:pointer;">حذف X</button>
                        </td>
                    </tr>
                `;
            });
            repHtml += `</tbody></table>`;
            repaidContainer.innerHTML = repHtml;
        }
    }

    const approvedCustomers = [];
    const newCustomers = [];
    let approvedTotal = 0;
    let newTotal = 0;
    let totalGeneralDebt = 0;
    const allDebtCustomerNames = [];

    for (const cust in customersDebtMap) {
        const remainingDebt = Number(customersDebtMap[cust] || 0);
        if (remainingDebt <= 0) {
            clearedCustomers = clearedCustomers.filter(c => c !== cust);
            writeJsonStorage(clearedKey, clearedCustomers);
            continue;
        }

        totalGeneralDebt += remainingDebt;
        allDebtCustomerNames.push(cust);

        const itemObj = {
            name: cust,
            remainingDebt,
            entries: customersEntriesMap[cust] || []
        };

        if ((customerHistoryCount[cust] || 0) > 1) {
            approvedCustomers.push(itemObj);
            approvedTotal += remainingDebt;
        } else {
            newCustomers.push(itemObj);
            newTotal += remainingDebt;
        }
    }

    const cardsRowHtml = `
        <div style="display:flex; gap:12px; flex-wrap:wrap; margin-top:10px;">
            <button type="button" id="btnSelectApprovedDebts" onclick="toggleDebtSubTab('approved')" style="flex:1; min-width:230px; padding:14px 18px; border-radius:8px; border:2px solid #27ae60; background:#f4fbf7; color:#1e8449; cursor:pointer; text-align:right; display:flex; justify-content:space-between; align-items:center; transition:all 0.2s;">
                <div>
                    <div style="font-size:15px; font-weight:bold;">✅ الزبائن المعتمدون</div>
                    <div style="font-size:12px; opacity:0.85; margin-top:3px;">أصحاب سجل سابق (${approvedCustomers.length}) — اضغط للعرض</div>
                </div>
                <span style="font-size:15px; font-weight:bold;">$${approvedTotal.toFixed(2)}</span>
            </button>

            <button type="button" id="btnSelectNewDebts" onclick="toggleDebtSubTab('new')" style="flex:1; min-width:230px; padding:14px 18px; border-radius:8px; border:2px solid #2980b9; background:#f2f8fc; color:#1f618d; cursor:pointer; text-align:right; display:flex; justify-content:space-between; align-items:center; transition:all 0.2s;">
                <div>
                    <div style="font-size:15px; font-weight:bold;">🆕 الزبائن الجدد</div>
                    <div style="font-size:12px; opacity:0.85; margin-top:3px;">سحب بالدين لأول مرة (${newCustomers.length}) — اضغط للعرض</div>
                </div>
                <span style="font-size:15px; font-weight:bold;">$${newTotal.toFixed(2)}</span>
            </button>
        </div>
    `;

    const approvedPanelHtml = buildDebtPanelContent(
        'panelApprovedDebts',
        'الزبائن المعتمدون (أصحاب سجل سابق)',
        approvedCustomers,
        clearedCustomers
    );

    const newPanelHtml = buildDebtPanelContent(
        'panelNewDebts',
        'الزبائن الجدد (سحب بالدين لأول مرة)',
        newCustomers,
        clearedCustomers
    );

    debtsContainer.innerHTML = cardsRowHtml + approvedPanelHtml + newPanelHtml;
    updateDebtSubTabUI();

    const totalGeneralDebtsEl = document.getElementById('totalGeneralDebts');
    if (totalGeneralDebtsEl) {
        totalGeneralDebtsEl.innerText = `${totalGeneralDebt.toFixed(2)} $`;
    }

    buildCustomerAutocompleteList(document.getElementById('searchDebtCustomer'), allDebtCustomerNames, () => {
        window.filterDebts();
    });
    buildCustomerAutocompleteList(document.getElementById('repaidCustomerName'), allDebtCustomerNames);
    window.filterDebts();
}

window.filterDebts = function() {
    const searchEl = document.getElementById('searchDebtCustomer');
    const query = searchEl ? searchEl.value.trim().toLowerCase() : '';
    const rows = document.querySelectorAll('#debtsListTable tbody tr[data-customer-name]');

    let matchedInApproved = false;
    let matchedInNew = false;

    rows.forEach(row => {
        const custName = (row.getAttribute('data-customer-name') || '').toLowerCase();
        const isMatch = (!query || custName.includes(query));
        row.style.display = isMatch ? '' : 'none';

        if (query && isMatch) {
            if (row.closest('#panelApprovedDebts')) matchedInApproved = true;
            if (row.closest('#panelNewDebts')) matchedInNew = true;
        }
    });

    if (query) {
        if (matchedInApproved) {
            activeDebtSubTab = 'approved';
            updateDebtSubTabUI();
        } else if (matchedInNew) {
            activeDebtSubTab = 'new';
            updateDebtSubTabUI();
        }
    }
};

window.deleteRepayment = async function(id) {
    if (!id) return;
    if (confirm("هل تريد حذف هذه الدفعة المحصلة نهائياً؟")) {
        await idbDeleteRecord(STORE_REPAYMENTS, id);
        const filteredQueue = getOfflineQueue().filter(q => q.queueId !== id);
        saveOfflineQueue(filteredQueue);
        await Promise.all([loadDebtsTable(), calculateCashflow()]);

        if (navigator.onLine && !String(id).startsWith('rep_')) {
            repaymentsCollection.doc(String(id)).delete().catch(err => logNonPermissionError("خطأ في الحذف: ", err));
        }
    }
};

// ==========================================
// التدفق النقدي (الصندوق)
// ==========================================
async function calculateCashflow() {
    const dateFilterEl = document.getElementById('cashDateFilter');
    const selectedDateStr = (dateFilterEl && dateFilterEl.value)
        ? dateFilterEl.value
        : new Date().toLocaleDateString('en-CA');

    const currentQuarry = getStrictActiveQuarryName();
    let totalCashSales = 0;
    let totalNewDebts = 0;
    let totalRepaidDebts = 0;
    let totalExpenses = 0;

    if (currentQuarry) {
        const seenInv = new Set();
        const seenRep = new Set();
        const seenExp = new Set();

        const [invs, reps, exps] = await Promise.all([
            idbGetAllByQuarry(STORE_INVOICES, currentQuarry),
            idbGetAllByQuarry(STORE_REPAYMENTS, currentQuarry),
            idbGetAllByQuarry(STORE_EXPENSES, currentQuarry)
        ]);

        const addInvoiceToCash = (inv) => {
            if (!belongsToStrictQuarry(inv, currentQuarry)) return;
            if (inv.isoDate === selectedDateStr || inv.date === selectedDateStr) {
                const amount = Number(inv.grandTotal || 0);
                if (inv.paymentStatus === 'دين') {
                    totalNewDebts += amount;
                } else {
                    totalCashSales += amount;
                }
            }
        };

        invs.forEach(inv => {
            const k = String(inv.id || inv.localId || '');
            if (k && !seenInv.has(k)) {
                seenInv.add(k);
                addInvoiceToCash(inv);
            }
        });

        getPendingItemsByType('invoice', currentQuarry).forEach(inv => {
            const k = String(inv.id || inv.localId || inv._localId || '');
            if (k && !seenInv.has(k)) {
                seenInv.add(k);
                addInvoiceToCash(inv);
            }
        });

        const addRepaymentToCash = (rep) => {
            if (!belongsToStrictQuarry(rep, currentQuarry)) return;
            if (rep.date === selectedDateStr || rep.isoDate === selectedDateStr) {
                totalRepaidDebts += Number(rep.amount || 0);
            }
        };

        reps.forEach(rep => {
            const k = String(rep.id || rep.localId || '');
            if (k && !seenRep.has(k)) {
                seenRep.add(k);
                addRepaymentToCash(rep);
            }
        });

        getPendingItemsByType('repayment', currentQuarry).forEach(rep => {
            const k = String(rep.id || rep.localId || rep._localId || '');
            if (k && !seenRep.has(k)) {
                seenRep.add(k);
                addRepaymentToCash(rep);
            }
        });

        const addExpenseToCash = (exp) => {
            if (!belongsToStrictQuarry(exp, currentQuarry)) return;
            if (exp.isoDate === selectedDateStr || exp.date === selectedDateStr) {
                totalExpenses += Number(exp.amount || 0);
            }
        };

        exps.forEach(exp => {
            const k = String(exp.id || exp.localId || '');
            if (k && !seenExp.has(k)) {
                seenExp.add(k);
                addExpenseToCash(exp);
            }
        });

        getPendingItemsByType('expense', currentQuarry).forEach(exp => {
            const k = String(exp.id || exp.localId || exp._localId || '');
            if (k && !seenExp.has(k)) {
                seenExp.add(k);
                addExpenseToCash(exp);
            }
        });
    }

    const cashSalesValEl = document.getElementById('cashSalesVal');
    const cashRepaidValEl = document.getElementById('cashRepaidVal');
    const cashExpensesValEl = document.getElementById('cashExpensesVal');
    const cashNewDebtsValEl = document.getElementById('cashNewDebtsVal');
    const finalCashBalanceEl = document.getElementById('finalCashBalance');

    if (cashSalesValEl) cashSalesValEl.innerText = `$${totalCashSales.toFixed(2)}`;
    if (cashRepaidValEl) cashRepaidValEl.innerText = `$${totalRepaidDebts.toFixed(2)}`;
    if (cashExpensesValEl) cashExpensesValEl.innerText = `$${totalExpenses.toFixed(2)}`;
    if (cashNewDebtsValEl) cashNewDebtsValEl.innerText = `$${totalNewDebts.toFixed(2)}`;

    const netTotal = totalCashSales + totalRepaidDebts - totalExpenses;
    if (finalCashBalanceEl) {
        finalCashBalanceEl.innerText = `$${netTotal.toFixed(2)}`;
    }
}

// ==========================================
// تعديل الفواتير وعرض الأرشيف وحذف الفواتير
// ==========================================
window.openEditInvoiceModal = function(invoiceId) {
    const inv = latestArchiveInvoicesCache.find(item =>
        String(item.id) === String(invoiceId) ||
        String(item.firebaseId) === String(invoiceId) ||
        String(item.localId) === String(invoiceId)
    );
    if (!inv) {
        alert("تعذر العثور على الفاتورة المطلوبة للتعديل.");
        return;
    }

    const itemsList = Array.isArray(inv.items) && inv.items.length > 0
        ? inv.items
        : [{ name: 'مواد عامة', qty: 0, price: 0, total: Number(inv.grandTotal || 0) }];

    const itemsRowsHtml = itemsList.map((it) => {
        const qty = Number(it.qty || 0);
        const price = Number(it.price || 0);
        const lineTotal = (qty * price) || Number(it.total || 0);
        return `
            <tr class="edit-inv-item-row">
                <td style="padding:7px; border:1px solid #ccc;">
                    <input type="text" class="edit-inv-mat-name" value="${escapeHtml(it.name || '')}" style="width:100%; padding:5px; border:1px solid #bbb; border-radius:4px;">
                </td>
                <td style="padding:7px; border:1px solid #ccc;">
                    <input type="number" step="any" min="0" class="edit-inv-mat-qty" value="${qty}" oninput="window.__recalcEditInvoiceModalTotal()" style="width:90px; padding:5px; border:1px solid #bbb; border-radius:4px; text-align:center;">
                </td>
                <td style="padding:7px; border:1px solid #ccc;">
                    <input type="number" step="any" min="0" class="edit-inv-mat-price" value="${price}" oninput="window.__recalcEditInvoiceModalTotal()" style="width:90px; padding:5px; border:1px solid #bbb; border-radius:4px; text-align:center;">
                </td>
                <td style="padding:7px; border:1px solid #ccc; text-align:center; font-weight:bold; color:#2c3e50;" class="edit-inv-mat-total">$${lineTotal.toFixed(2)}</td>
            </tr>
        `;
    }).join('');

    let modal = document.getElementById('editInvoiceModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'editInvoiceModal';
        modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.58); z-index:10001; display:flex; align-items:center; justify-content:center; padding:16px;';
        document.body.appendChild(modal);
    }

    const currentStatus = inv.paymentStatus === 'دين' ? 'دين' : 'نقداً';
    const safeDocId = escapeJsArg(inv.id || inv.firebaseId || inv.localId || '');

    modal.style.display = 'flex';
    modal.innerHTML = `
        <div style="background:#fff; width:100%; max-width:780px; max-height:90vh; overflow:auto; border-radius:8px; padding:18px; box-shadow:0 8px 28px rgba(0,0,0,0.35); direction:rtl;">
            <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #8B5A2B; padding-bottom:10px; margin-bottom:14px;">
                <div>
                    <h3 style="margin:0; color:#2c3e50;">✏️ تعديل فاتورة الأرشيف: <span style="color:#8B5A2B;">${escapeHtml(inv.customerName || '')}</span> <small style="color:#666;">(#${escapeHtml(inv.turnNumber || inv.queueNumber || '')})</small></h3>
                    <small style="color:#666;">يمكنك تعديل الكمية أو السعر أو تحويل الحالة بين نقداً ودين لتحديث الديون والصندوق تلقائياً</small>
                </div>
                <button type="button" onclick="document.getElementById('editInvoiceModal').style.display='none'" style="background:#e74c3c; color:#fff; border:none; padding:5px 11px; border-radius:4px; cursor:pointer; font-size:13px;">إغلاق ✖</button>
            </div>

            <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:10px; margin-bottom:14px;">
                <div>
                    <label style="display:block; font-size:12px; font-weight:bold; margin-bottom:4px;">اسم الزبون:</label>
                    <input type="text" id="editInvCustomerName" value="${escapeHtml(inv.customerName || '')}" style="width:100%; padding:7px; border:1px solid #bbb; border-radius:5px;">
                </div>
                <div>
                    <label style="display:block; font-size:12px; font-weight:bold; margin-bottom:4px;">السائق / السيارة:</label>
                    <input type="text" id="editInvCarNumber" value="${escapeHtml(inv.carNumber || '---')}" style="width:100%; padding:7px; border:1px solid #bbb; border-radius:5px;">
                </div>
                <div>
                    <label style="display:block; font-size:12px; font-weight:bold; margin-bottom:4px;">حالة الدفع:</label>
                    <select id="editInvPaymentStatus" style="width:100%; padding:7px; border:1px solid #8B5A2B; border-radius:5px; font-weight:bold; background:#fffdf7;">
                        <option value="نقداً" ${currentStatus === 'نقداً' ? 'selected' : ''}>نقداً</option>
                        <option value="دين" ${currentStatus === 'دين' ? 'selected' : ''}>دين</option>
                    </select>
                </div>
            </div>

            <div style="overflow-x:auto; margin-bottom:14px;">
                <table style="width:100%; border-collapse:collapse; font-size:13px;">
                    <thead>
                        <tr style="background:#8B5A2B; color:#fff;">
                            <th style="padding:8px; border:1px solid #ccc; text-align:right;">المادة</th>
                            <th style="padding:8px; border:1px solid #ccc; text-align:center;">الكمية (م3)</th>
                            <th style="padding:8px; border:1px solid #ccc; text-align:center;">السعر ($)</th>
                            <th style="padding:8px; border:1px solid #ccc; text-align:center;">الإجمالي ($)</th>
                        </tr>
                    </thead>
                    <tbody id="editInvItemsBody">${itemsRowsHtml}</tbody>
                </table>
            </div>

            <div style="display:flex; justify-content:space-between; align-items:center; background:#f4f6f7; padding:10px 14px; border-radius:6px; margin-bottom:14px;">
                <span style="font-weight:bold; font-size:14px;">الإجمالي الكلي للفاتورة:</span>
                <span id="editInvGrandTotalPreview" style="font-weight:bold; font-size:17px; color:#27ae60;">$${Number(inv.grandTotal || 0).toFixed(2)}</span>
            </div>

            <div style="display:flex; justify-content:flex-end; gap:10px;">
                <button type="button" onclick="document.getElementById('editInvoiceModal').style.display='none'" style="background:#7f8c8d; color:#fff; border:none; padding:8px 16px; border-radius:5px; cursor:pointer; font-size:13px;">إلغاء</button>
                <button type="button" onclick="window.saveEditedInvoice('${safeDocId}')" style="background:#27ae60; color:#fff; border:none; padding:8px 18px; border-radius:5px; cursor:pointer; font-weight:bold; font-size:13px;">💾 حفظ التعديلات</button>
            </div>
        </div>
    `;

    window.__recalcEditInvoiceModalTotal();
};

window.__recalcEditInvoiceModalTotal = function() {
    let sum = 0;
    document.querySelectorAll('#editInvItemsBody tr.edit-inv-item-row').forEach(row => {
        const q = parseFloat(row.querySelector('.edit-inv-mat-qty')?.value) || 0;
        const p = parseFloat(row.querySelector('.edit-inv-mat-price')?.value) || 0;
        const lineTotal = q * p;
        sum += lineTotal;
        const totalCell = row.querySelector('.edit-inv-mat-total');
        if (totalCell) totalCell.innerText = `$${lineTotal.toFixed(2)}`;
    });
    const grandPreview = document.getElementById('editInvGrandTotalPreview');
    if (grandPreview) grandPreview.innerText = `$${sum.toFixed(2)}`;
};

window.saveEditedInvoice = async function(docOrLocalId) {
    const activeQuarry = getStrictActiveQuarryName();
    if (!activeQuarry) {
        alert("يرجى تثبيت اسم المقلع أولاً!");
        return;
    }

    const inv = latestArchiveInvoicesCache.find(item =>
        String(item.id) === String(docOrLocalId) ||
        String(item.firebaseId) === String(docOrLocalId) ||
        String(item.localId) === String(docOrLocalId)
    );
    if (!inv || !belongsToStrictQuarry(inv, activeQuarry)) return;

    const newCustomerName = (document.getElementById('editInvCustomerName')?.value || '').trim();
    const newCarNumber = (document.getElementById('editInvCarNumber')?.value || '---').trim() || '---';
    const newPaymentStatus = document.getElementById('editInvPaymentStatus')?.value === 'دين' ? 'دين' : 'نقداً';

    if (!newCustomerName) {
        alert("يرجى إدخال اسم الزبون!");
        return;
    }

    const updatedItems = [];
    let calculatedGrandTotal = 0;

    document.querySelectorAll('#editInvItemsBody tr.edit-inv-item-row').forEach(row => {
        const matName = (row.querySelector('.edit-inv-mat-name')?.value || 'مادة عامة').trim();
        const qty = parseFloat(row.querySelector('.edit-inv-mat-qty')?.value) || 0;
        const price = parseFloat(row.querySelector('.edit-inv-mat-price')?.value) || 0;
        const lineTotal = qty * price;
        calculatedGrandTotal += lineTotal;
        updatedItems.push({
            name: matName,
            qty,
            price,
            total: lineTotal
        });
    });

    const targetId = String(inv.id || inv.localId || inv.firebaseId);
    const updatedFields = {
        quarryName: activeQuarry,
        customerName: newCustomerName,
        carNumber: newCarNumber,
        paymentStatus: newPaymentStatus,
        items: updatedItems,
        grandTotal: calculatedGrandTotal,
        updatedAt: Date.now()
    };

    const mergedPayload = normalizeInvoiceRecord(Object.assign({}, inv, updatedFields, {
        id: targetId,
        localId: targetId,
        firebaseId: targetId
    }));
    delete mergedPayload._localId;
    delete mergedPayload._isOfflinePending;

    await idbPutRecord(STORE_INVOICES, mergedPayload);

    const queue = getOfflineQueue();
    const idxInQueue = queue.findIndex(q => q.queueId === targetId || (q.payload && q.payload.localId === targetId));
    if (idxInQueue >= 0) {
        queue[idxInQueue].payload = Object.assign({}, queue[idxInQueue].payload, updatedFields);
        saveOfflineQueue(queue);
    }

    if (navigator.onLine) {
        invoicesCollection.doc(targetId).set(mergedPayload, { merge: true }).catch((err) => {
            if (!isPermissionError(err)) {
                console.warn("تم حفظ التعديل في IndexedDB وسيُزامن لاحقاً:", err);
            }
        });
    }

    const modalEl = document.getElementById('editInvoiceModal');
    if (modalEl) modalEl.style.display = 'none';

    alert("تم حفظ تعديل الفاتورة وتحديث الديون والصندوق بنجاح!");
    await refreshAllViews();
};

function renderArchiveTable(invoicesList) {
    const archiveContainer = document.getElementById('fullArchiveList');
    if (!archiveContainer) return;

    const activeQuarry = getStrictActiveQuarryName();
    if (!activeQuarry) {
        archiveContainer.innerHTML = "<p style='padding:12px; color:#666; font-size:13px; text-align:center;'>يرجى تثبيت اسم المقلع أولاً لعرض فواتيره وأرشيفه فقط.</p>";
        return;
    }

    const filteredInvoices = (invoicesList || []).filter(inv => belongsToStrictQuarry(inv, activeQuarry));

    let html = `
        <table class="items-table" style="width: 100%; margin-top: 10px; border-collapse: collapse;">
            <thead>
                <tr style="background: #8B5A2B; color: white;">
                    <th style="padding: 10px; border: 1px solid #ddd; width: 12%;">المقلع</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 8%;">رقم الدور</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 10%;">التاريخ</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 13%;">اسم الزبون</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 9%;">السائق</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 14%;">المواد</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 11%;">الكمية</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 9%;">الإجمالي ($)</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 7%;">حالة الدفع</th>
                    <th style="padding: 10px; border: 1px solid #ddd; width: 7%;">إجراء</th>
                </tr>
            </thead>
            <tbody>
    `;

    filteredInvoices.forEach(inv => {
        let materialsHtml = '---';
        let quantitiesHtml = '---';

        if (inv.items && Array.isArray(inv.items) && inv.items.length > 0) {
            materialsHtml = inv.items
                .map(it => `<div><b>${escapeHtml(it.name || '---')}</b> <span style="color:#666; font-size:11px;">($${Number(it.price || 0)})</span></div>`)
                .join('');
            quantitiesHtml = inv.items
                .map(it => `<div><b>${Number(it.qty || 0)}</b> م3</div>`)
                .join('');
        }

        const safeEditId = escapeJsArg(inv.id || inv.firebaseId || inv.localId || '');

        html += `
            <tr>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;"><b>${escapeHtml(inv.quarryName || 'غير مسمى')}</b></td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;"><b>#${escapeHtml(inv.turnNumber || inv.queueNumber || 1)}</b></td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;">
                    <div>${escapeHtml(inv.date || '---')}</div>
                    <div style="font-size: 11px; color: #555; margin-top: 2px;">${escapeHtml(inv.time || '')}</div>
                </td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;"><b>${escapeHtml(inv.customerName || '---')}</b></td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;">${escapeHtml(inv.carNumber || '---')}</td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;">${materialsHtml}</td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center; color:#2980b9;">${quantitiesHtml}</td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;"><b>$${Number(inv.grandTotal || 0).toFixed(2)}</b></td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center; color:${inv.paymentStatus === 'دين' ? 'red' : 'green'}; font-weight:bold;">${escapeHtml(inv.paymentStatus || '---')}</td>
                <td style="padding: 10px; border: 1px solid #ddd; text-align: center;">
                    <div style="display:flex; gap:5px; justify-content:center; flex-wrap:wrap;">
                        <button type="button" onclick="openEditInvoiceModal('${safeEditId}')" style="background:#2980b9; color:white; border:none; padding:5px 9px; border-radius:4px; cursor:pointer; font-size:12px;">✏️ تعديل</button>
                        <button type="button" class="btn-del" onclick="deleteInvoice('${safeEditId}')" style="background:#c0392b; color:white; border:none; padding:5px 9px; border-radius:4px; cursor:pointer; font-size:12px;">حذف X</button>
                    </div>
                </td>
            </tr>
        `;
    });

    html += `</tbody></table>`;
    archiveContainer.innerHTML = html;
    if (typeof window.openArchiveOnlyView === 'function') {
        window.openArchiveOnlyView();
    }
}

async function loadInvoices() {
    const myQuarryName = getStrictActiveQuarryName();
    if (!myQuarryName) {
        latestArchiveInvoicesCache = [];
        renderArchiveTable([]);
        return;
    }

    const mapByKey = new Map();
    const idbInvoices = await idbGetAllByQuarry(STORE_INVOICES, myQuarryName);

    idbInvoices.forEach(invData => {
        if (!belongsToStrictQuarry(invData, myQuarryName)) return;
        const key = String(invData.id || invData.localId || invData.firestoreDocId || invData.firebaseId || '');
        if (key) {
            mapByKey.set(key, Object.assign({}, invData, { id: key, firebaseId: key }));
        }
    });

    getPendingItemsByType('invoice', myQuarryName).forEach(invData => {
        if (!belongsToStrictQuarry(invData, myQuarryName)) return;
        const key = String(invData.id || invData.localId || invData._localId || '');
        if (key && !mapByKey.has(key)) {
            mapByKey.set(key, Object.assign({}, invData, { id: key, firebaseId: key }));
        }
    });

    const invoicesList = Array.from(mapByKey.values());
    invoicesList.sort((a, b) => {
        const timeA = Number(a.timestamp || 0);
        const timeB = Number(b.timestamp || 0);
        if (timeA !== timeB) return timeA - timeB;
        const numA = Number(a.queueNumber || (a.turnNumber ? String(a.turnNumber).replace(/\D/g, '') : 1));
        const numB = Number(b.queueNumber || (b.turnNumber ? String(b.turnNumber).replace(/\D/g, '') : 1));
        return numA - numB;
    });

    latestArchiveInvoicesCache = invoicesList;
    renderArchiveTable(invoicesList);
}

window.deleteInvoice = async function(firebaseId) {
    if (!firebaseId) return;

    if (confirm("هل أنت متأكد من حذف هذه الفاتورة نهائياً؟")) {
        await idbDeleteRecord(STORE_INVOICES, firebaseId);
        const filteredQueue = getOfflineQueue().filter(q => q.queueId !== firebaseId);
        saveOfflineQueue(filteredQueue);
        await Promise.all([loadInvoices(), loadDebtsTable(), calculateCashflow()]);

        if (navigator.onLine && !String(firebaseId).startsWith('inv_')) {
            invoicesCollection.doc(String(firebaseId)).delete().catch((error) => {
                logNonPermissionError("خطأ في الحذف: ", error);
            });
        }
    }
};

// ==========================================
// المراسلة الفورية
// ==========================================
function renderChatMessagesFromList(msgs) {
    const box = document.getElementById('chatMessages');
    if (!box) return;

    const myQuarry = getStrictActiveQuarryName();
    box.innerHTML = '';

    if (!myQuarry) {
        box.innerHTML = `<p style="color:#777; font-size:13px; text-align:center;">يرجى تثبيت اسم المقلع أولاً لعرض رسائله فقط.</p>`;
        return;
    }

    const relevantMsgs = (msgs || []).filter(m => {
        if (!m || typeof m !== 'object') return false;
        const sender = String(m.sender || '').trim();
        const receiver = String(m.receiver || '').trim();
        const recQuarry = String(m.quarryName || '').trim();
        return (
            sender === myQuarry ||
            receiver === myQuarry ||
            (recQuarry !== '' && recQuarry === myQuarry && (!receiver || receiver === myQuarry))
        );
    });

    if (relevantMsgs.length === 0) {
        box.innerHTML = `<p style="color:#777; font-size:13px; text-align:center;">لا توجد رسائل معروضة حالياً.</p>`;
        return;
    }

    relevantMsgs.forEach(m => {
        const isMine = String(m.sender || '').trim() === myQuarry;
        const safeId = escapeJsArg(m.id || '');
        box.innerHTML += `
            <div class="chat-msg ${isMine ? 'msg-sender' : 'msg-receiver'}">
                <div>
                    <strong>${escapeHtml(m.sender || 'مستخدم')}:</strong> ${escapeHtml(m.text || '')}
                    <span style="font-size:10px; color:#666;">${escapeHtml(m.time || '')}</span>
                </div>
                <button type="button" class="btn-del-msg" onclick="deleteMessage('${safeId}')">حذف</button>
            </div>
        `;
    });

    box.scrollTop = box.scrollHeight;
}

function updateUnreadBadgeFromList(msgs) {
    const myQuarryName = getStrictActiveQuarryName();
    const badge = document.getElementById('msgBadge');
    if (!badge) return;

    if (!myQuarryName) {
        badge.style.display = 'none';
        return;
    }

    const unreadCount = (msgs || []).filter(m =>
        m &&
        String(m.sender || '').trim() === "المشرف العام" &&
        !m.read &&
        String(m.receiver || '').trim() === myQuarryName
    ).length;

    if (unreadCount > 0) {
        badge.innerText = String(unreadCount);
        badge.style.display = 'inline-block';
    } else {
        badge.style.display = 'none';
    }
}

function listenToFirestoreMessages(forceRebind = false) {
    if (!navigator.onLine) return;
    const myQuarry = getStrictActiveQuarryName();

    if (!myQuarry) {
        if (typeof unsubscribeMessagesListener === 'function') {
            unsubscribeMessagesListener();
            unsubscribeMessagesListener = null;
        }
        subscribedMessagesQuarry = null;
        liveMessagesCache = [];
        renderChatMessagesFromList([]);
        updateUnreadBadgeFromList([]);
        return;
    }

    if (!forceRebind && typeof unsubscribeMessagesListener === 'function' && subscribedMessagesQuarry === myQuarry) {
        return;
    }

    if (typeof unsubscribeMessagesListener === 'function') {
        unsubscribeMessagesListener();
    }

    subscribedMessagesQuarry = myQuarry;
    const queryRef = messagesCollection.where('quarryName', '==', myQuarry);

    unsubscribeMessagesListener = queryRef.onSnapshot((snapshot) => {
        const list = [];
        snapshot.forEach(doc => {
            const data = doc.data() || {};
            if (belongsToStrictQuarry(data, myQuarry)) {
                list.push({ id: doc.id, ...data });
            }
        });
        list.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
        liveMessagesCache = list;
        idbBulkPutRecords(STORE_MESSAGES, list);
        renderChatMessagesFromList(liveMessagesCache);
        updateUnreadBadgeFromList(liveMessagesCache);
    }, (err) => {
        if (isPermissionError(err) && typeof unsubscribeMessagesListener === 'function') {
            unsubscribeMessagesListener();
            unsubscribeMessagesListener = null;
        }
        logNonPermissionError("خطأ في الاستماع لرسائل Firestore:", err);
    });
}

window.deleteMessage = async function(id) {
    if (!id) return;
    liveMessagesCache = liveMessagesCache.filter(m => String(m.id) !== String(id));
    await idbDeleteRecord(STORE_MESSAGES, id);
    renderChatMessagesFromList(liveMessagesCache);
    if (navigator.onLine) {
        messagesCollection.doc(String(id)).delete().catch((err) => {
            logNonPermissionError("خطأ في حذف الرسالة:", err);
        });
    }
};

async function loadChatMessages() {
    const myQuarry = getStrictActiveQuarryName();
    if (!myQuarry) {
        liveMessagesCache = [];
        renderChatMessagesFromList([]);
        return;
    }

    if (liveMessagesCache.length === 0) {
        const cached = await idbGetAllByQuarry(STORE_MESSAGES, myQuarry);
        cached.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
        liveMessagesCache = cached;
    }
    renderChatMessagesFromList(liveMessagesCache);
}

// ==========================================
// الإحصاءات والحركة العامة وإعدادات المقلع
// ==========================================
function resetForm() {
    const custEl = document.getElementById('customerName');
    const carEl = document.getElementById('carNumber');
    const itemsBodyEl = document.getElementById('itemsBody');
    const grandTotalEl = document.getElementById('grandTotal');

    if (custEl) custEl.value = '';
    if (carEl) carEl.value = '';
    if (itemsBodyEl) {
        itemsBodyEl.innerHTML = `
            <tr>
                <td>
                    <select class="item-name">
                        <option value="بحص صب">بحص صب</option>
                        <option value="جماش">جماش</option>
                        <option value="خليط">خليط</option>
                        <option value="رمل صب">رمل صب</option>
                        <option value="زرادة عفاس">زرادة عفاس</option>
                        <option value="زرادة كسارة">زرادة كسارة</option>
                        <option value="نحاته ناعمة">نحاته ناعمة</option>
                        <option value="فرازة">فرازة</option>
                        <option value="كرابية">كرابية</option>
                        <option value="كرابية بلوك">كرابية بلوك</option>
                        <option value="مواد أخرى">مواد أخرى</option>
                    </select>
                </td>
                <td><input type="number" class="item-qty" value="" min="0"></td>
                <td><input type="number" class="item-price" value="" min="0"></td>
                <td><input type="text" class="item-total" value="0.00 $" readonly></td>
                <td><button type="button" class="btn-del-row" onclick="removeRow(this)">X</button></td>
            </tr>
        `;
    }
    if (grandTotalEl) grandTotalEl.innerText = '0.00 $';
    attachEventsToRows();
}

async function collectInvoicesForStats(quarryName) {
    const activeQuarry = String(quarryName || '').trim();
    if (!activeQuarry) return [];

    const mapByKey = new Map();
    const idbRows = await idbGetAllByQuarry(STORE_INVOICES, activeQuarry);

    idbRows.forEach(inv => {
        if (!belongsToStrictQuarry(inv, activeQuarry)) return;
        const k = String(inv.id || inv.localId || inv.firestoreDocId || inv.firebaseId || '');
        if (k) mapByKey.set(k, inv);
    });

    getPendingItemsByType('invoice', activeQuarry).forEach(inv => {
        if (!belongsToStrictQuarry(inv, activeQuarry)) return;
        const k = String(inv.id || inv.localId || inv._localId || '');
        if (k && !mapByKey.has(k)) mapByKey.set(k, inv);
    });

    return Array.from(mapByKey.values());
}

async function loadDailyMaterialsStats() {
    const dateFilterEl = document.getElementById('dailyMaterialsDateFilter');
    const dailyBody = document.getElementById('dailyMaterialsStatsBody');
    if (!dailyBody) return;

    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        dailyBody.innerHTML = `<tr><td colspan="3" style="text-align:center; padding:12px; color:#666;">يرجى تثبيت اسم المقلع أولاً</td></tr>`;
        return;
    }

    const selectedDateStr = (dateFilterEl && dateFilterEl.value)
        ? dateFilterEl.value
        : new Date().toLocaleDateString('en-CA');

    const dailyMaterialsMap = {};
    let dayTotalQty = 0;
    let dayTotalMoney = 0;

    const invoices = await collectInvoicesForStats(currentQuarry);
    invoices.forEach(inv => {
        if (!belongsToStrictQuarry(inv, currentQuarry)) return;
        if (inv.isoDate === selectedDateStr || inv.date === selectedDateStr) {
            if (Array.isArray(inv.items)) {
                inv.items.forEach(item => {
                    const name = item.name || 'مادة عامة';
                    const qty = Number(item.qty || 0);
                    const total = Number(item.total || 0);

                    if (!dailyMaterialsMap[name]) dailyMaterialsMap[name] = { qty: 0, total: 0 };
                    dailyMaterialsMap[name].qty += qty;
                    dailyMaterialsMap[name].total += total;

                    dayTotalQty += qty;
                    dayTotalMoney += total;
                });
            }
        }
    });

    let dailyHtml = '';
    for (const mat in dailyMaterialsMap) {
        dailyHtml += `
            <tr>
                <td style="padding:8px; border:1px solid #ddd;"><b>${escapeHtml(mat)}</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#2980b9;"><b>${dailyMaterialsMap[mat].qty.toFixed(2)} م3</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#27ae60;"><b>${dailyMaterialsMap[mat].total.toFixed(2)} $</b></td>
            </tr>
        `;
    }

    if (dailyHtml === '') {
        dailyHtml = `<tr><td colspan="3" style="text-align:center; padding:12px; color:#666;">لا توجد بيانات مبيعات مسجلة لهذا التاريخ</td></tr>`;
    } else {
        dailyHtml += `
            <tr style="background:#eaf2f8; font-weight:bold;">
                <td style="padding:10px; border:1px solid #ddd; text-align:right;">الإجمالي اليومي الكلي:</td>
                <td style="padding:10px; border:1px solid #ddd; color:#c0392b; font-size:15px;">${dayTotalQty.toFixed(2)} م3</td>
                <td style="padding:10px; border:1px solid #ddd; color:#27ae60; font-size:15px;">${dayTotalMoney.toFixed(2)} $</td>
            </tr>
        `;
    }

    dailyBody.innerHTML = dailyHtml;
}

async function loadComprehensiveMaterialsStats() {
    let comprehensiveBody = document.getElementById('comprehensiveMaterialsStatsBody');
    if (!comprehensiveBody) {
        const tables = document.querySelectorAll('table');
        if (tables.length > 0) {
            const compTable = tables[0];
            let tBody = compTable.querySelector('tbody');
            if (!tBody) {
                tBody = document.createElement('tbody');
                tBody.id = 'comprehensiveMaterialsStatsBody';
                compTable.appendChild(tBody);
            }
            comprehensiveBody = tBody;
        }
    }
    if (!comprehensiveBody) return;

    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        comprehensiveBody.innerHTML = `<tr><td colspan="3" style="text-align:center; padding:12px; color:#666;">يرجى تثبيت اسم المقلع أولاً</td></tr>`;
        return;
    }

    const comprehensiveMap = {};
    let totalQtyAll = 0;
    let totalMoneyAll = 0;

    const invoices = await collectInvoicesForStats(currentQuarry);
    invoices.forEach(inv => {
        if (!belongsToStrictQuarry(inv, currentQuarry)) return;
        if (Array.isArray(inv.items)) {
            inv.items.forEach(item => {
                const name = item.name || 'مادة عامة';
                const qty = Number(item.qty || 0);
                const total = Number(item.total || 0);

                if (!comprehensiveMap[name]) comprehensiveMap[name] = { qty: 0, total: 0 };
                comprehensiveMap[name].qty += qty;
                comprehensiveMap[name].total += total;

                totalQtyAll += qty;
                totalMoneyAll += total;
            });
        }
    });

    let compHtml = '';
    for (const mat in comprehensiveMap) {
        compHtml += `
            <tr>
                <td style="padding:8px; border:1px solid #ddd;"><b>${escapeHtml(mat)}</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#2980b9;"><b>${comprehensiveMap[mat].qty.toFixed(2)} م3</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#27ae60;"><b>${comprehensiveMap[mat].total.toFixed(2)} $</b></td>
            </tr>
        `;
    }

    if (compHtml === '') {
        compHtml = `<tr><td colspan="3" style="text-align:center; padding:12px; color:#666;">لا توجد بيانات مبيعات تراكمية مسجلة بعد</td></tr>`;
    } else {
        compHtml += `
            <tr style="background:#eaf2f8; font-weight:bold;">
                <td style="padding:10px; border:1px solid #ddd; text-align:right;">الإجمالي التراكمي الشامل:</td>
                <td style="padding:10px; border:1px solid #ddd; color:#c0392b; font-size:15px;">${totalQtyAll.toFixed(2)} م3</td>
                <td style="padding:10px; border:1px solid #ddd; color:#27ae60; font-size:15px;">${totalMoneyAll.toFixed(2)} $</td>
            </tr>
        `;
    }

    comprehensiveBody.innerHTML = compHtml;
}

async function loadRangeMaterialsStats() {
    const startDateInput = document.getElementById('rangeStartDate')?.value;
    const endDateInput = document.getElementById('rangeEndDate')?.value;
    const rangeBody = document.getElementById('rangeMaterialsStatsBody');
    if (!rangeBody) return;

    const currentQuarry = getStrictActiveQuarryName();
    if (!currentQuarry) {
        alert('يرجى تثبيت اسم المقلع أولاً!');
        return;
    }

    if (!startDateInput || !endDateInput) {
        alert('الرجاء تحديد تاريخ البداية وتاريخ النهاية معاً!');
        return;
    }

    if (startDateInput > endDateInput) {
        alert('تاريخ البداية يجب أن يكون قبل تاريخ النهاية أو مساوياً له!');
        return;
    }

    const rangeMap = {};
    let totalQtyRange = 0;
    let totalMoneyRange = 0;

    const invoices = await collectInvoicesForStats(currentQuarry);
    invoices.forEach(inv => {
        if (!belongsToStrictQuarry(inv, currentQuarry)) return;
        let invDate = inv.isoDate || inv.date || inv.invoiceDate || '';
        if (invDate && typeof invDate.toDate === 'function') {
            invDate = invDate.toDate().toISOString().split('T')[0];
        } else if (invDate && typeof invDate === 'string' && invDate.includes('T')) {
            invDate = invDate.split('T')[0];
        }

        if (invDate && invDate >= startDateInput && invDate <= endDateInput && Array.isArray(inv.items)) {
            inv.items.forEach(item => {
                const name = item.name || 'مادة عامة';
                const qty = Number(item.qty || 0);
                const total = Number(item.total || 0);

                if (!rangeMap[name]) rangeMap[name] = { qty: 0, total: 0 };
                rangeMap[name].qty += qty;
                rangeMap[name].total += total;

                totalQtyRange += qty;
                totalMoneyRange += total;
            });
        }
    });

    let rangeHtml = '';
    for (const mat in rangeMap) {
        rangeHtml += `
            <tr>
                <td style="padding:8px; border:1px solid #ddd;"><b>${escapeHtml(mat)}</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#27ae60;"><b>${rangeMap[mat].qty.toFixed(2)} م3</b></td>
                <td style="padding:8px; border:1px solid #ddd; color:#2980b9;"><b>${rangeMap[mat].total.toFixed(2)} $</b></td>
            </tr>
        `;
    }

    if (rangeHtml === '') {
        rangeHtml = `<tr><td colspan="3" style="text-align:center; padding:12px; color:#e67e22;"><b>لا توجد مبيعات مسجلة في هذه الفترة المحددة (${escapeHtml(startDateInput)} إلى ${escapeHtml(endDateInput)})</b></td></tr>`;
    } else {
        rangeHtml += `
            <tr style="background:#eafaf1; font-weight:bold;">
                <td style="padding:10px; border:1px solid #ddd; text-align:right;">إجمالي الفترة (${escapeHtml(startDateInput)} إلى ${escapeHtml(endDateInput)}):</td>
                <td style="padding:10px; border:1px solid #ddd; color:#27ae60; font-size:15px;">${totalQtyRange.toFixed(2)} م3</td>
                <td style="padding:10px; border:1px solid #ddd; color:#2980b9; font-size:15px;">${totalMoneyRange.toFixed(2)} $</td>
            </tr>
        `;
    }

    rangeBody.innerHTML = rangeHtml;
}

async function loadGeneralMovementStats() {
    const totalEl = document.getElementById('genTotalSalesVal');
    const cashEl = document.getElementById('genCashSalesVal');
    const creditEl = document.getElementById('genCreditSalesVal');
    const collectedDebtsEl = document.getElementById('genCollectedDebtsVal');
    if (!totalEl && !cashEl && !creditEl && !collectedDebtsEl) return;

    const currentQuarry = getStrictActiveQuarryName();
    let totalSales = 0;
    let cashSales = 0;
    let creditSales = 0;
    let collectedDebts = 0;

    if (currentQuarry) {
        const invoices = await collectInvoicesForStats(currentQuarry);
        invoices.forEach(inv => {
            if (!belongsToStrictQuarry(inv, currentQuarry)) return;
            const amount = Number(inv.grandTotal || 0);
            totalSales += amount;
            if (inv.paymentStatus === 'دين') {
                creditSales += amount;
            } else {
                cashSales += amount;
            }
        });

        const seenRepIds = new Set();
        const idbReps = await idbGetAllByQuarry(STORE_REPAYMENTS, currentQuarry);
        idbReps.forEach(rep => {
            if (!belongsToStrictQuarry(rep, currentQuarry)) return;
            const key = String(rep.id || rep.localId || '');
            if (key && !seenRepIds.has(key)) {
                seenRepIds.add(key);
                collectedDebts += Number(rep.amount || 0);
            }
        });

        getPendingItemsByType('repayment', currentQuarry).forEach(rep => {
            if (!belongsToStrictQuarry(rep, currentQuarry)) return;
            const key = String(rep.id || rep.localId || rep._localId || '');
            if (key && !seenRepIds.has(key)) {
                seenRepIds.add(key);
                collectedDebts += Number(rep.amount || 0);
            }
        });
    }

    if (totalEl) totalEl.innerText = `$${totalSales.toFixed(2)}`;
    if (cashEl) cashEl.innerText = `$${cashSales.toFixed(2)}`;
    if (creditEl) creditEl.innerText = `$${creditSales.toFixed(2)}`;
    if (collectedDebtsEl) collectedDebtsEl.innerText = `$${collectedDebts.toFixed(2)}`;
}

async function saveQuarryNameSetting() {
    const nameVal = document.getElementById('quarryName')?.value.trim() || '';
    const addressVal = document.getElementById('quarryAddress')?.value.trim() || '';
    const phoneVal = document.getElementById('quarryPhone')?.value.trim() || '';

    if (nameVal === "") {
        alert("الرجاء كتابة اسم المقلع أولاً!");
        return;
    }

    localStorage.setItem('savedQuarryName', nameVal);
    localStorage.setItem('savedQuarryAddress', addressVal || 'غير محدد');
    localStorage.setItem('savedQuarryPhone', phoneVal || 'غير محدد');

    const quarryDocId = encodeURIComponent(nameVal);
    const quarryProfile = {
        quarryName: nameVal,
        address: addressVal || 'غير محدد',
        phone: phoneVal || 'غير محدد',
        updatedAt: Date.now()
    };

    enqueueOfflineAction('quarry', 'quarries', quarryProfile, 'quarry_' + quarryDocId);
    alert(`تم حفظ وتثبيت هوية (${nameVal}) بنجاح!`);

    if (navigator.onLine) {
        quarriesCollection.doc(quarryDocId).set(quarryProfile, { merge: true }).catch((err) => {
            if (!isPermissionError(err)) {
                console.warn("تم حفظ الهوية محلياً:", err);
            }
        });
    }

    liveMessagesCache = [];
    renderRecentReceipts();
    await refreshAllViews();
    listenToFirestoreMessages(true);
}

// ==========================================
// التهيئة الموحدة عند تحميل الصفحة
// ==========================================
document.addEventListener("DOMContentLoaded", async () => {
    await openQuarryIDB().catch(() => {});

    const savedName = localStorage.getItem('savedQuarryName');
    const savedAddress = localStorage.getItem('savedQuarryAddress');
    const savedPhone = localStorage.getItem('savedQuarryPhone');

    if (savedName && document.getElementById('quarryName')) document.getElementById('quarryName').value = savedName;
    if (savedAddress && document.getElementById('quarryAddress')) document.getElementById('quarryAddress').value = savedAddress;
    if (savedPhone && document.getElementById('quarryPhone')) document.getElementById('quarryPhone').value = savedPhone;

    const repaidDateEl = document.getElementById('repaidDate');
    if (repaidDateEl) {
        repaidDateEl.value = new Date().toLocaleDateString('en-CA');
    }

    const cashDateFilter = document.getElementById('cashDateFilter');
    if (cashDateFilter) {
        cashDateFilter.addEventListener('change', calculateCashflow);
    }

    const btnSaveRepayment = document.getElementById('btnSaveRepayment');
    if (btnSaveRepayment) {
        btnSaveRepayment.addEventListener('click', async function() {
            const activeQuarry = getStrictActiveQuarryName();
            if (!activeQuarry) {
                alert("يرجى تثبيت اسم المقلع أولاً قبل تسجيل دفعات الدين!");
                return;
            }

            const customerNameInput = document.getElementById('repaidCustomerName');
            const amountInput = document.getElementById('repaidAmount');
            const dateInputEl = document.getElementById('repaidDate');

            const customerName = customerNameInput ? customerNameInput.value.trim() : '';
            const amount = amountInput ? parseFloat(amountInput.value) || 0 : 0;
            const dateInput = dateInputEl ? dateInputEl.value : '';
            const todayIso = new Date().toLocaleDateString('en-CA');

            if (!customerName || amount <= 0) {
                alert("يرجى إدخال اسم الزبون والمبلغ المحصل بشكل صحيح!");
                return;
            }

            const currentQuarry = activeQuarry;
            const localRepId = 'rep_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

            const repaymentData = normalizeRepaymentRecord({
                id: localRepId,
                localId: localRepId,
                customerName,
                amount,
                date: dateInput || todayIso,
                isoDate: dateInput || todayIso,
                timestamp: Date.now(),
                quarryName: currentQuarry
            });

            await idbPutRecord(STORE_REPAYMENTS, repaymentData);
            enqueueOfflineAction('repayment', 'repayments', repaymentData, localRepId);

            if (customerNameInput) customerNameInput.value = '';
            if (amountInput) amountInput.value = '';
            if (dateInputEl) dateInputEl.value = new Date().toLocaleDateString('en-CA');

            await Promise.all([loadDebtsTable(), calculateCashflow(), loadGeneralMovementStats()]);
            alert("تم تسجيل دفعة الدين وخصمها من الحساب وتحديث الصندوق بنجاح!");

            if (navigator.onLine) {
                repaymentsCollection.doc(localRepId).set(repaymentData, { merge: true })
                    .then(() => {
                        const updatedQueue = getOfflineQueue().filter(q => q.queueId !== localRepId);
                        saveOfflineQueue(updatedQueue);
                    })
                    .catch((error) => {
                        if (!isPermissionError(error)) {
                            console.warn("الدفعة محفوظة في IndexedDB وستُزامن لاحقاً:", error);
                        }
                    });
            }
        });
    }

    const sendMsgBtnEl = document.getElementById('btnSendMsg');
    if (sendMsgBtnEl) {
        const clonedBtn = sendMsgBtnEl.cloneNode(true);
        sendMsgBtnEl.parentNode.replaceChild(clonedBtn, sendMsgBtnEl);

        clonedBtn.addEventListener('click', async function() {
            const quarry = getStrictActiveQuarryName();
            if (!quarry) {
                alert("يرجى تثبيت اسم المقلع أولاً قبل إرسال الرسائل!");
                return;
            }

            const msgInputEl = document.getElementById('msgInput');
            const text = msgInputEl ? msgInputEl.value.trim() : '';
            if (!text) return;

            const msgId = 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
            const newMsg = {
                id: msgId,
                sender: quarry,
                receiver: "المشرف العام",
                quarryName: quarry,
                text,
                read: false,
                time: new Date().toLocaleTimeString('ar-SY', { hour: '2-digit', minute: '2-digit' }),
                timestamp: Date.now()
            };

            liveMessagesCache.push(newMsg);
            await idbPutRecord(STORE_MESSAGES, newMsg);
            renderChatMessagesFromList(liveMessagesCache);
            if (msgInputEl) msgInputEl.value = '';

            if (navigator.onLine) {
                messagesCollection.doc(msgId).set(newMsg).catch((err) => {
                    logNonPermissionError("فشل إرسال الرسالة إلى Firestore:", err);
                });
            }
        });
    }

    attachEventsToRows();
    renderRecentReceipts();
    updateOfflineSyncIndicator();
    await refreshAllViews();
    listenToFirestoreMessages();
    if (navigator.onLine) {
        syncOfflineQueueToFirestore(false);
    }
});

// إخفاء شارة المزامنة والنوافذ المنبثقة فقط أثناء الطباعة لمنع سحب ورق إضافي
(function addPrintFixStyle() {
    if (document.getElementById('thermalReceiptPrintFixStyle')) return;
    const style = document.createElement('style');
    style.id = 'thermalReceiptPrintFixStyle';
    style.textContent = `
        @media print {
            #offlineSyncBadge,
            #customerLedgerModal,
            #editInvoiceModal {
                display: none !important;
                visibility: hidden !important;
            }
        }
    `;
    document.head.appendChild(style);
})();

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
            console.error('فشل تسجيل Service Worker:', err);
        });
    });
}
