import fs from 'node:fs/promises';
import path from 'node:path';
import { query, pool } from './db.js';

/**
 * Tenant branding module — Phase 1 White-Label.
 *
 * See /.kiro/specs/realtor-white-label-crm/design.md for the full design.
 *
 * Owns the single `tenant_branding` row per tenant. Public surface:
 *   - `ensureBrandingTables()` — idempotent schema bootstrap (task 1.4).
 *   - `getBranding(tenantId)`  — reader that falls back to
 *     `tenants.display_name` when the branding row hasn't been created yet,
 *     so the UI always has a non-null display name to render (task 16.1).
 *   - `updateBranding(tenantId, input, opts)` — PATCH-shaped, atomic,
 *     all-or-nothing validator + upserter (task 16.1).
 *
 * Logo and banner upload (`uploadLogo`, `uploadBanner`) are intentionally
 * left out of this task — they require `multer`/MIME plumbing and live in
 * tasks 16.2 / 16.3 per `tasks.md`.
 *
 * Keeping the module flat (no ORM) matches `server/crm.js` and keeps
 * migrations trivial to reason about against a scratch Postgres.
 *
 * _Requirements: 8.1, 8.4, 8.5, 8.6, 15.2, 15.4, 15.5, 15.7_
 */

let tablesReady = false;

export const ensureBrandingTables = async () => {
    if (tablesReady) return;

    await query(`
        CREATE TABLE IF NOT EXISTS tenant_branding (
            tenant_id BIGINT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
            display_name TEXT NOT NULL,
            logo_url TEXT,
            accent_color TEXT,
            theme_code TEXT NOT NULL DEFAULT 'mapest_classic'
                CHECK (theme_code IN ('mapest_classic','premium_dark','light_minimal')),
            palette_preset TEXT,
            banner_url TEXT,
            filters_visible JSONB NOT NULL DEFAULT 'null'::jsonb,
            ads_consent_text TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
    `);

    tablesReady = true;
};

// ---------------------------------------------------------------------------
// Validation constants
// ---------------------------------------------------------------------------

/**
 * Allowed theme codes (Requirement 15.1, 15.4). Kept as a `Set` for O(1)
 * membership checks and exported for property tests / UI whitelisting.
 */
export const ALLOWED_THEME_CODES = Object.freeze([
    'mapest_classic',
    'premium_dark',
    'light_minimal',
]);

/**
 * Whitelist of filter group codes allowed in `filters_visible`
 * (Requirement 15.5). Any code outside this set is rejected with
 * `invalid_filters_visible`. `null` is valid and means "use default set"
 * per Requirement 15.7.
 */
export const ALLOWED_FILTER_CODES = Object.freeze([
    'transaction',
    'type',
    'rooms',
    'price',
    'area',
    'city',
    'district',
    'microdistrict',
    'metro',
    'newbuild',
    'pets',
    'furniture',
]);

/** Per Requirement 8.5 — six hex digits, case-insensitive; used as-is. */
const ACCENT_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

// ---------------------------------------------------------------------------
// Pure validators
// ---------------------------------------------------------------------------
//
// Each validator returns the canonical error code (string) on failure or
// `null` on success. This lets `updateBranding` run all of them, collect
// every failure, and reject the request atomically — Requirement 8.6:
// "часткові або невалідовані оновлення NEVER не застосовуються".

/**
 * `display_name` must be a string of length 2..64 inclusive after trim.
 * Whitespace-only strings fail. Non-string inputs fail.
 *
 * _Requirement 8.4_
 */
export const validateDisplayName = (value) => {
    if (typeof value !== 'string') return 'invalid_display_name';
    const trimmed = value.trim();
    if (trimmed.length < 2 || trimmed.length > 64) return 'invalid_display_name';
    return null;
};

/**
 * `accent_color` is either `null` (use Mapest default) or a `#RRGGBB`
 * hex string. Empty string / whitespace fails — callers who want to
 * reset should pass `null` explicitly.
 *
 * _Requirement 8.5_
 */
