import { readFile } from "node:fs/promises";
import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import {
  collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, serverTimestamp
} from "firebase/firestore";

const projectId = "demo-svl-finance-qa";
let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: await readFile(new URL("./firestore.rules", import.meta.url), "utf8")
    }
  });
});

after(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), "admins", "qa-admin"), { role: "admin" });
    await setDoc(doc(context.firestore(), "appEvents", "seed-event"), {
      type: "loan.created",
      recordId: "loan-1",
      payload: { name: "QA Customer" },
      createdBy: "qa-admin",
      createdAt: new Date()
    });
  });
});

function event(db, type = "payment.created", payload = {
  loanId: "loan-1",
  payment: { amount: 100 }
}, author = "qa-user") {
  return setDoc(doc(collection(db, "appEvents")), {
    type, recordId: "qa-record", payload,
    createdBy: author, createdAt: serverTimestamp()
  });
}

test("unauthenticated clients cannot read or write app events", async () => {
  const db = testEnv.unauthenticatedContext().firestore();
  await assertFails(getDocs(collection(db, "appEvents")));
  await assertFails(event(db));
});

test("admin can read events and append an admin event", async () => {
  const db = testEnv.authenticatedContext("qa-admin").firestore();
  await assertSucceeds(getDocs(collection(db, "appEvents")));
  await assertSucceeds(event(db, "settings.updated", { overdueDailyRate: 10 }, "qa-admin"));
});

test("regular signed-in user can append a valid collection event", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertSucceeds(event(db));
});

test("regular user cannot append an admin-only event", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(event(db, "loan.deleted", {}));
});

test("event history is append-only for both roles", async () => {
  const adminDb = testEnv.authenticatedContext("qa-admin").firestore();
  const userDb = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(updateDoc(doc(adminDb, "appEvents", "seed-event"), { recordId: "changed" }));
  await assertFails(deleteDoc(doc(userDb, "appEvents", "seed-event")));
});

test("a user cannot read another user's admin document", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(getDoc(doc(db, "admins", "qa-admin")));
});

test("SECURITY GATE: an authenticated but unapproved account must not read company events", async () => {
  const db = testEnv.authenticatedContext("unapproved-account").firestore();
  // This is a required security property. Current rules may fail this test
  // because appEvents currently grants read access to every signed-in account.
  await assertFails(getDocs(collection(db, "appEvents")));
});


test("regular user cannot create a payment with zero or negative amount", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(event(db, "payment.created", {
    loanId: "loan-1", payment: { amount: 0 }
  }));
  await assertFails(event(db, "payment.created", {
    loanId: "loan-1", payment: { amount: -1 }
  }));
});

test("regular user cannot create a loan with an empty customer name", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(event(db, "loan.created", { name: "   " }));
});

test("clients cannot spoof event author identity", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(setDoc(doc(collection(db, "appEvents")), {
    type: "payment.created",
    recordId: "spoofed",
    payload: { loanId: "loan-1", payment: { amount: 10 } },
    createdBy: "qa-admin",
    createdAt: serverTimestamp()
  }));
});

test("clients cannot add unrecognized fields to event envelope", async () => {
  const db = testEnv.authenticatedContext("qa-user").firestore();
  await assertFails(setDoc(doc(collection(db, "appEvents")), {
    type: "payment.created",
    recordId: "extra-field",
    payload: { loanId: "loan-1", payment: { amount: 10 } },
    createdBy: "qa-user",
    createdAt: serverTimestamp(),
    isAdmin: true
  }));
});
