// Firebase Authentication + append-only Cloud Sync for Sri Venkata Lakshmi Finance.
// Normal users can create new loans, payments and expenses. Existing records are immutable to them.
// Admin changes are recorded as audit events rather than silently overwriting history.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, sendPasswordResetEmail, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore, doc, getDoc, collection, getDocs, setDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyCbo8mV96na1kJiPxbVNYMkbl7hCLnDdWc",
  authDomain: "sri-venkata-lakshmi-finance.firebaseapp.com",
  projectId: "sri-venkata-lakshmi-finance",
  storageBucket: "sri-venkata-lakshmi-finance.firebasestorage.app",
  messagingSenderId: "672987903057",
  appId: "1:672987903057:web:98f48e623ccb0929287470"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const eventsRef = collection(db, "appEvents");
const clone = (value) => JSON.parse(JSON.stringify(value ?? null));
const emptyState = () => ({ lang: "en", overdueDailyRate: 10, areas: [], loans: [], openingBalances: {}, expenses: [], accountsManualAdjustments: {} });
let baseline = emptyState();
let cloudReady = false;
let syncQueue = Promise.resolve();
let authStateVersion = 0;

function showFirebaseDiagnostics(details) {
  // Keep diagnostics out of the customer-facing UI; they obstruct forms on mobile.
  document.getElementById("svl-firebase-diagnostics")?.remove();
  console.info("[SVL Firebase Diagnostics]", details);
}

function notify(message) {
  const toast = document.getElementById("toast");
  if (toast) {
    toast.textContent = message;
    toast.classList.remove("hidden");
    clearTimeout(notify.timer);
    notify.timer = setTimeout(() => toast.classList.add("hidden"), 2800);
  } else {
    console.info("[SVL Finance]", message);
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stable(value[key]);
      return out;
    }, {});
  }
  return value;
}
function same(a, b) {
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}
function loanBase(loan) {
  const copy = clone(loan);
  delete copy.payments;
  delete copy.paid;
  delete copy.status;
  return copy;
}
function recalcLoan(loan) {
  loan.payments = Array.isArray(loan.payments) ? loan.payments : [];
  loan.paid = loan.payments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  loan.status = loan.paid >= (Number(loan.totalPayable) || 0) ? "closed" : "active";
}
function applyEvent(state, event) {
  const { type, recordId, payload = {} } = event;
  if (type === "loan.created") {
    if (!state.loans.some((loan) => loan.id === recordId)) {
      state.loans.push({ ...clone(payload), id: recordId, payments: [], paid: 0, status: "active" });
    }
  } else if (type === "loan.updated") {
    const index = state.loans.findIndex((loan) => loan.id === recordId);
    if (index >= 0) {
      const payments = state.loans[index].payments || [];
      state.loans[index] = { ...clone(payload), id: recordId, payments };
      recalcLoan(state.loans[index]);
    }
  } else if (type === "loan.deleted") {
    state.loans = state.loans.filter((loan) => loan.id !== recordId);
  } else if (type.startsWith("payment.")) {
    const loan = state.loans.find((item) => item.id === payload.loanId);
    if (!loan) return;
    loan.payments = loan.payments || [];
    if (type === "payment.deleted") {
      loan.payments = loan.payments.filter((payment) => payment.id !== recordId);
    } else {
      const payment = { ...clone(payload.payment), id: recordId };
      const index = loan.payments.findIndex((item) => item.id === recordId);
      if (index >= 0) loan.payments[index] = payment;
      else loan.payments.push(payment);
    }
    recalcLoan(loan);
  } else if (type === "expense.created" || type === "expense.updated") {
    const index = state.expenses.findIndex((item) => item.id === recordId);
    if (index >= 0) state.expenses[index] = { ...clone(payload), id: recordId };
    else state.expenses.push({ ...clone(payload), id: recordId });
  } else if (type === "expense.deleted") {
    state.expenses = state.expenses.filter((item) => item.id !== recordId);
  } else if (type === "openingBalance.created" || type === "openingBalance.updated") {
    state.openingBalances[payload.date || recordId] = Number(payload.amount) || 0;
  } else if (type === "openingBalance.deleted") {
    delete state.openingBalances[recordId];
  } else if (type === "settings.updated") {
    if (payload.overdueDailyRate !== undefined) state.overdueDailyRate = Number(payload.overdueDailyRate) || 0;
    if (Array.isArray(payload.areas)) state.areas = clone(payload.areas);
    if (payload.accountsManualAdjustments && typeof payload.accountsManualAdjustments === "object") state.accountsManualAdjustments = clone(payload.accountsManualAdjustments);
  }
}