export const validateAccentColor = (value) => {
    if (value === null) return null;
    if (typeof value !== 'string') return 'invalid_accent_color';
    if (!ACCENT_COLOR_RE.test(value)) return 'invalid_accent_color';
    return null;
};

/**
 * `theme_code` must be one of `ALLOWED_THEME_CODES`. Undefined is handled
 * by the caller (means "not provided, don't touch"); this validator runs
 * only when the field is actually present in the input.
 *
 * _Requirement 15.4_
 */
export const validateThemeCode = (value) => {
    if (typeof value !== 'string') return 'invalid_theme';
    if (!ALLOWED_THEME_CODES.includes(value)) return 'invalid_theme';
    return null;
};

/**
 * `filters_visible` is either `null` (use default set — Req 15.7) or an
 * array whose every element is a whitelisted filter code. Duplicates are
 * allowed at this layer but de-duplicated before persistence.
 *
 * _Requirement 15.5, 15.6, 15.7_
 */
export const validateFiltersVisible = (value) => {
    if (value === null) return null;
    if (!Array.isArray(value)) return 'invalid_filters_visible';
    for (const code of value) {
        if (typeof code !== 'string') return 'invalid_filters_visible';
        if (!ALLOWED_FILTER_CODES.includes(code)) return 'invalid_filters_visible';
    }
    return null;
};

// `palette_preset` is a free-form identifier in Phase 1 — the whitelist
// is owned by the frontend theme catalog and validated there. The server
// stores whatever the client sends after a length sanity check, because
// locking a server-side list now would block future palette additions
// without a migration. We only guard against non-string / overlong values.
const validatePalettePreset = (value) => {
    if (value === null) return null;
    if (typeof value !== 'string') return 'invalid_palette_preset';
    if (value.length > 64) return 'invalid_palette_preset';
    return null;
};

const UPLOAD_ROOT = path.resolve(process.cwd(), 'uploads', 'tenants');
const MIME_EXT = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg' });

const normalizeTenantId = (tenantId) => {
    const n = Number(tenantId);
    if (!Number.isInteger(n) || n <= 0) throw new Error('invalid_tenant_id');
    return n;
};

const normalizeUploadFile = (file) => {
    if (!file || !Buffer.isBuffer(file.buffer)) throw new Error('file_required');
    const mimetype = String(file.mimetype || '').toLowerCase();
    const ext = MIME_EXT[mimetype];
    if (!ext) throw new Error('invalid_mime');
    return { buffer: file.buffer, ext, size: Number(file.size || file.buffer.length || 0) };
};

const getTenantUploadLimits = async (tenantId) => {
    const res = await query(
        `SELECT display_name, max_logo_size_bytes, max_banner_size_bytes
           FROM tenants
          WHERE id = $1
          LIMIT 1`,
        [tenantId],
    );
    if (res.rows.length === 0) throw new Error('tenant_not_found');
    return res.rows[0];
};

