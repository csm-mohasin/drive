/**
 * CSM DRIVE — crypto.js
 * Envelope encryption: KEK (from login password) wraps a per-user DEK.
 * DEK encrypts/decrypts file bytes client-side. Firebase only ever
 * stores the wrapped (encrypted) DEK — never the password, never the
 * raw DEK. Cloudinary/Worker only ever see encrypted file bytes.
 *
 *   password ──PBKDF2──> KEK (memory only, never stored)
 *   KEK ──AES-GCM wrap──> wrappedDEK (stored in Firebase)
 *   DEK (memory only after login) ──AES-GCM──> encrypt/decrypt files
 */

import { getDatabase, ref, get, set, update } from "https://www.gstatic.com/firebasejs/11.0.1/firebase-database.js";

const PBKDF2_ITERATIONS = 310000;
const KEY_PATH = 'user_keys'; // Firebase: user_keys/{uid} = { salt, wrappedDek, wrapIv }

/* ─── in-memory only — never persisted, cleared on logout ───── */
let DEK = null; // CryptoKey (AES-GCM 256, extractable:false ideally, but we need export for re-wrap on pw change)

export function hasDEK() { return !!DEK; }
export function clearDEK() { DEK = null; }

/* ─── base64 helpers ──────────────────────────────────────────── */
function bufToB64(buf) {
    let bin = '';
    new Uint8Array(buf).forEach(b => bin += String.fromCharCode(b));
    return btoa(bin);
}
function b64ToBuf(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr.buffer;
}

/* ─── KEK derivation (from the Firebase login password) ──────── */
async function deriveKEK(password, saltB64) {
    const salt = b64ToBuf(saltB64);
    const baseKey = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        true, // extractable so we can wrap/unwrap the DEK with it
        ['wrapKey', 'unwrapKey']
    );
}

/* ─── DEK generation / wrap / unwrap ──────────────────────────── */
async function generateDEK() {
    return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

async function wrapDEKWithKEK(dek, kek) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wrapped = await crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv });
    return { wrappedDek: bufToB64(wrapped), wrapIv: bufToB64(iv) };
}

async function unwrapDEKWithKEK(wrappedDekB64, wrapIvB64, kek) {
    const iv = new Uint8Array(b64ToBuf(wrapIvB64));
    return crypto.subtle.unwrapKey(
        'raw', b64ToBuf(wrappedDekB64), kek, { name: 'AES-GCM', iv },
        { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
    );
}

/* ─── Firebase key-record I/O ─────────────────────────────────── */
async function getKeyRecord(fbApp, uid) {
    const db = getDatabase(fbApp);
    const snap = await get(ref(db, `${KEY_PATH}/${uid}`));
    return snap.exists() ? snap.val() : null;
}
async function setKeyRecord(fbApp, uid, record) {
    const db = getDatabase(fbApp);
    await update(ref(db, `${KEY_PATH}/${uid}`), record); // update (not set) so the recovery record is preserved
}

/**
 * Call right after a successful login (while you still have the plaintext
 * password in hand — never store it). First login for a user: generates a
 * fresh DEK, wraps it with a KEK derived from this password, and saves the
 * wrapped DEK to Firebase. Later logins: re-derives the KEK and unwraps the
 * same DEK that's been there all along, so already-encrypted files keep
 * working. Sets the in-memory DEK on success.
 */
export async function initKeyForUser(fbApp, uid, password) {
    let rec = await getKeyRecord(fbApp, uid);
    if (!rec) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const saltB64 = bufToB64(salt);
        const kek = await deriveKEK(password, saltB64);
        const dek = await generateDEK();
        const { wrappedDek, wrapIv } = await wrapDEKWithKEK(dek, kek);
        rec = { salt: saltB64, wrappedDek, wrapIv };
        await setKeyRecord(fbApp, uid, rec);
        DEK = dek;
    } else {
        const kek = await deriveKEK(password, rec.salt);
        DEK = await unwrapDEKWithKEK(rec.wrappedDek, rec.wrapIv, kek);
    }
}

/**
 * Re-wraps the SAME DEK under a new password. Files are never touched —
 * only the Firebase "locker" changes. Call this right after the user's
 * Firebase login password is successfully changed, while DEK is still
 * live in memory from the current session.
 */