async function readCloudState() {
  const snapshot = await getDocs(eventsRef);
  const events = snapshot.docs.map((item) => ({ id: item.id, ...item.data() }));
  events.sort((a, b) => {
    const at = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
    const bt = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
    return at - bt || a.id.localeCompare(b.id);
  });
  const state = emptyState();
  for (const event of events) applyEvent(state, event);
  return {
    state,
    eventCount: events.length,
    migrationComplete: events.some((event) => event.type === "migration.complete")
  };
}

async function appendEvent(type, recordId, payload) {
  const eventData = {
    type,
    recordId: String(recordId),
    payload: clone(payload),
    createdBy: auth.currentUser.uid,
    createdAt: serverTimestamp()
  };

  // Allocate a fresh event ID and verify it is unused before writing.
  // This avoids a create-only ALREADY_EXISTS failure without overwriting
  // any existing event or changing the append-only event history.
  for (let attempt = 0; attempt < 5; attempt++) {
    const eventRef = doc(eventsRef);
    const existing = await getDoc(eventRef);
    if (existing.exists()) continue;
    await setDoc(eventRef, eventData);
    return eventRef.id;
  }
  throw new Error("Could not allocate a unique Cloud event ID after 5 attempts.");
}

async function seedLocalData(local) {
  // Keep parent records before their payment events so replay is deterministic.
  for (const loan of local.loans || []) {
    await appendEvent("loan.created", loan.id, loanBase(loan));
    for (const payment of loan.payments || []) {
      await appendEvent("payment.created", payment.id, {
        loanId: loan.id,
        payment: clone(payment)
      });
    }
  }
  for (const expense of local.expenses || []) {
    await appendEvent("expense.created", expense.id, clone(expense));
  }
  for (const [date, amount] of Object.entries(local.openingBalances || {})) {
    await appendEvent("openingBalance.created", date, { date, amount });
  }
  await appendEvent("settings.updated", "app", {
    overdueDailyRate: Number(local.overdueDailyRate) || 10,
    areas: Array.isArray(local.areas) ? local.areas : [],
    accountsManualAdjustments: local.accountsManualAdjustments && typeof local.accountsManualAdjustments === "object" ? clone(local.accountsManualAdjustments) : {}
  });
}

