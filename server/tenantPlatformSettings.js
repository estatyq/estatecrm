import { query } from './db.js';

/**
 * Tenant platform settings — Phase 1 White-Label.
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md → "Data Models"
 * → "Платформенні налаштування" for the full schema.
 *
 * This file is Task 1.9 of the implementation plan and is intentionally
 * narrow in scope: schema bootstrap + idempotent seed of default values.
 * Reading/writing endpoints land in later tasks (Req 19 — admin pricing
 * UI) once the auth shim and creator-only middleware are wired.
 *
 * Two tables live here because they share the same domain (creator-only
 * platform-wide config + platform-level ad impressions) and are gated by
 * the same `creator` role:
 *
 *  - `tenant_platform_settings` — key/JSONB store for tier-escalation,
 *    package prices, yearly discount, platform ads toggles, reserved
 *    slug list, and ads consent copy. Values are JSONB so that string,
 *    number, boolean and array payloads all round-trip without a custom
 *    value_type column.
 *
 *  - `tenant_ads_impressions` — per-tenant daily impression counter
 *    surfaced via `GET /api/admin/ads/impressions` (Req 16.6).
 *
 * Seed values come straight from Req 16.1, 17.10, 18.1, 19.1, 21.1 and
 * the design.md seed block. Each seed is INSERT ... ON CONFLICT DO
 * NOTHING so operator overrides through the admin UI are preserved
 * across restarts.
 *
 * _Requirements: 16.1, 17.10, 18.1, 19.1, 21.1_
 */

let tablesReady = false;

// Seed defaults keyed per design.md "Платформенні налаштування" + Req 16.1,
// 17.10, 18.1, 21.1. Keep this array as the single source of truth — the
// smoke tests (design.md §Smoke tests) iterate it to assert that all keys
// are present at boot.
const DEFAULT_SETTINGS = [
    // Req 18.1 — tier escalation threshold + flat surcharge.
    ['tier_escalation_threshold', 10000],
    ['tier_escalation_monthly_surcharge_uah', 300],
    // Req 17.10 — yearly prepay discount (25% per clarification).
    ['yearly_prepay_discount_percent', 25],
    // Req 21.1 — package prices for Pro / Ultra.
    ['plan_pro_monthly_uah', 2000],
    ['plan_ultra_monthly_uah', 3500],
    // Req 16.1 — platform ads toggle + provider.
    ['platform_ads_enabled', false],
    ['platform_ads_provider', 'adsense'],
    ['ads_consent_text', 'Ми можемо показувати рекламні матеріали платформи без збору персональних даних.'],
    // Req 3 / 6.6 — reserved slugs list (kept as JSON array so it can be
    // edited through the admin UI without a migration).
    ['reserved_slugs', [
        'www', 'api', 'admin', 'app', 'static', 'cdn', 'mail', 'blog',
        'help', 'support', 'crm', 'auth', 'login', 'oauth', 'telegram',
        'bot', 'ws', 'status'
    ]],
];

export const ensurePlatformSettingsTable = async () => {
    if (tablesReady) return;

    // `value` is JSONB so that number / string / boolean / array seeds
    // share one column without ad-hoc parsing. The admin UI (Req 19.1)
    // enforces per-key types on write; DB-level validation would tie our
    // hands when new keys are added through the admin page.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_platform_settings (
            key TEXT PRIMARY KEY,
            value JSONB NOT NULL,
            updated_by BIGINT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    // Idempotent seed. ON CONFLICT DO NOTHING preserves any creator-driven
    // edits (`updated_by` + `updated_at` stay intact on restart).
    for (const [key, value] of DEFAULT_SETTINGS) {
        await query(
            `INSERT INTO tenant_platform_settings (key, value)
             VALUES ($1, $2::jsonb)
             ON CONFLICT (key) DO NOTHING`,
            [key, JSON.stringify(value)]
        );
    }

    // Platform-wide ad impression counter (Req 16.6). Keyed by
    // (tenant_id, impression_date) so the daily roll-up is a plain
    // INSERT ... ON CONFLICT (tenant_id, impression_date) DO UPDATE
    // SET impressions = impressions + EXCLUDED.impressions.
    await query(`
        CREATE TABLE IF NOT EXISTS tenant_ads_impressions (
            tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            impression_date DATE NOT NULL,
            impressions INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (tenant_id, impression_date)
        );
    `);
    await query(`
        CREATE INDEX IF NOT EXISTS tenant_ads_impressions_date_idx
            ON tenant_ads_impressions(impression_date);
    `);

    tablesReady = true;
};

