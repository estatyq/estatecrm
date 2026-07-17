import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM symmetric crypto for Tenant_Bot tokens
 * (Realtor White-Label CRM, Phase 1).
 *
 * Validates: Requirement 10.1 — THE White_Label_System SHALL зберігати поля
 * Tenant_Bot для кожного Tenant: `bot_token` (шифрований рядок або `null`),
 * `bot_username` (рядок або `null`), `lead_chat_id` (рядок або `null`).
 *
 * Design reference: /.kiro/specs/realtor-white-label-crm/design.md,
 * section "Components and Interfaces → server/tenantBot.js":
 *
 *   > Шифрування `bot_token` — симетричне AES-256-GCM з ключем з `.env`
 *   > (`TENANT_BOT_ENCRYPTION_KEY`), зберігається як base64.
 *   > Розшифровується тільки всередині `routeLead`.
 *
 * Wire format
 * -----------
 *   encryptToken(plain) → base64( IV(12) || ciphertext(N) || authTag(16) )
 *   decryptToken(ciphertext) → plain utf-8 string
 *
 * Security notes
 * --------------
 *  - A fresh 12-byte IV is generated for every call (randomBytes), so two
 *    encryptions of the same token yield different ciphertexts.
 *  - The 16-byte GCM auth tag is appended; decrypt() fails hard (throws
 *    `invalid ciphertext`) on any tampering, wrong key, or truncated input.
 *  - The key is loaded once via getKey() on first use (lazy), NOT at import
 *    time. This lets unrelated tests and tooling import the module without
 *    `TENANT_BOT_ENCRYPTION_KEY` being set in the environment.
 */

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const INVALID_KEY_MESSAGE = 'TENANT_BOT_ENCRYPTION_KEY must be base64 of 32 bytes';

/** @type {Buffer | null} memoized 32-byte key */
let cachedKey = null;

/**
 * Lazily load and validate the encryption key from the environment.
 *
 * @returns {Buffer} 32-byte symmetric key
 * @throws {Error} if TENANT_BOT_ENCRYPTION_KEY is missing, not base64, or
 *                 does not decode to exactly 32 bytes.
 */
const getKey = () => {
    if (cachedKey !== null) return cachedKey;

    const raw = process.env.TENANT_BOT_ENCRYPTION_KEY;
    if (typeof raw !== 'string' || raw.length === 0) {
        throw new Error(INVALID_KEY_MESSAGE);
    }

    let decoded;
    try {
        decoded = Buffer.from(raw, 'base64');
    } catch {
        throw new Error(INVALID_KEY_MESSAGE);
    }

    if (decoded.length !== KEY_BYTES) {
        throw new Error(INVALID_KEY_MESSAGE);
    }

    cachedKey = decoded;
    return cachedKey;
};

/**
 * Encrypt a bot token with AES-256-GCM.
 *
 * @param {string} plainToken non-empty Telegram bot token (utf-8)
 * @returns {string} base64 of (IV || ciphertext || authTag)
 * @throws {TypeError} if plainToken is not a non-empty string
 * @throws {Error} if TENANT_BOT_ENCRYPTION_KEY is missing or invalid
 */
export const encryptToken = (plainToken) => {
    if (typeof plainToken !== 'string' || plainToken.length === 0) {
        throw new TypeError('plainToken must be non-empty string');
    }

    const key = getKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);

    const ciphertext = Buffer.concat([
        cipher.update(plainToken, 'utf8'),
        cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return Buffer.concat([iv, ciphertext, authTag]).toString('base64');
};

/**
 * Decrypt a bot token previously produced by encryptToken().
 *
 * @param {string} encrypted base64 of (IV(12) || ciphertext(N) || authTag(16))
 * @returns {string} the original utf-8 token
 * @throws {Error} `invalid ciphertext` on any crypto / framing failure
 *                 (wrong key, tampered ciphertext, truncated input, bad base64)
 * @throws {Error} if TENANT_BOT_ENCRYPTION_KEY is missing or invalid
 */
export const decryptToken = (encrypted) => {
    if (typeof encrypted !== 'string' || encrypted.length === 0) {
        throw new Error('invalid ciphertext');
    }

    const key = getKey();

    let buf;
    try {
        buf = Buffer.from(encrypted, 'base64');
    } catch {
        throw new Error('invalid ciphertext');
    }

    if (buf.length < IV_BYTES + TAG_BYTES + 1) {
        throw new Error('invalid ciphertext');
    }

    const iv = buf.subarray(0, IV_BYTES);
    const authTag = buf.subarray(buf.length - TAG_BYTES);
    const ciphertext = buf.subarray(IV_BYTES, buf.length - TAG_BYTES);

    try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(authTag);
        const plain = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
        ]);
        return plain.toString('utf8');
    } catch {
        throw new Error('invalid ciphertext');
    }
};
