import crypto from 'crypto';
import { pool, query } from './db.js';

export const ensureTelegramTables = async () => {
    await query(`
        CREATE TABLE IF NOT EXISTS tg_users (
            chat_id BIGINT PRIMARY KEY,
            username TEXT,
            first_name TEXT,
            last_name TEXT,
            contact_phone TEXT,
            roles TEXT[] DEFAULT '{}'::text[],
            subscription_end TIMESTAMP,
            is_linked BOOLEAN DEFAULT FALSE,
            is_banned BOOLEAN DEFAULT FALSE,
            banned_until TIMESTAMP,
            banned_reason TEXT,
            created_at TIMESTAMP DEFAULT NOW(),
            last_seen_at TIMESTAMP DEFAULT NOW()
        );
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS roles TEXT[] DEFAULT '{}'::text[];
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS subscription_end TIMESTAMP;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS is_linked BOOLEAN DEFAULT FALSE;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS is_banned BOOLEAN DEFAULT FALSE;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS banned_until TIMESTAMP;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS banned_reason TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS subscription_plan_code TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_enabled BOOLEAN DEFAULT FALSE;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_consent_at TIMESTAMP;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_provider TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_card_token TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_last_charge_at TIMESTAMP;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_last_charge_status TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_last_error TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_next_charge_at TIMESTAMP;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_subscription_id TEXT;
    `);

    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS auto_renew_subscription_status TEXT;
    `);
    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS contact_phone TEXT;
    `);

    // Referral system columns
    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;
    `);
    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS referred_by BIGINT REFERENCES tg_users(chat_id);
    `);
    await query(`
        ALTER TABLE tg_users
        ADD COLUMN IF NOT EXISTS referral_balance INTEGER DEFAULT 0;
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_referrals (
            id SERIAL PRIMARY KEY,
            referrer_id BIGINT NOT NULL REFERENCES tg_users(chat_id),
            referred_id BIGINT NOT NULL REFERENCES tg_users(chat_id),
            created_at TIMESTAMP DEFAULT NOW()
        );
    `);

    await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_referrals_referred_id_unique
        ON tg_referrals(referred_id);
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_referral_payouts (
            id SERIAL PRIMARY KEY,
            user_id BIGINT NOT NULL REFERENCES tg_users(chat_id),
            amount INTEGER NOT NULL,
            status TEXT DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT NOW(),
            processed_at TIMESTAMP
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_link_tokens (
            token TEXT PRIMARY KEY,
            chat_id BIGINT NOT NULL,
            created_at TIMESTAMP DEFAULT NOW(),
            used_at TIMESTAMP,
            expires_at TIMESTAMP
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_pending_search_tokens (
            token TEXT PRIMARY KEY,
            payload JSONB NOT NULL,
            created_at TIMESTAMP DEFAULT NOW(),
            used_at TIMESTAMP,
            expires_at TIMESTAMP
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_saved_searches (
            id SERIAL PRIMARY KEY,
            chat_id BIGINT NOT NULL,
            title TEXT,
            filters JSONB NOT NULL,
            selected_location JSONB,
            polygon_feature JSONB,
            active BOOLEAN NOT NULL DEFAULT TRUE,
            last_checked_property_id TEXT NOT NULL DEFAULT '0',
            created_at TIMESTAMP DEFAULT NOW(),
            deleted_at TIMESTAMP
        );
    `);

    await query(`
        ALTER TABLE tg_saved_searches
        ADD COLUMN IF NOT EXISTS polygon_feature JSONB;
    `);

    // Caches the Telegram file_id returned the first time we render+send a
    // preview photo of the drawn polygon zone (see staticMapPreview.js /
    // sendPolygonZonePreview). polygon_feature never changes for a given
    // search row after creation, so once set this can be reused forever —
    // re-sending a cached file_id costs nothing and doesn't call Mapbox again.
    await query(`
        ALTER TABLE tg_saved_searches
        ADD COLUMN IF NOT EXISTS polygon_preview_file_id TEXT;
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_search_sent (
            search_id INTEGER NOT NULL REFERENCES tg_saved_searches(id) ON DELETE CASCADE,
            property_id TEXT NOT NULL,
            sent_at TIMESTAMP DEFAULT NOW(),
            PRIMARY KEY (search_id, property_id)
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_favorites (
            chat_id BIGINT NOT NULL,
            property_id TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT NOW(),
            PRIMARY KEY (chat_id, property_id)
        );
    `);

    await query(`
        CREATE INDEX IF NOT EXISTS idx_tg_saved_searches_chat_id ON tg_saved_searches(chat_id);
    `);

    await query(`
        CREATE INDEX IF NOT EXISTS idx_tg_saved_searches_active ON tg_saved_searches(active);
    `);

    await query(`
        CREATE INDEX IF NOT EXISTS idx_tg_link_tokens_chat_id ON tg_link_tokens(chat_id);
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_shared_search_claims (
            token TEXT NOT NULL,
            chat_id BIGINT NOT NULL,
            search_id INTEGER NOT NULL REFERENCES tg_saved_searches(id) ON DELETE CASCADE,
            claimed_at TIMESTAMP DEFAULT NOW(),
            PRIMARY KEY(token, chat_id)
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_custom_question_sessions (
            chat_id BIGINT PRIMARY KEY REFERENCES tg_users(chat_id) ON DELETE CASCADE,
            plan_code TEXT,
            state TEXT NOT NULL,
            contact_phone TEXT,
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW()
        );
    `);

    await query(`
        CREATE TABLE IF NOT EXISTS tg_custom_questions (
            id SERIAL PRIMARY KEY,
            chat_id BIGINT NOT NULL REFERENCES tg_users(chat_id) ON DELETE CASCADE,
            subscription_plan_code TEXT,
            username_snapshot TEXT,
            first_name_snapshot TEXT,
            last_name_snapshot TEXT,
            contact_phone TEXT,
            question_text TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'new',
            created_at TIMESTAMP DEFAULT NOW(),
            notified_at TIMESTAMP
        );
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS idx_tg_custom_questions_chat_id
        ON tg_custom_questions(chat_id, created_at DESC);
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS idx_tg_custom_questions_status
        ON tg_custom_questions(status, created_at DESC);
    `);
    // Migration: Migrate property ID columns from INTEGER to TEXT if needed
    try {
        await query(`ALTER TABLE tg_saved_searches ALTER COLUMN last_checked_property_id TYPE TEXT USING last_checked_property_id::text;`);
    } catch (e) { }
    try {
        await query(`ALTER TABLE tg_search_sent ALTER COLUMN property_id TYPE TEXT USING property_id::text;`);
    } catch (e) { }
    try {
        await query(`ALTER TABLE tg_favorites ALTER COLUMN property_id TYPE TEXT USING property_id::text;`);
    } catch (e) { }
};

export const upsertTgUser = async (from) => {
    if (!from?.id) return;
    const chatId = String(from.id);
    const username = from.username || null;
    const firstName = from.first_name || null;
    const lastName = from.last_name || null;

    await query(
        `
        INSERT INTO tg_users(chat_id, username, first_name, last_name)
        VALUES($1, $2, $3, $4)
        ON CONFLICT (chat_id) DO UPDATE
        SET username = EXCLUDED.username,
            first_name = EXCLUDED.first_name,
            last_name = EXCLUDED.last_name,
            last_seen_at = NOW();
        `,
        [chatId, username, firstName, lastName]
    );
};

export const upsertAuthUser = async ({ tgId, username, firstName, lastName }) => {
    if (!tgId) return null;
    const res = await query(
        `
        INSERT INTO tg_users(chat_id, username, first_name, last_name)
        VALUES($1, $2, $3, $4)
        ON CONFLICT (chat_id) DO UPDATE
        SET username = EXCLUDED.username,
            first_name = EXCLUDED.first_name,
            last_name = EXCLUDED.last_name,
            is_linked = TRUE,
            last_seen_at = NOW()
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at;
        `,
        [String(tgId), username || null, firstName || null, lastName || null]
    );
    return res.rows?.[0] || null;
};

export const markTgUserLinked = async (tgId) => {
    if (!tgId) return;
    await query(
        `UPDATE tg_users SET is_linked = TRUE, last_seen_at = NOW() WHERE chat_id = $1`,
        [String(tgId)]
    );
};

export const getTgUserById = async (tgId) => {
    if (!tgId) return null;
    const res = await query(
        `
        SELECT chat_id, username, first_name, last_name, contact_phone, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason, is_linked
        FROM tg_users
        WHERE chat_id = $1;
        `,
        [String(tgId)]
    );
    return res.rows?.[0] || null;
};

export const updateTgUserContactPhone = async (tgId, phone) => {
    if (!tgId) return null;
    const normalized = String(phone || '').trim() || null;
    const res = await query(
        `
        UPDATE tg_users
        SET contact_phone = $2,
            last_seen_at = NOW()
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, contact_phone, roles, subscription_end, subscription_plan_code, created_at;
        `,
        [String(tgId), normalized]
    );
    return res.rows?.[0] || null;
};

export const getCustomQuestionSession = async (chatId) => {
    if (!chatId) return null;
    const res = await query(
        `
        SELECT chat_id, plan_code, state, contact_phone, created_at, updated_at
        FROM tg_custom_question_sessions
        WHERE chat_id = $1
        LIMIT 1;
        `,
        [String(chatId)]
    );
    return res.rows?.[0] || null;
};

export const startCustomQuestionSession = async ({ chatId, planCode = null }) => {
    if (!chatId) return null;
    const res = await query(
        `
        INSERT INTO tg_custom_question_sessions(chat_id, plan_code, state, contact_phone, created_at, updated_at)
        VALUES($1, $2, 'awaiting_contact', NULL, NOW(), NOW())
        ON CONFLICT (chat_id) DO UPDATE
        SET plan_code = COALESCE(EXCLUDED.plan_code, tg_custom_question_sessions.plan_code),
            state = 'awaiting_contact',
            contact_phone = NULL,
            updated_at = NOW()
        RETURNING chat_id, plan_code, state, contact_phone, created_at, updated_at;
        `,
        [String(chatId), planCode ? String(planCode) : null]
    );
    return res.rows?.[0] || null;
};

export const advanceCustomQuestionSessionToQuestion = async ({ chatId, contactPhone = null }) => {
    if (!chatId) return null;
    const normalized = String(contactPhone || '').trim() || null;
    const res = await query(
        `
        UPDATE tg_custom_question_sessions
        SET state = 'awaiting_question',
            contact_phone = COALESCE($2, contact_phone),
            updated_at = NOW()
        WHERE chat_id = $1
        RETURNING chat_id, plan_code, state, contact_phone, created_at, updated_at;
        `,
        [String(chatId), normalized]
    );
    return res.rows?.[0] || null;
};

export const clearCustomQuestionSession = async (chatId) => {
    if (!chatId) return;
    await query(
        `
        DELETE FROM tg_custom_question_sessions
        WHERE chat_id = $1;
        `,
        [String(chatId)]
    );
};

export const createCustomQuestionRequest = async ({ chatId, planCode = null, contactPhone = null, questionText }) => {
    if (!chatId) return null;
    const text = String(questionText || '').trim();
    if (!text) return null;
    const userRes = await query(
        `
        SELECT chat_id, username, first_name, last_name, subscription_plan_code, contact_phone
        FROM tg_users
        WHERE chat_id = $1
        LIMIT 1;
        `,
        [String(chatId)]
    );
    const user = userRes?.rows?.[0] || null;
    const finalPlanCode = String(planCode || user?.subscription_plan_code || '').trim() || null;
    const finalPhone = String(contactPhone || user?.contact_phone || '').trim() || null;
    const res = await query(
        `
        INSERT INTO tg_custom_questions(chat_id, subscription_plan_code, username_snapshot, first_name_snapshot, last_name_snapshot, contact_phone, question_text, status)
        VALUES($1, $2, $3, $4, $5, $6, $7, 'new')
        RETURNING id, chat_id, subscription_plan_code, username_snapshot, first_name_snapshot, last_name_snapshot, contact_phone, question_text, status, created_at, notified_at;
        `,
        [
            String(chatId),
            finalPlanCode,
            user?.username || null,
            user?.first_name || null,
            user?.last_name || null,
            finalPhone,
            text,
        ]
    );
    return res.rows?.[0] || null;
};

export const markCustomQuestionRequestNotified = async (id) => {
    if (!Number.isFinite(Number(id))) return null;
    const res = await query(
        `
        UPDATE tg_custom_questions
        SET notified_at = NOW()
        WHERE id = $1
        RETURNING id, notified_at;
        `,
        [Number(id)]
    );
    return res.rows?.[0] || null;
};

export const listTgUsers = async (limit = 200, offset = 0, q = '', filters = {}) => {
    const queryText = String(q || '').trim().toLowerCase();
    const audience = String(filters?.audience || 'all').trim().toLowerCase();
    const autoRenew = String(filters?.autoRenew || 'all').trim().toLowerCase();
    const where = [];
    const params = [];
    if (queryText) {
        params.push(`%${queryText}%`);
        where.push(`(
            LOWER(COALESCE(username,'')) LIKE $${params.length}
            OR LOWER(COALESCE(first_name,'')) LIKE $${params.length}
            OR LOWER(COALESCE(last_name,'')) LIKE $${params.length}
            OR CAST(chat_id AS TEXT) LIKE $${params.length}
        )`);
    }
    if (audience === 'subscribers') {
        where.push(`subscription_end IS NOT NULL AND subscription_end >= NOW()`);
    } else if (audience === 'expired') {
        where.push(`subscription_end IS NOT NULL AND subscription_end < NOW()`);
    } else if (audience === 'nonsubscribers') {
        where.push(`subscription_end IS NULL`);
    }
    if (autoRenew === 'enabled') {
        where.push(`auto_renew_enabled = TRUE`);
    } else if (autoRenew === 'disabled') {
        where.push(`COALESCE(auto_renew_enabled, FALSE) = FALSE`);
    } else if (autoRenew === 'failed') {
        where.push(`(
            COALESCE(auto_renew_last_charge_status, '') ILIKE '%fail%'
            OR COALESCE(auto_renew_subscription_status, '') ILIKE '%fail%'
            OR COALESCE(auto_renew_last_error, '') <> ''
        )`);
    }
    const limitParam = params.length + 1;
    params.push(Number(limit));
    const offsetParam = params.length + 1;
    params.push(Number(offset));
    const res = await query(
        `
        SELECT chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason, is_linked,
               COALESCE((
                    SELECT jsonb_agg(to_jsonb(payment_row) ORDER BY payment_row.created_at DESC)
                    FROM (
                        SELECT ps.id,
                               ps.plan_code,
                               ps.product_type,
                               ps.provider,
                               ps.status,
                               ps.auto_renew_requested,
                               ps.recurring_status,
                               ps.provider_invoice_id,
                               ps.provider_subscription_id,
                               ps.created_at,
                               ps.updated_at,
                               pay.amount,
                               pay.currency,
                               pay.status AS payment_status,
                               pay.created_at AS payment_created_at
                        FROM payment_sessions ps
                        LEFT JOIN LATERAL (
                            SELECT amount, currency, status, created_at
                            FROM payments p
                            WHERE p.session_id = ps.id
                            ORDER BY p.created_at DESC
                            LIMIT 1
                        ) pay ON TRUE
                        WHERE ps.user_id = tg_users.chat_id::text
                        ORDER BY ps.created_at DESC
                        LIMIT 5
                    ) payment_row
               ), '[]'::jsonb) AS recent_payments
        FROM tg_users
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY last_seen_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT $${limitParam} OFFSET $${offsetParam};
        `,
        params
    );
    return res.rows || [];
};

export const banTgUser = async ({ tgId, reason, days }) => {
    const d = Number(days) || 0;
    const hasUntil = d > 0;
    const res = await query(
        `
        UPDATE tg_users
        SET is_banned = TRUE,
            banned_reason = $2,
            banned_until = ${hasUntil ? "NOW() + ($3 || ' days')::interval" : "NULL"},
            last_seen_at = NOW()
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, created_at, is_banned, banned_until, banned_reason;
        `,
        hasUntil ? [String(tgId), reason || null, String(d)] : [String(tgId), reason || null]
    );
    return res.rows?.[0] || null;
};

export const unbanTgUser = async (tgId) => {
    const res = await query(
        `
        UPDATE tg_users
        SET is_banned = FALSE,
            banned_reason = NULL,
            banned_until = NULL
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, created_at, is_banned, banned_until, banned_reason;
        `,
        [String(tgId)]
    );
    return res.rows?.[0] || null;
};

export const updateTgUserRoles = async (tgId, roles = []) => {
    const clean = Array.isArray(roles)
        ? roles.map(r => String(r || '').trim().toLowerCase()).filter(Boolean)
        : [];
    const res = await query(
        `
        UPDATE tg_users
        SET roles = $2::text[]
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, created_at, is_banned, banned_until, banned_reason;
        `,
        [String(tgId), clean]
    );
    return res.rows?.[0] || null;
};

export const updateTgUserSubscription = async ({ tgId, days = 0, until = null, clear = false }) => {
    if (!tgId) return null;
    if (clear) {
        const res = await query(
            `
            UPDATE tg_users
            SET subscription_end = NULL,
                subscription_plan_code = NULL,
                auto_renew_enabled = FALSE,
                auto_renew_provider = NULL,
                auto_renew_card_token = NULL,
                auto_renew_next_charge_at = NULL,
                auto_renew_subscription_id = NULL,
                auto_renew_subscription_status = 'disabled',
                auto_renew_last_error = NULL
            WHERE chat_id = $1
            RETURNING chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason;
            `,
            [String(tgId)]
        );
        return res.rows?.[0] || null;
    }
    if (until) {
        const res = await query(
            `
            UPDATE tg_users
            SET subscription_end = $2
            WHERE chat_id = $1
            RETURNING chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason;
            `,
            [String(tgId), new Date(until)]
        );
        return res.rows?.[0] || null;
    }
    const d = Number(days) || 0;
    if (d <= 0) return null;
    const res = await query(
        `
        UPDATE tg_users
        SET subscription_end = (
            CASE
                WHEN subscription_end IS NOT NULL AND subscription_end > NOW()
                    THEN subscription_end + ($2 || ' days')::interval
                ELSE NOW() + ($2 || ' days')::interval
            END
        )
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason;
        `,
        [String(tgId), String(d)]
    );
    return res.rows?.[0] || null;
};

export const updateTgUserAutoRenew = async ({ tgId, enabled, consentAt, provider = null, cardToken = null, lastChargeAt = null, lastChargeStatus = null, lastError = null, nextChargeAt = null, planCode = null, clearCardToken = false, subscriptionId = null, subscriptionStatus = null }) => {
    if (!tgId) return null;
    const res = await query(
        `
        UPDATE tg_users
        SET auto_renew_enabled = COALESCE($2, auto_renew_enabled),
            auto_renew_consent_at = COALESCE($3, auto_renew_consent_at),
            auto_renew_provider = COALESCE($4, auto_renew_provider),
            auto_renew_card_token = CASE WHEN $10 THEN NULL ELSE COALESCE($5, auto_renew_card_token) END,
            auto_renew_last_charge_at = COALESCE($6, auto_renew_last_charge_at),
            auto_renew_last_charge_status = COALESCE($7, auto_renew_last_charge_status),
            auto_renew_last_error = COALESCE($8, auto_renew_last_error),
            auto_renew_next_charge_at = COALESCE($9, auto_renew_next_charge_at),
            subscription_plan_code = COALESCE($11, subscription_plan_code),
            auto_renew_subscription_id = COALESCE($12, auto_renew_subscription_id),
            auto_renew_subscription_status = COALESCE($13, auto_renew_subscription_status)
        WHERE chat_id = $1
        RETURNING chat_id, username, first_name, last_name, roles, subscription_end, subscription_plan_code, auto_renew_enabled, auto_renew_consent_at, auto_renew_provider, auto_renew_card_token, auto_renew_last_charge_at, auto_renew_last_charge_status, auto_renew_last_error, auto_renew_next_charge_at, auto_renew_subscription_id, auto_renew_subscription_status, created_at, is_banned, banned_until, banned_reason, is_linked;
        `,
        [
            String(tgId),
            typeof enabled === 'boolean' ? enabled : null,
            consentAt ? new Date(consentAt) : null,
            provider,
            cardToken,
            lastChargeAt ? new Date(lastChargeAt) : null,
            lastChargeStatus,
            lastError,
            nextChargeAt ? new Date(nextChargeAt) : null,
            Boolean(clearCardToken),
            planCode,
            subscriptionId,
            subscriptionStatus,
        ]
    );
    return res.rows?.[0] || null;
};

export const createLinkToken = async (chatId, ttlMinutes = 60) => {
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

    await query(
        `
        INSERT INTO tg_link_tokens(token, chat_id, expires_at)
        VALUES($1, $2, $3);
        `,
        [token, String(chatId), expiresAt]
    );

    return token;
};

export const consumeLinkToken = async (token) => {
    if (!token) return null;
    const res = await query(
        `
        SELECT token, chat_id, created_at, used_at, expires_at
        FROM tg_link_tokens
        WHERE token = $1;
        `,
        [String(token)]
    );

    const row = res.rows[0];
    if (!row) return null;

    if (row.used_at) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;

    await query(
        `
        UPDATE tg_link_tokens
        SET used_at = NOW()
        WHERE token = $1;
        `,
        [String(token)]
    );

    return {
        token: row.token,
        chat_id: String(row.chat_id),
    };
};

const TG_SAVED_SEARCHES_LIMIT_PER_CHAT = 10;

const insertSavedSearchTx = async (client, { chatId, title, filters, selectedLocation, polygonFeature }) => {
    const cid = String(chatId);
    const maxRes = await client.query(`SELECT MAX(id::bigint) AS max_id FROM properties;`);
    const lastCheckedId = String(maxRes?.rows?.[0]?.max_id || '0');

    await client.query(
        `
        UPDATE tg_saved_searches
        SET active = FALSE
        WHERE chat_id = $1
          AND deleted_at IS NULL
          AND active = TRUE;
        `,
        [cid]
    );

    const res = await client.query(
        `
        INSERT INTO tg_saved_searches(chat_id, title, filters, selected_location, polygon_feature, active, last_checked_property_id)
        VALUES($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, TRUE, $6)
        RETURNING id;
        `,
        [cid, title || null, JSON.stringify(filters || {}), JSON.stringify(selectedLocation || null), JSON.stringify(polygonFeature || null), lastCheckedId]
    );

    await client.query(
        `
        WITH overflow AS (
            SELECT id
            FROM tg_saved_searches
            WHERE chat_id = $1
              AND deleted_at IS NULL
            ORDER BY active DESC, id DESC
            OFFSET $2
        )
        DELETE FROM tg_saved_searches
        WHERE id IN (SELECT id FROM overflow);
        `,
        [cid, TG_SAVED_SEARCHES_LIMIT_PER_CHAT]
    );

    return res.rows[0]?.id || null;
};

export const createSavedSearch = async ({ chatId, title, filters, selectedLocation, polygonFeature }) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const searchId = await insertSavedSearchTx(client, { chatId, title, filters, selectedLocation, polygonFeature });
        await client.query('COMMIT');
        return searchId;
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        throw e;
    } finally {
        client.release();
    }
};

export const createSharedSavedSearchOnce = async ({ token, chatId, title, filters, selectedLocation, polygonFeature }) => {
    const cleanToken = String(token || '').trim();
    const cid = String(chatId || '').trim();
    if (!cleanToken || !cid) return { searchId: null, created: false };
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(
            `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2));`,
            [cleanToken, cid]
        );
        const existing = await client.query(
            `
            SELECT search_id
            FROM tg_shared_search_claims
            WHERE token = $1 AND chat_id = $2
            LIMIT 1;
            `,
            [cleanToken, cid]
        );
        const existingId = Number(existing.rows?.[0]?.search_id || 0);
        if (Number.isFinite(existingId) && existingId > 0) {
            await client.query('COMMIT');
            return { searchId: existingId, created: false };
        }

        const searchId = await insertSavedSearchTx(client, { chatId: cid, title, filters, selectedLocation, polygonFeature });
        if (!searchId) {
            await client.query('ROLLBACK');
            return { searchId: null, created: false };
        }

        await client.query(
            `
            INSERT INTO tg_shared_search_claims(token, chat_id, search_id)
            VALUES($1, $2, $3);
            `,
            [cleanToken, cid, Number(searchId)]
        );
        await client.query('COMMIT');
        return { searchId: Number(searchId), created: true };
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { }
        throw e;
    } finally {
        client.release();
    }
};

export const listSavedSearches = async (chatId) => {
    const res = await query(
        `
        SELECT id, title, filters, selected_location, polygon_feature, active, created_at
        FROM tg_saved_searches
        WHERE chat_id = $1 AND deleted_at IS NULL
        ORDER BY active DESC, id DESC;
        `,
        [String(chatId)]
    );
    return res.rows;
};

export const deleteSavedSearch = async (chatId, searchId) => {
    await query(
        `
        UPDATE tg_saved_searches
        SET deleted_at = NOW(), active = FALSE
        WHERE id = $1 AND chat_id = $2;
        `,
        [Number(searchId), String(chatId)]
    );
};

export const getSavedSearch = async (chatId, searchId) => {
    const res = await query(
        `
        SELECT id, title, filters, selected_location, polygon_feature, polygon_preview_file_id, active, last_checked_property_id
        FROM tg_saved_searches
        WHERE id = $1 AND chat_id = $2 AND deleted_at IS NULL;
        `,
        [Number(searchId), String(chatId)]
    );
    return res.rows[0] || null;
};

// Persists the Telegram file_id for a search's polygon zone preview photo
// after the first successful send, so later views of the same search reuse
// it instead of re-requesting a fresh image from Mapbox.
export const setSearchPolygonPreviewFileId = async (searchId, fileId) => {
    await query(
        `
        UPDATE tg_saved_searches
        SET polygon_preview_file_id = $2
        WHERE id = $1;
        `,
        [Number(searchId), String(fileId || '')]
    );
};

export const setSearchLastCheckedId = async (searchId, lastId) => {
    await query(
        `
        UPDATE tg_saved_searches
        SET last_checked_property_id = $2
        WHERE id = $1;
        `,
        [Number(searchId), String(lastId || '0')]
    );
};

export const setSavedSearchActive = async (searchId, active) => {
    await query(
        `
        UPDATE tg_saved_searches
        SET active = $2
        WHERE id = $1;
        `,
        [Number(searchId), Boolean(active)]
    );
};

export const activateSavedSearchExclusive = async (chatId, searchId) => {
    await query(
        `
        UPDATE tg_saved_searches
        SET active = CASE WHEN id = $1 THEN TRUE ELSE FALSE END
        WHERE chat_id = $2
          AND deleted_at IS NULL;
        `,
        [Number(searchId), String(chatId)]
    );
};

export const addSearchSent = async (searchId, propertyId) => {
    await query(
        `
        INSERT INTO tg_search_sent(search_id, property_id)
        VALUES($1, $2)
        ON CONFLICT DO NOTHING;
        `,
        [Number(searchId), String(propertyId)]
    );
};

export const wasSearchSent = async (searchId, propertyId) => {
    const res = await query(
        `
        SELECT 1
        FROM tg_search_sent
        WHERE search_id = $1 AND property_id = $2;
        `,
        [Number(searchId), String(propertyId)]
    );
    return res.rowCount > 0;
};

export const listActiveSearches = async () => {
    const res = await query(
        `
        SELECT DISTINCT ON (chat_id)
            id, chat_id, filters, selected_location, polygon_feature, last_checked_property_id
        FROM tg_saved_searches
        WHERE active = TRUE AND deleted_at IS NULL
        ORDER BY chat_id, id DESC;
        `
    );
    return res.rows;
};

export const toggleFavorite = async (chatId, propertyId) => {
    const exists = await query(
        `
        SELECT 1 FROM tg_favorites WHERE chat_id = $1 AND property_id = $2;
        `,
        [String(chatId), String(propertyId)]
    );

    if (exists.rowCount > 0) {
        await query(
            `
            DELETE FROM tg_favorites WHERE chat_id = $1 AND property_id = $2;
            `,
            [String(chatId), String(propertyId)]
        );
        return false;
    }

    await query(
        `
        INSERT INTO tg_favorites(chat_id, property_id)
        VALUES($1, $2)
        ON CONFLICT DO NOTHING;
        `,
        [String(chatId), String(propertyId)]
    );
    return true;
};

export const listFavorites = async (chatId) => {
    const res = await query(
        `
        SELECT property_id
        FROM tg_favorites
        WHERE chat_id = $1
        ORDER BY created_at DESC
        LIMIT 200;
        `,
        [String(chatId)]
    );
    return res.rows.map((r) => String(r.property_id));
};

export const createPendingSearchToken = async ({ filters, selectedLocation, polygonFeature, title }, ttlMinutes = 60) => {
    const token = crypto.randomBytes(20).toString('hex');
    const ttl = Number(ttlMinutes);
    const expiresAt = Number.isFinite(ttl) && ttl > 0
        ? new Date(Date.now() + ttl * 60 * 1000)
        : null;
    const payload = {
        filters: filters || {},
        selectedLocation: selectedLocation || null,
        polygonFeature: polygonFeature || null,
        title: title || null,
    };
    await query(
        `
        INSERT INTO tg_pending_search_tokens(token, payload, expires_at)
        VALUES($1, $2::jsonb, $3);
        `,
        [token, JSON.stringify(payload), expiresAt]
    );
    return token;
};

export const getPendingSearchTokenPayload = async (token) => {
    if (!token) return null;
    const res = await query(
        `
        SELECT token, payload, expires_at
        FROM tg_pending_search_tokens
        WHERE token = $1;
        `,
        [String(token)]
    );

    const row = res.rows?.[0];
    if (!row) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
    return row.payload || null;
};

export const consumePendingSearchToken = async (token) => {
    if (!token) return null;
    const res = await query(
        `
        SELECT token, payload, used_at, expires_at
        FROM tg_pending_search_tokens
        WHERE token = $1;
        `,
        [String(token)]
    );

    const row = res.rows?.[0];
    if (!row) {
        console.log(`[TG] consumePendingSearchToken: token not found in DB (token=${String(token).slice(0, 8)}...)`);
        return null;
    }
    if (row.used_at) {
        console.log(`[TG] consumePendingSearchToken: token already used at ${row.used_at} (token=${String(token).slice(0, 8)}...)`);
        return null;
    }
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
        console.log(`[TG] consumePendingSearchToken: token expired at ${row.expires_at} (token=${String(token).slice(0, 8)}...)`);
        return null;
    }

    await query(
        `
        UPDATE tg_pending_search_tokens
        SET used_at = NOW()
        WHERE token = $1;
        `,
        [String(token)]
    );

    return row.payload || null;
};

export const addFavorites = async (chatId, ids = []) => {
    const clean = Array.isArray(ids)
        ? Array.from(new Set(ids.map((x) => String(x || '').trim()).filter(Boolean)))
        : [];
    if (clean.length === 0) return [];
    await query(
        `
        INSERT INTO tg_favorites(chat_id, property_id)
        SELECT $1, unnest($2::text[])
        ON CONFLICT DO NOTHING;
        `,
        [String(chatId), clean]
    );
    return clean;
};

// ============ REFERRAL SYSTEM ============

const generateReferralCode = (chatId, attempt = 0) => {
    const seed = attempt > 0
        ? `${String(chatId)}:${attempt}:${crypto.randomBytes(4).toString('hex')}`
        : String(chatId);
    const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 8).toUpperCase();
    return hash;
};

export const ensureUserReferralCode = async (chatId) => {
    const cid = String(chatId);
    const res = await query(`SELECT referral_code FROM tg_users WHERE chat_id = $1`, [cid]);
    const existing = res?.rows?.[0]?.referral_code;
    if (existing) return existing;

    for (let attempt = 0; attempt < 10; attempt += 1) {
        const code = generateReferralCode(cid, attempt);
        try {
            const updateRes = await query(
                `UPDATE tg_users
                 SET referral_code = $1
                 WHERE chat_id = $2 AND referral_code IS NULL
                 RETURNING referral_code`,
                [code, cid]
            );
            const assigned = updateRes?.rows?.[0]?.referral_code;
            if (assigned) return assigned;
            const rereadRes = await query(`SELECT referral_code FROM tg_users WHERE chat_id = $1`, [cid]);
            const reread = rereadRes?.rows?.[0]?.referral_code;
            if (reread) return reread;
        } catch (err) {
            if (String(err?.code || '') !== '23505') throw err;
        }
    }

    throw new Error(`Failed to allocate referral code for chat_id=${cid}`);
};

export const getUserReferralCode = async (chatId) => {
    const res = await query(`SELECT referral_code FROM tg_users WHERE chat_id = $1`, [String(chatId)]);
    return res?.rows?.[0]?.referral_code || null;
};

export const setUserReferredBy = async (chatId, referrerId) => {
    if (String(chatId) === String(referrerId)) return false;
    const res = await query(
        `UPDATE tg_users SET referred_by = $1 WHERE chat_id = $2 AND referred_by IS NULL`,
        [String(referrerId), String(chatId)]
    );
    if (res?.rowCount > 0) {
        await query(
            `INSERT INTO tg_referrals(referrer_id, referred_id) VALUES($1, $2)
             ON CONFLICT (referred_id) DO NOTHING`,
            [String(referrerId), String(chatId)]
        );
        return true;
    }
    return false;
};

export const getReferrerId = async (chatId) => {
    const res = await query(`SELECT referred_by FROM tg_users WHERE chat_id = $1`, [String(chatId)]);
    return res?.rows?.[0]?.referred_by || null;
};

export const addReferralBalance = async (chatId, amount) => {
    const amt = Math.max(0, Math.floor(Number(amount) || 0));
    if (amt <= 0) return 0;
    await query(
        `UPDATE tg_users SET referral_balance = COALESCE(referral_balance, 0) + $1 WHERE chat_id = $2`,
        [amt, String(chatId)]
    );
    return amt;
};

export const getReferralBalance = async (chatId) => {
    const res = await query(`SELECT referral_balance FROM tg_users WHERE chat_id = $1`, [String(chatId)]);
    return Number(res?.rows?.[0]?.referral_balance) || 0;
};

export const getReferralStats = async (chatId) => {
    const res = await query(
        `
        SELECT 
            COUNT(*) as total_referrals,
            COALESCE(u.referral_balance, 0) as balance
        FROM tg_referrals r
        JOIN tg_users u ON u.chat_id = $1
        WHERE r.referrer_id = $1
        GROUP BY u.referral_balance
        `,
        [String(chatId)]
    );
    const row = res?.rows?.[0];
    return {
        totalReferrals: Number(row?.total_referrals) || 0,
        balance: Number(row?.balance) || 0,
    };
};

export const getReferredByStats = async (chatId) => {
    const res = await query(
        `
        SELECT referrer_id FROM tg_referrals WHERE referred_id = $1 LIMIT 1
        `,
        [String(chatId)]
    );
    return res?.rows?.[0]?.referrer_id || null;
};

export const findReferrerByCode = async (code) => {
    if (!code) return null;
    const res = await query(
        `SELECT chat_id FROM tg_users WHERE referral_code = $1 LIMIT 1`,
        [String(code).toUpperCase()]
    );
    return res?.rows?.[0]?.chat_id || null;
};
