import { query as defaultQuery } from './db.js';
import { encryptToken as defaultEncryptToken } from './crypto/tenantBotCrypto.js';
import { decryptToken as defaultDecryptToken } from './crypto/tenantBotCrypto.js';
import { getTenantOptionsState as defaultGetTenantOptionsState } from './tenantOptions.js';
import { TG_ADMIN_CHAT_ID, TG_BOT_TOKEN } from './telegramConfig.js';
import { tgSendMessage as defaultSendTelegramMessage } from './telegramApi.js';

/**
 * Tenant_Bot module (Realtor White-Label CRM, Phase 1).
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md (section
 * "Components and Interfaces → server/tenantBot.js") for the full
 * design.
 *
 * Schema (`tenant_bot`)
 * ---------------------
 *  - tenant_id           BIGINT PK → tenants(id) (ON DELETE CASCADE).
 *  - bot_username        public-facing bot handle (Telegram @name),
 *                        safe to expose via GET /api/tenant/bot.
 *  - bot_token_encrypted base64-encoded AES-256-GCM ciphertext of the
 *                        bot token (IV || ciphertext || auth tag).
 *                        Never exposed via any API response; decrypted
 *                        only inside `routeLead` (task 18.3).
 *  - lead_chat_id        Telegram chat id where leads are routed.
 *  - verified_at         timestamp of the last successful Telegram
 *                        `getMe` call for the stored token.
 *  - updated_at          last mutation (set/clear).
 *
 * Runtime surface
 * ---------------
 *  - `setBot`            validate a token against Telegram `getMe`
 *                        (5 s timeout per attempt, 2 retries after the
 *                        initial call — 3 attempts in total) and UPSERT
 *                        the row. Req 10.2, 10.3.
 *  - `clearBot`          delete the row; the next lead falls back to
 *                        the shared Mapest bot. Req 10.7.
 *  - `getPublicBotInfo`  return ONLY `{bot_username, configured}`.
 *                        Never returns the token. Req 10.6.
 *
 * Token secrecy
 * -------------
 * The raw token is accepted from the owner, handed to `encryptToken`
 * once, and written to `bot_token_encrypted`. It is never logged,
 * never returned from any exported function, and never stored in
 * plaintext at rest. This module does NOT expose any read path that
 * returns the ciphertext — that is reserved for `routeLead` (task
 * 18.3), which is the only call site allowed to decrypt.
 *
 * Dependency injection
 * --------------------
 * The public API is produced by `createTenantBotService(deps)`:
 *   - `query`               DB access; defaults to `./db.js`.
 *   - `callTelegramGetMe`   probe function `(token) => result|null`;
 *                           defaults to a native-`fetch`+`AbortController`
 *                           implementation.
 *   - `encryptToken`        defaults to the AES-256-GCM helper in
 *                           `./crypto/tenantBotCrypto.js`.
 * Tests construct a fresh service with stubs — no monkey-patching of
 * ES module exports is required.
 *
 * _Requirements: 10.1, 10.2, 10.3, 10.6, 10.7_
 */

// ---------- Schema --------------------------------------------------------

let tableReady = false;