function buildEvents(previous, current, isAdmin) {
  const output = [];
  const oldLoans = new Map((previous.loans || []).map((item) => [item.id, item]));
  const newLoans = new Map((current.loans || []).map((item) => [item.id, item]));

  for (const [id, loan] of newLoans) {
    const old = oldLoans.get(id);
    if (!old) {
      output.push(["loan.created", id, loanBase(loan)]);
    } else if (!same(loanBase(old), loanBase(loan))) {
      if (!isAdmin) throw new Error("సాధారణ User పాత Customer వివరాలు మార్చలేరు.");
      output.push(["loan.updated", id, loanBase(loan)]);
    }
    const oldPayments = new Map((old?.payments || []).map((item) => [item.id, item]));
    const newPayments = new Map((loan.payments || []).map((item) => [item.id, item]));
    for (const [paymentId, payment] of newPayments) {
      const oldPayment = oldPayments.get(paymentId);
      if (!oldPayment) {
        output.push(["payment.created", paymentId, { loanId: id, payment: clone(payment) }]);
      } else if (!same(oldPayment, payment)) {
        if (!isAdmin) throw new Error("సాధారణ User పాత Collection మార్చలేరు.");
        output.push(["payment.updated", paymentId, { loanId: id, payment: clone(payment) }]);
      }
    }
    for (const [paymentId] of oldPayments) {
      if (!newPayments.has(paymentId)) {
        if (!isAdmin) throw new Error("సాధారణ User పాత Collection తొలగించలేరు.");
        output.push(["payment.deleted", paymentId, { loanId: id }]);
      }
    }
  }
  for (const [id] of oldLoans) {
    if (!newLoans.has(id)) {
      if (!isAdmin) throw new Error("సాధారణ User పాత Customer Entry తొలగించలేరు.");
      output.push(["loan.deleted", id, {}]);
    }
  }

  const oldExpenses = new Map((previous.expenses || []).map((item) => [item.id, item]));
  const newExpenses = new Map((current.expenses || []).map((item) => [item.id, item]));
  for (const [id, item] of newExpenses) {
    const old = oldExpenses.get(id);
    if (!old) output.push(["expense.created", id, clone(item)]);
    else if (!same(old, item)) {
      if (!isAdmin) throw new Error("సాధారణ User పాత ఖర్చు వివరాలు మార్చలేరు.");
      output.push(["expense.updated", id, clone(item)]);
    }
  }
  for (const [id] of oldExpenses) {
    if (!newExpenses.has(id)) {
      if (!isAdmin) throw new Error("సాధారణ User పాత ఖర్చు తొలగించలేరు.");
      output.push(["expense.deleted", id, {}]);
    }
  }

  const oldBalances = previous.openingBalances || {};
  const newBalances = current.openingBalances || {};
  for (const [date, amount] of Object.entries(newBalances)) {
    if (!(date in oldBalances)) output.push(["openingBalance.created", date, { date, amount }]);
    else if (Number(oldBalances[date]) !== Number(amount)) {
      if (!isAdmin) throw new Error("సాధారణ User ఇప్పటికే ఉన్న Opening Balance మార్చలేరు.");
      output.push(["openingBalance.updated", date, { date, amount }]);
    }
  }
  for (const date of Object.keys(oldBalances)) {
    if (!(date in newBalances)) {
      if (!isAdmin) throw new Error("సాధారణ User Opening Balance తొలగించలేరు.");
      output.push(["openingBalance.deleted", date, {}]);
    }
  }

  const rateChanged = Number(previous.overdueDailyRate) !== Number(current.overdueDailyRate);
  const areasChanged = !same(previous.areas || [], current.areas || []);
  const accountsAdjustmentsChanged = !same(previous.accountsManualAdjustments || {}, current.accountsManualAdjustments || {});
  if (rateChanged || areasChanged || accountsAdjustmentsChanged) {
    if (!isAdmin) throw new Error("Area names / Overdue Rate / Weekly Accounts manual totals ను Admin మాత్రమే మార్చగలరు.");
    output.push(["settings.updated", "app", { overdueDailyRate: Number(current.overdueDailyRate) || 0, areas: clone(current.areas || []), accountsManualAdjustments: clone(current.accountsManualAdjustments || {}) }]);
  }
  return output;
}

async function syncSnapshot(snapshot) {
  if (!cloudReady || !auth.currentUser) return;
  const events = buildEvents(baseline, snapshot, window.SVL_FIREBASE.isAdmin);
  // Write in order: a new loan must exist in the event stream before its payments.
  for (const [type, id, payload] of events) {
    await appendEvent(type, id, payload);
  }
  baseline = clone(snapshot);
  applyRoleRestrictions();
  if (events.length) notify("Cloud sync complete ✓");
}

