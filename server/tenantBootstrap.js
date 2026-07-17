/**
 * Tenant_Site bootstrap helper — produces the JSON payload that gets
 * either:
 *   - returned by `GET /site/api/bootstrap` (used by SPA refresh calls),
 *   - or inlined into the served `dist/index.html` as
 *     `window.__TENANT_BOOTSTRAP__` so the SPA can branch on the host
 *     before any paint.
 *
 * Both call sites must produce identical output for the same tenant —
 * that invariant is enforced by `test/tenant-bootstrap-payload-parity.test.js`.
 *
 * Spec: `.kiro/specs/tenant-site-frontend-integration/design.md`
 *       (§ Server Design / § Components and Interfaces)
 *
 * Requirements covered:
 *   - R1.1 (inject blob into HTML for tenant hosts)
 *   - R1.2 (graceful degradation on errors)
 *   - R1.5 (expired state)
 *   - R1.6 (archived → 410)
 *   - P2 (bootstrap blob fidelity vs. the JSON endpoint)
 *   - P3 (XSS-safe injection)
 */

import {
    readBrandingRow,
    readTenantDisplayName,
    isTenantSiteOptionEnabled,
    readPlatformAdsSettings,
} from './tenantSiteRoutes.js';
import { getPublicBotInfo } from './tenantBot.js';

/**
 * Build the bootstrap payload for a given resolved tenant row
 * (`req.tenant` shape: `{ tenant_id, slug, billing_state, … }`).
 *
 * Returns `null` only when:
 *   - the tenant is missing entirely (caller should fall through to
 *     platform behaviour),
 *   - or any reader threw — in that case we log and return `null` so the
 *     caller can serve the unmodified SPA bundle (Req 1.2 / P7).
 *
 * For each lifecycle state we ship a different payload shape so the SPA
 * can render the matching screen on first paint without an extra fetch:
 *
 *   - `state: 'archived'` is **never** materialised here — archived tenants
 *     are short-circuited at the catch-all to a 410 plain-HTML response
 *     (`renderArchivedHtml` below). We surface it as a payload only as a
 *     defensive convenience for tests.
 *
 *   - `state: 'expired'` carries enough brand info for the SPA to render
 *     a branded "Підписка призупинена" lockout. Catalog-related fields
 *     are intentionally omitted to discourage the SPA from issuing
 *     `/site/api/catalog` calls (P6).
 *
 *   - `state: 'disabled'` mirrors `expired` — used when the owner
 *     toggled the `tenant_site` option off.
 *
 *   - `state: 'active'` carries the full payload (logo, banner, theme,
 *     filters, ads).
 *
 * @param {{tenant_id: number, slug: string, billing_state: string} | null} tenant
 * @returns {Promise<object | null>}
 */
export const buildTenantBootstrapPayload = async (tenant) => {
    if (!tenant) return null;

    try {
        // 1) Hard archived: SPA never sees this; we return a defensive
        //    placeholder so callers that mistakenly forward archived
        //    tenants here see a `state` field rather than an unrelated
        //    full payload.
        if (tenant.billing_state === 'archived') {
            return { state: 'archived', slug: tenant.slug };
        }

        // 2) Branding row + canonical display name. Branding wins when
        //    set; otherwise fall back to `tenants.display_name`.
        const branding = await readBrandingRow(tenant.tenant_id);
        const display = (branding && branding.display_name)
            || (await readTenantDisplayName(tenant.tenant_id))
            || tenant.slug;

        // 3) Expired: lockout with brand info, no catalog config.
        if (tenant.billing_state === 'expired') {
            return {
                state: 'expired',
                slug: tenant.slug,
                displayName: display,
                themeCode: (branding && branding.theme_code) || 'mapest_classic',
                accentColor: (branding && branding.accent_color) || null,
                logoUrl: (branding && branding.logo_url) || null,
            };
        }

        // 4) Owner toggled the `tenant_site` option off.
        const tenantSiteEnabled = await isTenantSiteOptionEnabled(tenant.tenant_id);
        if (!tenantSiteEnabled) {
            return {
                state: 'disabled',
                slug: tenant.slug,
                displayName: display,
                themeCode: (branding && branding.theme_code) || 'mapest_classic',
                accentColor: (branding && branding.accent_color) || null,
                logoUrl: (branding && branding.logo_url) || null,
            };
        }

        // 5) Active — full payload.
        const [ads, bot] = await Promise.all([
            readPlatformAdsSettings(),
            getPublicBotInfo(tenant.tenant_id),
        ]);
        return {
            state: 'active',
            slug: tenant.slug,
            displayName: display,
            logoUrl: (branding && branding.logo_url) || null,
            themeCode: (branding && branding.theme_code) || 'mapest_classic',
            filtersVisible: (branding && branding.filters_visible) || null,
            accentColor: (branding && branding.accent_color) || null,
            bannerUrl: (branding && branding.banner_url) || null,
            platformAdsEnabled: ads.enabled === true,
            adsProvider: ads.provider || 'adsense',
            adsConsentText: ads.consentText || null,
            telegramLoginBotUsername: bot?.bot_username || null,
        };
    } catch (err) {
        // Never throw — graceful degradation (Req 1.2 / P7). Caller
        // serves the unmodified SPA bundle, which falls back to platform
        // UI on the tenant host. We log so prod alerts can surface the
        // tenant slug that triggered the failure.
        console.error(
            `[tenant-bootstrap] payload build failed for slug=${tenant.slug || '?'}:`,
            (err && err.message) || err,
        );
        return null;
    }
};

/**
 * Inject the bootstrap blob into an HTML string before `</head>`.
 *
 * The serialiser hardens against XSS: any `</` inside string values is
 * escaped to `\u003c/`, so a brand string like `"</script>foo"` cannot
 * terminate the injected `<script>` tag.
 *
 * The function is pure — it returns a new string and does not mutate
 * its input.
 *
 * @param {string} html
 * @param {object} payload
 * @returns {string}
 */
export const injectTenantBootstrapIntoHtml = (html, payload) => {
    if (!html || !payload) return html;
    const json = JSON.stringify(payload).replace(/</g, '\\u003c');
    const tag = `<script>window.__TENANT_BOOTSTRAP__=${json};</script>`;
    // Single replace — `dist/index.html` always has exactly one `</head>`.
    return html.replace('</head>', `${tag}</head>`);
};

/**
 * Render the archived-tenant lockout page. No SPA bundle is loaded —
 * this is a static HTML response served with HTTP 410.
 *
 * @param {string} slug
 * @returns {string}
 */
export const renderArchivedHtml = (slug) => {
    const safeSlug = String(slug || '').replace(/[<>"&]/g, '');
    return `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Сайт агентства закрито · Mapest</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #fafafa; color: #111; }
  .wrap { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card { max-width: 480px; background: #fff; border-radius: 16px; padding: 32px; text-align: center; box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
  h1 { margin: 0 0 12px; font-size: 22px; }
  p { margin: 0 0 16px; color: #555; line-height: 1.5; }
  a { color: #2563eb; text-decoration: none; }
  a:hover { text-decoration: underline; }
  small { color: #999; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>Сайт агентства закрито</h1>
    <p>Цей піддомен (<code>${safeSlug}.mapest.app</code>) більше не активний.</p>
    <p><a href="https://mapest.app">Повернутись на mapest.app</a></p>
    <small>Mapest · White-Label</small>
  </div>
</div>
</body>
</html>`;
};

export default {
    buildTenantBootstrapPayload,
    injectTenantBootstrapIntoHtml,
    renderArchivedHtml,
};