// Keys (and their default values) that `ensurePlatformSettingsTable` seeds
// on boot. Exported so smoke tests and the admin UI can enumerate the
// canonical list without re-deriving it.
export const PLATFORM_SETTING_DEFAULTS = Object.freeze(
    Object.fromEntries(DEFAULT_SETTINGS.map(([k, v]) => [k, v]))
);

/**
 * Read a subset of platform settings by key. Values come back already
 * decoded (JSONB → native JS). For each requested key the callers get
 * either the stored value, or the seed default if the row is missing
 * (should not happen in practice — seeds are idempotent on every boot —
 * but the fallback keeps the admin read endpoint robust against a
 * freshly-booted DB that hasn't run `ensurePlatformSettingsTable` yet).
 *
 * Used by `server/adminTenantPricingRoutes.js` (task 23.1) for
 * `GET /api/admin/tenant-pricing` and `GET /api/admin/tenant-plans`.
 *
 * @param {string[]} keys — canonical keys to fetch.
 * @returns {Promise<Record<string, unknown>>}
 */
export const getPlatformSettings = async (keys) => {
    if (!Array.isArray(keys) || keys.length === 0) return {};
    const { rows } = await query(
        `SELECT key, value
           FROM tenant_platform_settings
          WHERE key = ANY($1::text[])`,
        [keys],
    );
    const byKey = Object.create(null);
    for (const row of rows) byKey[row.key] = row.value;
    const out = {};
    for (const k of keys) {
        out[k] = Object.prototype.hasOwnProperty.call(byKey, k)
            ? byKey[k]
            : (Object.prototype.hasOwnProperty.call(PLATFORM_SETTING_DEFAULTS, k)
                ? PLATFORM_SETTING_DEFAULTS[k]
                : null);
    }
    return out;
};

/**
 * Atomically update a set of platform settings and log the change to
 * `admin_audit_log` in the same transaction (Property 30 — critical
 * config changes and their audit record commit together).
 *
 * `updates` is a plain `{key: value}` map; values are JSON-encoded into
 * the JSONB column. Each entry produces one audit row keyed by the
 * setting name, with `previous`/`next` in the meta payload so the audit
 * log replays the change history.
 *
 * Caller is responsible for semantic validation (e.g. "threshold must
 * be integer >= 0"); this helper only persists what it is given.
 *
 * @param {Record<string, unknown>} updates
 * @param {{actorTgId?: (number|string|null), actorRole?: string, action?: string}} [actor]
 * @returns {Promise<Record<string, unknown>>} — the new values.
 */
export const updatePlatformSettings = async (updates, actor = {}) => {
    const entries = Object.entries(updates || {});
    if (entries.length === 0) return {};

    const { pool } = await import('./db.js');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Read current values for audit diff.
        const keys = entries.map(([k]) => k);
        const current = await client.query(
            `SELECT key, value
               FROM tenant_platform_settings
              WHERE key = ANY($1::text[])
              FOR UPDATE`,
            [keys],
        );
        const prev = Object.create(null);
        for (const row of current.rows) prev[row.key] = row.value;

        const written = {};
        for (const [key, value] of entries) {
            await client.query(
                `INSERT INTO tenant_platform_settings (key, value, updated_by, updated_at)
                 VALUES ($1, $2::jsonb, $3, NOW())
                 ON CONFLICT (key) DO UPDATE
                   SET value = EXCLUDED.value,
                       updated_by = EXCLUDED.updated_by,
                       updated_at = NOW()`,
                [
                    key,
                    JSON.stringify(value),
                    actor.actorTgId != null ? Number(actor.actorTgId) || null : null,
                ],
            );
            written[key] = value;

            const previous = Object.prototype.hasOwnProperty.call(prev, key)
                ? prev[key]
                : (Object.prototype.hasOwnProperty.call(PLATFORM_SETTING_DEFAULTS, key)
                    ? PLATFORM_SETTING_DEFAULTS[key]
                    : null);

            await client.query(
                `INSERT INTO admin_audit_log
                    (actor_id, actor_role, action, entity_type, entity_id, meta)
                 VALUES ($1, $2, $3, 'tenant_platform_setting', $4, $5::jsonb)`,
                [
                    actor.actorTgId != null ? String(actor.actorTgId) : null,
                    actor.actorRole || 'creator',
                    actor.action || 'tenant_platform_setting_changed',
                    key,
                    JSON.stringify({ key, previous, next: value }),
                ],
            );
        }

        await client.query('COMMIT');
        return written;
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        throw err;
    } finally {
        client.release();
    }
};
