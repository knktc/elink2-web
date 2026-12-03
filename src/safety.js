// Host-side safeguards. These do not prove the firmware's physical erase map.
export const buildId = "2026-12-03-hardening-2";
const block = 0x20000;
const ceiling = 0x08000000;
export function validateFrame(op, address, length) {
  if (![1, 2, 7].includes(op)) throw new Error("range");
  if (![address, length].every(Number.isSafeInteger)) throw new Error("range");
  if (op === 7) {
    if (address !== 0 || length !== 0) throw new Error("range");
    return;
  }
  if (address < 0 || length <= 0 || address % 2 || length % 2 ||
      !Number.isSafeInteger(address + length) || address + length > ceiling)
    throw new Error("range");
  if (op === 1 && (address < block || address % block || length % block ||
      (address === block && length !== block))) throw new Error("range");
}
export function validateWrite(profile, end, purpose, address, length) {
  validateFrame(1, address, length);
  if (purpose === "menu") {
    if (address !== block || length !== block) throw new Error("range");
  } else if (purpose === "rom") {
    if (address < 2 * block || address + length > end ||
        address + length > profile.window) throw new Error("range");
  } else throw new Error("range");
}

const journalKey = "elink-safety-journal-v1"; // Shared by both pages on the same origin.
let volatile = [];
export function journal(event, detail = {}) {
  const item = { time: new Date().toISOString(), buildId, event, ...detail };
  volatile = [...volatile.slice(-511), item];
  if (typeof window !== "undefined") {
    // Failure to persist is visible to the caller, before a business write.
    const saved = JSON.parse(localStorage.getItem(journalKey) || "[]");
    localStorage.setItem(journalKey, JSON.stringify([...saved.slice(-511), item]));
  }
}
export function diagnosticLog() {
  if (typeof window !== "undefined") {
    try { return JSON.parse(localStorage.getItem(journalKey) || "[]"); } catch { /* Export volatile records. */ }
  }
  return volatile.slice();
}
export async function persistBackup(backup) {
  // Node tests deliberately use volatile storage; browsers must persist first.
  if (typeof window === "undefined") return;
  if (!globalThis.indexedDB) throw new Error("backupStorage");
  await new Promise((resolve, reject) => {
    const request = indexedDB.open("elink-safety-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("backups", { keyPath: "id" });
    request.onerror = () => reject(new Error("backupStorage"));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("backups", "readwrite");
      tx.objectStore("backups").put(backup);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = tx.onabort = () => { db.close(); reject(new Error("backupStorage")); };
    };
  });
}

export async function latestBackup() {
  if (!globalThis.indexedDB) throw new Error("backupStorage");
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("elink-safety-v1", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("backups", { keyPath: "id" });
    request.onerror = () => reject(new Error("backupStorage"));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("backups", "readonly");
      const rows = tx.objectStore("backups").getAll();
      tx.oncomplete = () => {
        db.close();
        const backup = rows.result.sort((a, b) => b.date.localeCompare(a.date))[0];
        if (backup) resolve(backup); else reject(new Error("baselineRequired"));
      };
      tx.onerror = tx.onabort = () => { db.close(); reject(new Error("backupStorage")); };
    };
  });
}