const upsertBrandingAsset = async (tenantId, field, publicUrl) => {
    const current = await query(
        `SELECT display_name FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId],
    );
    if (current.rows.length === 0) throw new Error('tenant_not_found');
    const assign = field === 'logo_url' ? 'logo_url' : 'banner_url';
    const res = await query(
        `INSERT INTO tenant_branding (tenant_id, display_name, ${assign}, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (tenant_id) DO UPDATE
           SET ${assign} = EXCLUDED.${assign},
               updated_at = NOW()
         RETURNING tenant_id, display_name, logo_url, accent_color, theme_code,
                   palette_preset, banner_url, filters_visible, ads_consent_text, updated_at`,
        [tenantId, current.rows[0].display_name, publicUrl],
    );
    return res.rows[0];
};

const uploadAsset = async (tenantId, file, kind) => {
    const tid = normalizeTenantId(tenantId);
    const normalized = normalizeUploadFile(file);
    const limits = await getTenantUploadLimits(tid);
    const maxSize = kind === 'logo' ? Number(limits.max_logo_size_bytes) : Number(limits.max_banner_size_bytes);
    if (!Number.isFinite(maxSize) || maxSize <= 0 || normalized.size > maxSize) throw new Error('file_too_large');
    const dir = path.join(UPLOAD_ROOT, String(tid));
    await fs.mkdir(dir, { recursive: true });
    for (const ext of Object.values(MIME_EXT)) {
        try { await fs.unlink(path.join(dir, `${kind}.${ext}`)); } catch { }
    }
    const filename = `${kind}.${normalized.ext}`;
    await fs.writeFile(path.join(dir, filename), normalized.buffer);
    return upsertBrandingAsset(tid, kind === 'logo' ? 'logo_url' : 'banner_url', `/uploads/tenants/${tid}/${filename}`);
};

const deleteAsset = async (tenantId, kind) => {
    const tid = normalizeTenantId(tenantId);
    const dir = path.join(UPLOAD_ROOT, String(tid));
    for (const ext of Object.values(MIME_EXT)) {
        try { await fs.unlink(path.join(dir, `${kind}.${ext}`)); } catch { }
    }
    return upsertBrandingAsset(tid, kind === 'logo' ? 'logo_url' : 'banner_url', null);
};

export const uploadLogo = (tenantId, file) => uploadAsset(tenantId, file, 'logo');
export const deleteLogo = (tenantId) => deleteAsset(tenantId, 'logo');
export const uploadBanner = (tenantId, file) => uploadAsset(tenantId, file, 'banner');
export const deleteBanner = (tenantId) => deleteAsset(tenantId, 'banner');

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/**
 * Return the tenant's branding row merged with a fallback `display_name`
 * from `tenants` when the branding row has not been created yet.
 *
 * A missing `tenant_branding` row is a legitimate state (owner hasn't
 * opened the branding UI yet). We still want the caller to get a
 * renderable payload, so we synthesise a row with:
 *   - `display_name` = `tenants.display_name` (always NOT NULL on the
 *     tenants table, seeded during `createTenant`);
 *   - every other field set to the column default (`null` or
 *     `'mapest_classic'` for `theme_code`, `null` for `filters_visible`).
 *
 * Shape matches the `tenant_branding` row so callers can treat the two
 * cases uniformly.
 *
 * Throws `tenant_not_found` only if `tenantId` has no matching row in
 * `tenants` at all — that is a programmer error at the route layer.
 *
 * _Requirements: 8.1, 8.6, 8.7, 15.2, 15.7_
 */
export const getBranding = async (tenantId) => {
    const existing = await query(
        `SELECT tenant_id,
                display_name,
                logo_url,
                accent_color,
                theme_code,
                palette_preset,
                banner_url,
                filters_visible,
                ads_consent_text,
                updated_at
           FROM tenant_branding
          WHERE tenant_id = $1
          LIMIT 1`,
        [tenantId],
    );
    if (existing.rows.length > 0) {
        return existing.rows[0];
    }

    const fallback = await query(
        `SELECT display_name FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId],
    );
    if (fallback.rows.length === 0) {
        throw new Error('tenant_not_found');
    }

    return {
        tenant_id: Number(tenantId),
        display_name: fallback.rows[0].display_name,
        logo_url: null,
        accent_color: null,
        theme_code: 'mapest_classic',
        palette_preset: null,
        banner_url: null,
        filters_visible: null,
        ads_consent_text: null,
        updated_at: null,
    };
};

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/**
 * PATCH-shaped atomic update of Tenant_Branding.
 *
 * Only keys **present** on `input` are considered — missing keys leave the
 * existing column value untouched. Providing `accentColor: null` or
 * `filtersVisible: null` is a valid reset to defaults (per Req 8.8 and
 * Req 15.7). The shape aligns with the design contract:
 *   `{ displayName, accentColor, themeCode, paletteCode, filtersVisible }`
 *
 * The function is **all-or-nothing**: if at least one provided field fails
 * validation, NO column is written and the previous state is preserved
 * (Req 8.6, Property 23). All failing codes are attached to the thrown
 * error's `errors` array so the route layer can surface every problem.
 *
 * Logo/banner fields are **not** handled here — they come through
 * `uploadLogo` / `uploadBanner` in tasks 16.2/16.3 with their own MIME
 * and size validation. Passing them here is ignored.
 *
 * A best-effort `admin_audit_log` row with
 * `action = 'tenant_branding_updated'` is written after a successful
 * commit. The logger catches its own errors so branding writes never
 * fail because of an audit hiccup (Req 13.6).
 *
 * @param {number|string} tenantId
 * @param {{
 *   displayName?: string,
 *   accentColor?: string|null,
 *   themeCode?: string,
 *   paletteCode?: string|null,
 *   filtersVisible?: string[]|null,
 * }} input
 * @param {{ actorTgId?: number|string|null, actorRole?: string|null }} [opts]
 * @returns {Promise<object>} The updated (or freshly inserted) branding row.
 * @throws {Error} With `.message` set to the first failing code and
 *         `.errors` an array of all failing codes. Possible codes:
 *         `invalid_display_name`, `invalid_accent_color`, `invalid_theme`,
 *         `invalid_filters_visible`, `invalid_palette_preset`,
 *         `no_fields_provided`, `tenant_not_found`.
 *
 * _Requirements: 8.1, 8.4, 8.5, 8.6, 13.6, 15.2, 15.4, 15.5, 15.7_
 */