export async function rewrapKeyForNewPassword(fbApp, uid, newPassword) {
    if (!DEK) throw new Error('No active DEK in memory — cannot re-wrap. Re-login first.');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const saltB64 = bufToB64(salt);
    const kek = await deriveKEK(newPassword, saltB64);
    const { wrappedDek, wrapIv } = await wrapDEKWithKEK(DEK, kek);
    await setKeyRecord(fbApp, uid, { salt: saltB64, wrappedDek, wrapIv });
}

/* ─── File content encryption/decryption (AES-GCM) ────────────── */
/** Encrypts a Blob/File's bytes. Returns a new Blob (application/octet-stream)
 *  plus the IV (base64) you must store alongside the file record — it's not
 *  secret, it just has to travel with the ciphertext. */
export async function encryptBlob(blob) {
    if (!DEK) throw new Error('Locked — no DEK in memory. Log in first.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plainBuf = await blob.arrayBuffer();
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, DEK, plainBuf);
    return { encryptedBlob: new Blob([cipherBuf], { type: 'application/octet-stream' }), ivB64: bufToB64(iv) };
}

/** Decrypts a ciphertext Blob back to the original bytes, as a Blob of
 *  `mimeType` (pass the original file's type so <img>/<video> work on it). */
export async function decryptBlob(cipherBlob, ivB64, mimeType) {
    if (!DEK) throw new Error('Locked — no DEK in memory. Log in first.');
    const iv = new Uint8Array(b64ToBuf(ivB64));
    const cipherBuf = await cipherBlob.arrayBuffer();
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, DEK, cipherBuf);
    return new Blob([plainBuf], { type: mimeType || 'application/octet-stream' });
}

/* ─── Recovery key (backup way to unlock the DEK) ─────────────── */
function formatRecovery(hex) { return hex.match(/.{1,8}/g).join('-').toUpperCase(); }
function normalizeRecovery(s) { return String(s || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase(); }

export async function hasRecoveryKey(fbApp, uid) {
    const rec = await getKeyRecord(fbApp, uid);
    return !!rec?.recovery;
}

/** Creates (or replaces) the recovery key. Returns the key string to show
 *  the user ONCE. Only a wrapped copy of the DEK is stored in Firebase. */
export async function createRecoveryKey(fbApp, uid) {
    if (!DEK) throw new Error('Locked — log in first.');
    const hex = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
    const saltB64 = bufToB64(crypto.getRandomValues(new Uint8Array(16)));
    const kek = await deriveKEK(hex, saltB64);
    const { wrappedDek, wrapIv } = await wrapDEKWithKEK(DEK, kek);
    await setKeyRecord(fbApp, uid, { recovery: { salt: saltB64, wrappedDek, wrapIv } });
    return formatRecovery(hex);
}

/** Unlocks the DEK using the recovery key (when the password can't). */
export async function recoverDEK(fbApp, uid, recoveryKey) {
    const rec = await getKeyRecord(fbApp, uid);
    if (!rec?.recovery) throw new Error('No recovery key was ever created for this account.');
    const kek = await deriveKEK(normalizeRecovery(recoveryKey), rec.recovery.salt);
    DEK = await unwrapDEKWithKEK(rec.recovery.wrappedDek, rec.recovery.wrapIv, kek);
}

/* ─── Worker-held master key ──────────────────────────────────── */
/** Asks the Worker for the master key (it verifies your Firebase token +
 *  UID first). The key is used as the DEK and kept in memory only. */
export async function loadKeyFromWorker(workerUrl, idToken) {
    const res = await fetch(`${workerUrl}/key`, {
        method: 'POST', headers: { Authorization: `Bearer ${idToken}` }, cache: 'no-store'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.key) throw new Error(data.error || `Worker key HTTP ${res.status}`);
    DEK = await crypto.subtle.importKey('raw', b64ToBuf(data.key), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** One-time migration helper: shows the CURRENT key (base64) so you can
 *  save it as the Worker secret MASTER_KEY. Existing files keep working. */
export async function exportDEKBase64() {
    if (!DEK) throw new Error('Locked — log in with your password first.');
    return bufToB64(await crypto.subtle.exportKey('raw', DEK));
}