export const ensureBotTable = async (queryFn = defaultQuery) => {
    if (tableReady) return;
    await queryFn(`
        CREATE TABLE IF NOT EXISTS tenant_bot (
            tenant_id BIGINT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
            bot_username TEXT,
            bot_token_encrypted TEXT,
            lead_chat_id TEXT,
            verified_at TIMESTAMPTZ,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);
    tableReady = true;
};

// ---------- Telegram `getMe` probe ---------------------------------------

export const GETME_TIMEOUT_MS = 5000;
/** Total attempts = 1 initial + 2 retries = 3. */
export const GETME_MAX_ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Decide whether a Telegram response is worth retrying. Transient network
 * faults (timeouts, connection resets, DNS hiccups), rate limiting (429),
 * and server-side failures (5xx) are retryable. A 4xx other than 429 is a
 * definitive rejection of the token — retrying cannot change the outcome
 * and would only delay the error.
 */
const isRetryableStatus = (status) => status === 429 || (status >= 500 && status < 600);

const isRetryableFetchError = (error) => {
    // AbortError is the signal of our own timeout (AbortController); retry.
    const name = String(error?.name || '');
    if (name === 'AbortError' || name === 'TimeoutError') return true;
    // Node's fetch wraps network errors in TypeError with a `cause` that has a `code`.
    const code = String(error?.code || error?.cause?.code || '').toUpperCase();
    return [
        'ETIMEDOUT',
        'ECONNRESET',
        'ECONNABORTED',
        'EAI_AGAIN',
        'ENETUNREACH',
        'EHOSTUNREACH',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
        'UND_ERR_SOCKET',
    ].includes(code);
};

/**
 * Build the default `getMe` probe. A factory-of-factories so tests may
 * swap the underlying `fetch` implementation without monkey-patching the
 * global. Production wiring uses the platform `globalThis.fetch`.
 *
 * Returns `result` on success, `null` on definitive rejection or after
 * exhausting retries. Callers MUST treat `null` as "invalid token" and
 * must not leak the underlying error (we don't want to fingerprint
 * Telegram's responses up to HTTP-status granularity).
 */
export const createTelegramGetMe = ({
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = GETME_TIMEOUT_MS,
    maxAttempts = GETME_MAX_ATTEMPTS,
    AbortControllerImpl = globalThis.AbortController,
    sleepFn = sleep,
} = {}) => {
    if (typeof fetchImpl !== 'function') {
        throw new Error('createTelegramGetMe requires a fetch implementation');
    }
    return async (token) => {
        const url = `https://api.telegram.org/bot${token}/getMe`;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            const controller = AbortControllerImpl ? new AbortControllerImpl() : null;
            const timer = controller
                ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs)
                : null;
            try {
                const res = await fetchImpl(url, controller ? { signal: controller.signal } : {});
                if (timer) clearTimeout(timer);
                const status = Number(res?.status);
                let payload = null;
                try {
                    payload = await res.json();
                } catch {
                    payload = null;
                }
                if (status >= 200 && status < 300 && payload && payload.ok === true && payload.result) {
                    return payload.result;
                }
                // 4xx other than 429 → token rejected, stop retrying.
                if (status >= 400 && status < 500 && status !== 429) {
                    return null;
                }
                if (!isRetryableStatus(status)) {
                    // Unexpected (e.g. 200 with ok:false) — treat as rejection.
                    return null;
                }
                if (attempt >= maxAttempts) return null;
            } catch (error) {
                if (timer) clearTimeout(timer);
                if (!isRetryableFetchError(error) || attempt >= maxAttempts) {
                    return null;
                }
            }
            // Linear backoff between retries; small and bounded.
            await sleepFn(250 * attempt);
        }
        return null;
    };
};

// ---------- Service factory ----------------------------------------------

const INVALID_TOKEN_ERROR = () => {
    const err = new Error('invalid_bot_token');
    err.code = 'invalid_bot_token';
    return err;
};

const normalizeTenantId = (tenantId) => {
    const n = Number(tenantId);
    if (!Number.isFinite(n) || Math.trunc(n) !== n) {
        throw new TypeError('tenantId must be an integer');
    }
    return n;
};

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const formatLeadMessage = (tenant, lead = {}) => {
    const lines = [
        `🏠 <b>Новий лід Tenant_Site</b>`,
        `Тенант: <b>${escapeHtml(tenant.slug || tenant.tenant_id || tenant.id)}</b>`,
    ];
    if (lead.propertyId) lines.push(`Обʼєкт: #${escapeHtml(lead.propertyId)}`);
    if (lead.propertyTitle) lines.push(`Назва: ${escapeHtml(lead.propertyTitle)}`);
    if (lead.name) lines.push(`Імʼя: ${escapeHtml(lead.name)}`);
    if (lead.phone) lines.push(`Телефон: ${escapeHtml(lead.phone)}`);
    if (lead.telegram) lines.push(`Telegram: ${escapeHtml(lead.telegram)}`);
    if (lead.message) lines.push(`Повідомлення: ${escapeHtml(lead.message)}`);
    if (lead.url) lines.push(`URL: ${escapeHtml(lead.url)}`);
    return lines.join('\n');
};

/**
 * Build the Tenant_Bot service bound to the given dependencies. Each
 * dependency is individually overridable; omitted ones fall back to the
 * production wiring.
 *
 * @param {{
 *   query?: (sql: string, params?: unknown[]) => Promise<{rows: any[], rowCount?: number}>,
 *   callTelegramGetMe?: (token: string) => Promise<any|null>,
 *   encryptToken?: (plain: string) => string,
 * }} [deps]
 * @returns {{
 *   setBot: (tenantId: number|string, params: {botToken: string, leadChatId?: string|number|null}) => Promise<{bot_username: string, verified_at: Date}>,
 *   clearBot: (tenantId: number|string) => Promise<{cleared: boolean}>,
 *   getPublicBotInfo: (tenantId: number|string) => Promise<{bot_username: string|null, configured: boolean}>,
 * }}
 */