async function initializeCloud(user, stateVersion) {
  const isCurrentSession = () => stateVersion === authStateVersion && auth.currentUser?.uid === user.uid;
  const appBridge = window.SVL_APP;
  if (!appBridge) throw new Error("App bridge not ready. Please reload the app.");
  cloudReady = false;
  const local = appBridge.getState();
  const hadLocalData = appBridge.hasSavedLocalData();
  const cloud = await readCloudState();
  if (!isCurrentSession()) return;
  showFirebaseDiagnostics([
    "UID suffix: " + String(user.uid || "").slice(-6),
    "Admin flag: " + Boolean(window.SVL_FIREBASE.isAdmin),
    "Admin document: checked",
    "Cloud events: " + cloud.eventCount,
    "Migration complete: " + cloud.migrationComplete,
    "Local saved data: " + hadLocalData
  ].join("\\n"));

  if (!cloud.migrationComplete) {
    if (!window.SVL_FIREBASE.isAdmin) {
      if (hadLocalData) {
        try {
          localStorage.setItem("svl_finance_user_local_backup", JSON.stringify(local));
        } catch (_) {}
      }
      baseline = clone(emptyState());
      cloudReady = false;
      showFirebaseDiagnostics("STATUS: BLOCKED\\nAdmin document was not recognized as admin.\\nUID suffix: " + String(user.uid || "").slice(-6) + "\\nAdmin flag: false\\nCloud events: " + cloud.eventCount);
      notify("Admin account not recognized. Cloud migration has not started.");
      return;
    }
    // The marker makes first-time migration recoverable if the connection drops midway.
    if (hadLocalData) await seedLocalData(local);
    if (!isCurrentSession()) return;
    await appendEvent("migration.complete", "initial", { version: 1 });
    if (!isCurrentSession()) return;
    const initialized = await readCloudState();
    if (!isCurrentSession()) return;
    baseline = clone(initialized.state);
    appBridge.applyRemoteState(initialized.state);
  } else {
    const cloudHasBusinessData = cloud.state.loans.length > 0
      || cloud.state.expenses.length > 0
      || (cloud.state.areas || []).length > 0
      || Object.keys(cloud.state.openingBalances || {}).length > 0;
    const localHasBusinessData = (local.loans || []).length > 0
      || (local.expenses || []).length > 0
      || (local.areas || []).length > 0
      || Object.keys(local.openingBalances || {}).length > 0;

    // If an empty APK/browser initialized the marker first, allow the Admin's
    // original browser data to be imported later, but only while cloud is still empty.
    if (window.SVL_FIREBASE.isAdmin && hadLocalData && localHasBusinessData && !cloudHasBusinessData) {
      await seedLocalData(local);
      if (!isCurrentSession()) return;
      const imported = await readCloudState();
      if (!isCurrentSession()) return;
      baseline = clone(imported.state);
      appBridge.applyRemoteState(imported.state);
    } else {
      if (hadLocalData) {
        try {
          localStorage.setItem("svl_finance_pre_cloud_sync_backup", JSON.stringify(local));
        } catch (_) {}
      }
      baseline = clone(cloud.state);
      appBridge.applyRemoteState(cloud.state);
    }
  }
  if (!isCurrentSession()) return;
  cloudReady = true;
  showFirebaseDiagnostics("STATUS: CONNECTED\\nAdmin flag: " + Boolean(window.SVL_FIREBASE.isAdmin) + "\\nCloud sync ready: " + cloudReady);
  document.body.dataset.svlRole = window.SVL_FIREBASE.isAdmin ? "admin" : "user";
  applyRoleRestrictions();
  notify(window.SVL_FIREBASE.isAdmin ? "Admin login • Cloud connected ✓" : "User login • Cloud connected ✓");
}

function applyRoleRestrictions() {
  const isAdmin = Boolean(window.SVL_FIREBASE?.isAdmin);
  document.getElementById("dayend-date-picker")?.removeEventListener("change", applyRoleRestrictions);
  document.getElementById("dayend-date-picker")?.addEventListener("change", applyRoleRestrictions);
  document.body.dataset.svlRole = isAdmin ? "admin" : "user";
  let style = document.getElementById("svl-role-style");
  if (!style) {
    style = document.createElement("style");
    style.id = "svl-role-style";
    style.textContent = `
      body[data-svl-role="user"] #det-edit-btn,
      body[data-svl-role="user"] #det-delete-btn,
      body[data-svl-role="user"] .edit-pay-btn,
      body[data-svl-role="user"] .del-pay-btn,
      body[data-svl-role="user"] .del-exp-btn,
      body[data-svl-role="user"] #reset-sample-btn,
      body[data-svl-role="user"] #restore-text-btn,
      body[data-svl-role="user"] #paste-json-input { display:none !important; }
    `;
    document.head.appendChild(style);
  }
  const importInput = document.getElementById("import-json-input");
  if (importInput?.closest("label")) importInput.closest("label").style.display = isAdmin ? "" : "none";
  const rate = document.getElementById("overdue-rate-input");
  if (rate) rate.disabled = !isAdmin;
  const date = document.getElementById("dayend-date-picker")?.value;
  const opening = document.getElementById("de-opening-input");
  if (opening) {
    const exists = date && Object.prototype.hasOwnProperty.call(window.SVL_APP?.getState()?.openingBalances || {}, date);
    opening.disabled = !isAdmin && Boolean(exists);
  }
}