export const updateBranding = async (tenantId, input, opts = {}) => {
    if (!input || typeof input !== 'object') {
        throw new Error('no_fields_provided');
    }

    // Discover which fields were actually provided. `in` over own props
    // — `undefined` as an explicit value is treated as "not provided" too,
    // which matches how the route layer strips body fields.
    const has = (key) =>
        Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined;

    const providedDisplayName   = has('displayName');
    const providedAccentColor   = has('accentColor');
    const providedThemeCode     = has('themeCode');
    const providedPaletteCode   = has('paletteCode');
    const providedFiltersVis    = has('filtersVisible');

    if (!providedDisplayName
        && !providedAccentColor
        && !providedThemeCode
        && !providedPaletteCode
        && !providedFiltersVis) {
        throw new Error('no_fields_provided');
    }

    // Run every validator before touching the DB so we can report every
    // failure and guarantee atomicity (Req 8.6): если at least one field
    // is invalid, NO column is written.
    const errors = [];
    if (providedDisplayName) {
        const e = validateDisplayName(input.displayName);
        if (e) errors.push(e);
    }
    if (providedAccentColor) {
        const e = validateAccentColor(input.accentColor);
        if (e) errors.push(e);
    }
    if (providedThemeCode) {
        const e = validateThemeCode(input.themeCode);
        if (e) errors.push(e);
    }
    if (providedPaletteCode) {
        const e = validatePalettePreset(input.paletteCode);
        if (e) errors.push(e);
    }
    if (providedFiltersVis) {
        const e = validateFiltersVisible(input.filtersVisible);
        if (e) errors.push(e);
    }
    if (errors.length > 0) {
        const err = new Error(errors[0]);
        err.errors = errors;
        throw err;
    }

    // Normalise: trim display_name (pure UX — avoid writing trailing
    // whitespace into the header logo), de-duplicate filter codes while
    // preserving insertion order (cosmetic but makes audit meta easier
    // to diff across revisions).
    const normalisedDisplayName = providedDisplayName
        ? String(input.displayName).trim()
        : null;
    const normalisedFiltersVisible = providedFiltersVis
        ? (input.filtersVisible === null
            ? null
            : [...new Set(input.filtersVisible)])
        : undefined;

    // Single-transaction upsert: either the whole operation sticks or
    // nothing does. A transaction also serialises concurrent PATCHes on
    // the same tenant row — the `ON CONFLICT DO UPDATE` takes a row lock.
    const client = await pool.connect();
    let row;
    let previousRow = null;
    try {
        await client.query('BEGIN');

        // Load previous state for audit meta. Also serves as the source of
        // `display_name` fallback when inserting a new row without a
        // `displayName` in the payload (the column is NOT NULL).
        const prev = await client.query(
            `SELECT tenant_id, display_name, logo_url, accent_color,
                    theme_code, palette_preset, banner_url, filters_visible
               FROM tenant_branding
              WHERE tenant_id = $1
              FOR UPDATE`,
            [tenantId],
        );
        previousRow = prev.rows[0] || null;

        // `display_name` on the table is NOT NULL. For a first-time write
        // without a `displayName`, fall back to `tenants.display_name` —
        // the canonical name captured during `createTenant`.
        let displayNameForInsert;
        if (providedDisplayName) {
            displayNameForInsert = normalisedDisplayName;
        } else if (previousRow) {
            displayNameForInsert = previousRow.display_name;
        } else {
            const t = await client.query(
                `SELECT display_name FROM tenants WHERE id = $1 LIMIT 1`,
                [tenantId],
            );
            if (t.rows.length === 0) throw new Error('tenant_not_found');
            displayNameForInsert = t.rows[0].display_name;
        }

        // Pre-compute every VALUES placeholder. For "not provided" fields
        // we pass the previous value (or the column default for a fresh
        // row) so the UPSERT path treats absent fields as a no-op.
        const accentColorValue = providedAccentColor
            ? input.accentColor
            : (previousRow ? previousRow.accent_color : null);
        const themeCodeValue = providedThemeCode
            ? input.themeCode
            : (previousRow ? previousRow.theme_code : 'mapest_classic');
        const paletteCodeValue = providedPaletteCode
            ? input.paletteCode
            : (previousRow ? previousRow.palette_preset : null);
        const filtersVisibleValue = providedFiltersVis
            ? normalisedFiltersVisible
            : (previousRow ? previousRow.filters_visible : null);

        const upsert = await client.query(
            `INSERT INTO tenant_branding
                 (tenant_id, display_name, accent_color, theme_code,
                  palette_preset, filters_visible, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())
             ON CONFLICT (tenant_id) DO UPDATE
               SET display_name    = EXCLUDED.display_name,
                   accent_color    = EXCLUDED.accent_color,
                   theme_code      = EXCLUDED.theme_code,
                   palette_preset  = EXCLUDED.palette_preset,
                   filters_visible = EXCLUDED.filters_visible,
                   updated_at      = NOW()
             RETURNING tenant_id, display_name, logo_url, accent_color,
                       theme_code, palette_preset, banner_url,
                       filters_visible, ads_consent_text, updated_at`,
            [
                tenantId,
                displayNameForInsert,
                accentColorValue,
                themeCodeValue,
                paletteCodeValue,
                JSON.stringify(filtersVisibleValue === undefined ? null : filtersVisibleValue),
            ],
        );
        row = upsert.rows[0];

        await client.query('COMMIT');
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore rollback error */ }
        throw err;
    } finally {
        client.release();
    }

    // Best-effort audit — mirrors the pattern in `setBillingState`
    // (`server/tenants.js`): lazy-imported so this module stays usable in
    // test contexts that don't bootstrap `admin_audit_log`. Failures are
    // swallowed inside `addAdminAudit`; we also guard the import itself.
    try {
        const { addAdminAudit } = await import('./adminAudit.js');
        const changed = {};
        if (providedDisplayName)  changed.display_name    = row.display_name;
        if (providedAccentColor)  changed.accent_color    = row.accent_color;
        if (providedThemeCode)    changed.theme_code      = row.theme_code;
        if (providedPaletteCode)  changed.palette_preset  = row.palette_preset;
        if (providedFiltersVis)   changed.filters_visible = row.filters_visible;

        await addAdminAudit({
            actorId: opts.actorTgId != null ? String(opts.actorTgId) : null,
            actorRole: opts.actorRole || (opts.actorTgId != null ? 'realtor_owner' : 'system'),
            action: 'tenant_branding_updated',
            entityType: 'tenant',
            entityId: String(tenantId),
            meta: {
                changed,
                previous: previousRow
                    ? {
                        display_name: previousRow.display_name,
                        accent_color: previousRow.accent_color,
                        theme_code: previousRow.theme_code,
                        palette_preset: previousRow.palette_preset,
                        filters_visible: previousRow.filters_visible,
                    }
                    : null,
            },
        });
    } catch (err) {
        // Audit must never fail the branding write (Req 13.6 best-effort).
        console.error('[TENANT_BRANDING] admin audit failed:', err?.message || err);
    }

    return row;
};