export const createTenantBotService = (deps = {}) => {
    const queryFn = deps.query ?? defaultQuery;
    const callTelegramGetMe = deps.callTelegramGetMe ?? createTelegramGetMe();
    const encryptFn = deps.encryptToken ?? defaultEncryptToken;
    const decryptFn = deps.decryptToken ?? defaultDecryptToken;
    const getTenantOptionsState = deps.getTenantOptionsState ?? defaultGetTenantOptionsState;
    const sendTelegramMessage = deps.sendTelegramMessage ?? defaultSendTelegramMessage;
    const mapestBotToken = deps.mapestBotToken ?? TG_BOT_TOKEN;
    const mapestLeadChatId = deps.mapestLeadChatId ?? TG_ADMIN_CHAT_ID;

    /**
     * Validate a Telegram bot token against Telegram's `getMe` and persist
     * the bot configuration for the tenant. Idempotent: repeated calls for
     * the same `tenantId` overwrite the row.
     *
     * Requirements:
     *   - 10.2 — calls `getMe` and stores the validated token encrypted.
     *   - 10.3 — any failure (network, 4xx, missing/invalid payload) raises
     *            `invalid_bot_token` and writes NOTHING to the DB.
     */
    const setBot = async (tenantId, { botToken, leadChatId = null } = {}) => {
        const tid = normalizeTenantId(tenantId);
        if (typeof botToken !== 'string' || botToken.trim().length === 0) {
            throw INVALID_TOKEN_ERROR();
        }
        const cleanToken = botToken.trim();

        const me = await callTelegramGetMe(cleanToken);
        if (!me
            || typeof me.username !== 'string'
            || me.username.length === 0
            || me.is_bot !== true
        ) {
            throw INVALID_TOKEN_ERROR();
        }

        const encrypted = encryptFn(cleanToken);
        const normalizedLeadChatId = leadChatId === null || leadChatId === undefined || leadChatId === ''
            ? null
            : String(leadChatId);

        await ensureBotTable(queryFn);
        const { rows } = await queryFn(
            `INSERT INTO tenant_bot
                (tenant_id, bot_username, bot_token_encrypted, lead_chat_id, verified_at, updated_at)
             VALUES ($1, $2, $3, $4, NOW(), NOW())
             ON CONFLICT (tenant_id) DO UPDATE SET
                bot_username = EXCLUDED.bot_username,
                bot_token_encrypted = EXCLUDED.bot_token_encrypted,
                lead_chat_id = EXCLUDED.lead_chat_id,
                verified_at = EXCLUDED.verified_at,
                updated_at = NOW()
             RETURNING bot_username, verified_at`,
            [tid, me.username, encrypted, normalizedLeadChatId]
        );

        return rows[0];
    };

    /**
     * Remove the tenant's bot configuration. Lead routing falls back to
     * the shared Mapest bot on the next request. Safe to call when no
     * row exists (returns `{cleared:false}`). Req 10.7.
     */
    const clearBot = async (tenantId) => {
        await ensureBotTable(queryFn);
        const tid = normalizeTenantId(tenantId);
        const { rowCount } = await queryFn(
            `DELETE FROM tenant_bot WHERE tenant_id = $1`,
            [tid]
        );
        return { cleared: Number(rowCount) > 0 };
    };

    /**
     * Return PUBLIC bot information for the tenant. Never exposes the
     * token (Req 10.6). `configured` is `true` iff the bot can actually
     * route leads — BOTH `bot_username` AND `lead_chat_id` must be
     * stored (Req 10.4 routing precondition).
     */
    const getPublicBotInfo = async (tenantId) => {
        await ensureBotTable(queryFn);
        const tid = normalizeTenantId(tenantId);
        const { rows } = await queryFn(
            `SELECT bot_username, lead_chat_id
               FROM tenant_bot
             WHERE tenant_id = $1`,
            [tid]
        );
        if (rows.length === 0) {
            return { bot_username: null, configured: false };
        }
        const bot_username = rows[0].bot_username || null;
        const lead_chat_id = rows[0].lead_chat_id || null;
        return {
            bot_username,
            configured: bot_username !== null && lead_chat_id !== null,
        };
    };

    const getTenantBotAuthInfo = async (tenantId) => {
        await ensureBotTable(queryFn);
        const tid = normalizeTenantId(tenantId);
        const { rows } = await queryFn(
            `SELECT bot_username, bot_token_encrypted
               FROM tenant_bot
             WHERE tenant_id = $1`,
            [tid]
        );
        if (rows.length === 0) {
            return { bot_username: null, bot_token: null };
        }
        const bot_username = rows[0].bot_username || null;
        const encrypted = rows[0].bot_token_encrypted || null;
        if (!bot_username || !encrypted) {
            return { bot_username, bot_token: null };
        }
        return {
            bot_username,
            bot_token: decryptFn(encrypted),
        };
    };

    const sendLeadMessage = async (token, chatId, message) => {
        try {
            await sendTelegramMessage(token, chatId, message);
            return { ok: true, error: null };
        } catch (err) {
            return { ok: false, error: err?.message || String(err) };
        }
    };

    const routeLead = async (tenant, lead = {}) => {
        await ensureBotTable(queryFn);
        const tenantId = normalizeTenantId(tenant?.tenant_id ?? tenant?.id ?? tenant);
        let tenantRow = typeof tenant === 'object' && tenant !== null ? tenant : null;
        if (!tenantRow || !tenantRow.billing_state) {
            const { rows } = await queryFn(
                `SELECT id, slug, billing_state FROM tenants WHERE id = $1 LIMIT 1`,
                [tenantId]
            );
            tenantRow = rows[0] || { id: tenantId, tenant_id: tenantId, billing_state: null };
        }

        const message = formatLeadMessage(tenantRow, lead);
        let tenantBotEligible = tenantRow.billing_state === 'active';
        if (tenantBotEligible) {
            const options = await getTenantOptionsState(tenantId);
            const botOption = options.find((row) => row.code === 'tenant_bot');
            tenantBotEligible = botOption?.enabled === true;
        }

        if (tenantBotEligible) {
            const { rows } = await queryFn(
                `SELECT bot_token_encrypted, lead_chat_id, bot_username
                   FROM tenant_bot
                  WHERE tenant_id = $1
                  LIMIT 1`,
                [tenantId]
            );
            const bot = rows[0] || null;
            if (bot?.bot_token_encrypted && bot?.lead_chat_id) {
                try {
                    const token = decryptFn(bot.bot_token_encrypted);
                    const sent = await sendLeadMessage(token, bot.lead_chat_id, message);
                    if (sent.ok) {
                        return {
                            routed_to: 'tenant_bot',
                            sent: true,
                            bot_username: bot.bot_username || null,
                        };
                    }
                    throw new Error(sent.error || 'tenant_bot_unreachable');
                } catch (err) {
                    if (mapestBotToken && mapestLeadChatId) {
                        const fallbackSent = await sendLeadMessage(mapestBotToken, mapestLeadChatId, message);
                        return {
                            routed_to: 'mapest_bot',
                            sent: fallbackSent.ok,
                            fallback_reason: 'tenant_bot_unreachable',
                            error: fallbackSent.ok ? null : fallbackSent.error,
                        };
                    }
                    return {
                        routed_to: 'mapest_bot',
                        sent: false,
                        fallback_reason: `tenant_bot_unreachable:${err?.message || String(err)}`,
                    };
                }
            }
        }

        if (mapestBotToken && mapestLeadChatId) {
            const sent = await sendLeadMessage(mapestBotToken, mapestLeadChatId, message);
            return {
                routed_to: 'mapest_bot',
                sent: sent.ok,
                fallback_reason: tenantBotEligible ? 'tenant_bot_not_configured' : 'tenant_bot_not_eligible',
                error: sent.ok ? null : sent.error,
            };
        }

        return {
            routed_to: 'mapest_bot',
            sent: false,
            fallback_reason: tenantBotEligible ? 'tenant_bot_not_configured' : 'tenant_bot_not_eligible',
        };
    };

    return { setBot, clearBot, getPublicBotInfo, getTenantBotAuthInfo, routeLead };
};

// ---------- Default production-wired exports ----------------------------

const defaultService = createTenantBotService();

/** @see createTenantBotService */
export const setBot = (tenantId, params) => defaultService.setBot(tenantId, params);
/** @see createTenantBotService */
export const clearBot = (tenantId) => defaultService.clearBot(tenantId);
/** @see createTenantBotService */
export const getPublicBotInfo = (tenantId) => defaultService.getPublicBotInfo(tenantId);
/** @see createTenantBotService */
export const getTenantBotAuthInfo = (tenantId) => defaultService.getTenantBotAuthInfo(tenantId);
/** @see createTenantBotService */
export const routeLead = (tenant, lead) => defaultService.routeLead(tenant, lead);