function ensureLoginModal() {
  if (document.getElementById("svl-auth-overlay")) return;
  const overlay = document.createElement("div");
  overlay.id = "svl-auth-overlay";
  overlay.className = "fixed inset-0 z-50 flex items-center justify-center bg-slate-900/90 backdrop-blur-sm p-4";
  overlay.innerHTML = `
    <div class="bg-white w-full max-w-sm rounded-2xl p-6 shadow-2xl border border-slate-200">
      <h2 class="text-xl font-extrabold text-slate-900 text-center">Sri Venkata Lakshmi</h2>
      <p class="text-xs text-slate-500 text-center mt-1 mb-5">Finance App Login (Cloud Sync)</p>
      <form id="svl-login-form" class="space-y-3">
        <div><label class="block text-xs font-semibold text-slate-600 mb-1">Email</label>
          <input id="svl-login-email" type="email" required placeholder="name@gmail.com" class="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl" /></div>
        <div><label class="block text-xs font-semibold text-slate-600 mb-1">Password</label>
          <input id="svl-login-password" type="password" required placeholder="••••••••" class="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl" /></div>
        <div class="text-right"><button id="svl-reset-password" type="button" class="text-xs font-semibold text-teal-700 hover:underline">Forgot Password? / Reset Password</button></div>
        <p id="svl-login-error" class="text-xs text-rose-600 hidden"></p>
        <button id="svl-login-btn" type="submit" class="w-full py-2.5 rounded-xl bg-teal-700 text-white font-bold text-sm">Login</button>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  document.getElementById("svl-reset-password").addEventListener("click", async () => {
    const emailInput = document.getElementById("svl-login-email");
    const errorBox = document.getElementById("svl-login-error");
    const email = emailInput.value.trim();
    errorBox.classList.add("hidden");
    if (!email) {
      errorBox.textContent = "Enter your registered email address first.";
      errorBox.classList.remove("hidden");
      emailInput.focus();
      return;
    }
    const resetButton = document.getElementById("svl-reset-password");
    resetButton.disabled = true;
    resetButton.textContent = "Sending reset link…";
    try {
      await sendPasswordResetEmail(auth, email);
      errorBox.textContent = "If this email is registered, a password reset link has been sent. Check your inbox and spam folder.";
      errorBox.classList.remove("hidden");
      errorBox.classList.remove("text-rose-600");
      errorBox.classList.add("text-emerald-700");
    } catch (error) {
      errorBox.textContent = error.code === "auth/invalid-email"
        ? "Please enter a valid email address."
        : "Could not send the reset email. Check Firebase Authentication email settings and try again.";
      errorBox.classList.remove("hidden");
      errorBox.classList.remove("text-emerald-700");
      errorBox.classList.add("text-rose-600");
    } finally {
      resetButton.disabled = false;
      resetButton.textContent = "Forgot Password? / Reset Password";
    }
  });
  document.getElementById("svl-login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = document.getElementById("svl-login-btn");
    const errorBox = document.getElementById("svl-login-error");
    button.disabled = true;
    button.textContent = "Checking…";
    errorBox.classList.add("hidden");
    try {
      await signInWithEmailAndPassword(
        auth,
        document.getElementById("svl-login-email").value.trim(),
        document.getElementById("svl-login-password").value
      );
    } catch (error) {
      errorBox.textContent = "Login failed. Check email/password and Firebase Authentication settings.";
      errorBox.classList.remove("hidden");
    } finally {
      button.disabled = false;
      button.textContent = "Login";
    }
  });
}

window.SVL_FIREBASE = {
  user: null,
  isAdmin: false,
  async logout() {
    // Sign out immediately; a stalled background sync must never trap the user in the app.
    cloudReady = false;
    await signOut(auth);
  },
  queueSync() {
    if (!cloudReady) return syncQueue;
    const snapshot = window.SVL_APP.getState();
    syncQueue = syncQueue.then(() => syncSnapshot(snapshot)).catch(async (error) => {
      console.error("SVL cloud sync failed:", error);
      notify(error.message || "Cloud sync failed. Check Firestore Rules and connection.");
      if (baseline && window.SVL_APP) window.SVL_APP.applyRemoteState(baseline);
    });
    return syncQueue;
  },
  async reloadCloud() {
    const { state } = await readCloudState();
    baseline = clone(state);
    window.SVL_APP.applyRemoteState(state);
  }
};

// Bind directly to the native APK/WebView header button.
function bindLogoutButton() {
  const button = document.getElementById("svl-logout-btn");
  if (!button || button.dataset.logoutBound === "true") return;
  button.dataset.logoutBound = "true";
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!auth.currentUser) return;
    button.disabled = true;
    button.textContent = "Signing out…";
    cloudReady = false;
    window.SVL_FIREBASE.user = null;
    window.SVL_FIREBASE.isAdmin = false;
    delete document.body.dataset.svlRole;
    const overlay = document.getElementById("svl-auth-overlay");
    if (overlay) overlay.classList.remove("hidden");
    showFirebaseDiagnostics("STATUS: SIGNING OUT");
    try {
      await signOut(auth);
      button.textContent = "Logout";
      button.disabled = false;
    } catch (error) {
      console.error("SVL logout failed:", error);
      notify("Logout failed: " + (error?.code || error?.message || "Please try again."));
      button.disabled = false;
      button.textContent = "Logout";
    }
  });
}
bindLogoutButton();

onAuthStateChanged(auth, async (user) => {
  const stateVersion = ++authStateVersion;
  ensureLoginModal();
  const overlay = document.getElementById("svl-auth-overlay");
  if (!user) {
    cloudReady = false;
    window.SVL_FIREBASE.user = null;
    window.SVL_FIREBASE.isAdmin = false;
    delete document.body.dataset.svlRole;
    overlay.classList.remove("hidden");
    window.dispatchEvent(new CustomEvent("svl:app-ready"));
    return;
  }
  window.SVL_FIREBASE.user = user;
  try {
    const adminDoc = await getDoc(doc(db, "admins", user.uid));
    if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;
    const adminRole = adminDoc.exists() ? adminDoc.data().role : null;
    window.SVL_FIREBASE.isAdmin = adminDoc.exists() && adminRole === "admin";
    showFirebaseDiagnostics([
      "AUTH: signed in",
      "UID suffix: " + String(user.uid || "").slice(-6),
      "Admin document exists: " + adminDoc.exists(),
      "Admin role value: " + String(adminRole),
      "Admin flag: " + Boolean(window.SVL_FIREBASE.isAdmin)
    ].join("\\n"));
    await initializeCloud(user, stateVersion);
    if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;
    overlay.classList.add("hidden");
    window.dispatchEvent(new CustomEvent("svl:cloud-ready"));
    window.dispatchEvent(new CustomEvent("svl:app-ready"));
  } catch (error) {
    console.error("SVL Firebase initialization failed:", error);
    showFirebaseDiagnostics("STATUS: INITIALIZATION FAILED\\n" + String(error?.code || "no error code") + "\\n" + String(error?.message || error));
    const errorBox = document.getElementById("svl-login-error");
    if (errorBox) {
      errorBox.textContent = "Cloud connection failed. Firestore Security Rules may not be published or Admin UID may not match. Contact the app Admin.";
      errorBox.classList.remove("hidden");
    }
    overlay.classList.remove("hidden");
    window.dispatchEvent(new CustomEvent("svl:app-ready"));
  }
});
