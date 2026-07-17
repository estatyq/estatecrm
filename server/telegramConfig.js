import { createRequire } from 'module';

const require = createRequire(import.meta.url);

let local = {};
try {
    // Optional local config file (should not be committed)
    local = require('./telegramConfig.local.cjs');
} catch {
    local = {};
}

const readText = (value) => {
    if (value === null || value === undefined) return '';
    return String(value).trim();
};

const readBool = (value, fallback = false) => {
    const v = String(value ?? '').toLowerCase().trim();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
    return fallback;
};

export const TG_BOT_TOKEN = readText(local.TG_BOT_TOKEN ?? process.env.TG_BOT_TOKEN);
export const TG_BOT_USERNAME = readText(local.TG_BOT_USERNAME ?? process.env.TG_BOT_USERNAME);

export const PUBLIC_SITE_URL = readText(local.PUBLIC_SITE_URL ?? process.env.PUBLIC_SITE_URL) || 'http://localhost:3000';
export const API_PUBLIC_URL = readText(local.API_PUBLIC_URL ?? process.env.API_PUBLIC_URL) || '';

export const TG_BOT_ENABLED = readBool(local.TG_BOT_ENABLED ?? process.env.TG_BOT_ENABLED, true);

export const TG_POLLING_TIMEOUT_SECONDS = Number(local.TG_POLLING_TIMEOUT_SECONDS ?? process.env.TG_POLLING_TIMEOUT_SECONDS ?? 25);
export const TG_POLLING_SLEEP_MS = Number(local.TG_POLLING_SLEEP_MS ?? process.env.TG_POLLING_SLEEP_MS ?? 1000);

export const TG_MANAGER_CONTACT_URL = readText(local.TG_MANAGER_CONTACT_URL ?? process.env.TG_MANAGER_CONTACT_URL);
export const TG_MANAGER_CONTACT_TEXT = readText(local.TG_MANAGER_CONTACT_TEXT ?? process.env.TG_MANAGER_CONTACT_TEXT);
export const TG_ADMIN_CHAT_ID = readText(local.TG_ADMIN_CHAT_ID ?? process.env.TG_ADMIN_CHAT_ID);
export const TG_MINI_APP_URL = readText(local.TG_MINI_APP_URL ?? process.env.TG_MINI_APP_URL) || PUBLIC_SITE_URL;
export const TG_PAYMENTS_PROVIDER_TOKEN = readText(
    local.TG_PAYMENTS_PROVIDER_TOKEN ??
    process.env.TG_PAYMENTS_PROVIDER_TOKEN ??
    process.env.PAYMENT_PROVIDER_TOKEN ??
    process.env.MONOBANK_PROVIDER_TOKEN ??
    process.env.MONOBANK_TOKEN ??
    process.env.MONO_TOKEN
);
export const TG_PAYMENTS_CURRENCY = readText(
    local.TG_PAYMENTS_CURRENCY ??
    process.env.TG_PAYMENTS_CURRENCY ??
    process.env.MONOBANK_CURRENCY
) || 'UAH';
