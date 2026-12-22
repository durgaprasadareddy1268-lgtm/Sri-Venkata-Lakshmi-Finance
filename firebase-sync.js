// Firebase Cloud Sync & Auth for Sri Venkata Lakshmi Finance
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  collection,
  getDocs,
  serverTimestamp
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

window.SVL_FIREBASE = {
  user: null,
  isAdmin: false,

  async login(email, password) {
    const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
    return cred.user;
  },

  async logout() {
    await signOut(auth);
  },

  async checkAdmin(uid) {
    try {
      const snap = await getDoc(doc(db, "admins", uid));
      return snap.exists();
    } catch (e) {
      return false;
    }
  },

  async pullSettings() {
    const snap = await getDoc(doc(db, "settings", "app"));
    return snap.exists() ? snap.data() : null;
  },

  async pushSettings(settingsData) {
    if (!this.isAdmin) throw new Error("Only admin can update settings.");
    await setDoc(doc(db, "settings", "app"), {
      ...settingsData,
      updatedBy: this.user.uid,
      updatedAt: serverTimestamp()
    }, { merge: true });
  },

  async addLoan(loanId, loanData) {
    if (!this.user) throw new Error("Please login first.");
    await setDoc(doc(db, "loans", String(loanId)), {
      ...loanData,
      createdBy: this.user.uid,
      createdAt: serverTimestamp()
    });
  },

  async addExpense(expenseId, expenseData) {
    if (!this.user) throw new Error("Please login first.");
    await setDoc(doc(db, "expenses", String(expenseId)), {
      ...expenseData,
      createdBy: this.user.uid,
      createdAt: serverTimestamp()
    });
  },

  async pullAllLoans() {
    const qs = await getDocs(collection(db, "loans"));
    return qs.docs.map(d => ({ id: d.id, ...d.data() }));
  },

  async pullAllExpenses() {
    const qs = await getDocs(collection(db, "expenses"));
    return qs.docs.map(d => ({ id: d.id, ...d.data() }));
  }
};

// Create Login Overlay UI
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
        <div>
          <label class="block text-xs font-semibold text-slate-600 mb-1">Email</label>
          <input id="svl-login-email" type="email" required placeholder="name@gmail.com"
            class="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600" />
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-600 mb-1">Password</label>
          <input id="svl-login-password" type="password" required placeholder="••••••••"
            class="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-teal-600" />
        </div>
        <p id="svl-login-error" class="text-xs text-rose-600 hidden"></p>
        <button id="svl-login-btn" type="submit"
          class="w-full py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white font-bold text-sm shadow-sm">
          Login
        </button>
      </form>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById("svl-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("svl-login-btn");
    const err = document.getElementById("svl-login-error");
    err.classList.add("hidden");
    btn.disabled = true;
    btn.textContent = "Checking...";
    try {
      const email = document.getElementById("svl-login-email").value;
      const password = document.getElementById("svl-login-password").value;
      await window.SVL_FIREBASE.login(email, password);
    } catch (error) {
      err.textContent = "Invalid email or password. Please try again.";
      err.classList.remove("hidden");
    } finally {
      btn.disabled = false;
      btn.textContent = "Login";
    }
  });
}

onAuthStateChanged(auth, async (user) => {
  ensureLoginModal();
  const overlay = document.getElementById("svl-auth-overlay");
  if (user) {
    window.SVL_FIREBASE.user = user;
    window.SVL_FIREBASE.isAdmin = await window.SVL_FIREBASE.checkAdmin(user.uid);
    overlay.classList.add("hidden");
    window.dispatchEvent(new CustomEvent("svl-auth-ready", {
      detail: { user, isAdmin: window.SVL_FIREBASE.isAdmin }
    }));
  } else {
    window.SVL_FIREBASE.user = null;
    window.SVL_FIREBASE.isAdmin = false;
    overlay.classList.remove("hidden");
  }
});
