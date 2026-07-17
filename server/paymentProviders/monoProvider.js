import axios from 'axios';
import crypto from 'crypto';

export const MONO_PROVIDER_CODE = 'monopay';

const MONO_API_BASE = 'https://api.monobank.ua';
const MONO_INVOICE_CREATE_PATH = '/api/merchant/invoice/create';
const MONO_INVOICE_STATUS_PATH = '/api/merchant/invoice/status';
const MONO_SUBSCRIPTION_CREATE_PATH = '/api/merchant/subscription/create';
const MONO_SUBSCRIPTION_STATUS_PATH = '/api/merchant/subscription/status';
const MONO_SUBSCRIPTION_REMOVE_PATH = '/api/merchant/subscription/remove';
const MONO_SUBSCRIPTION_EDIT_PATH = '/api/merchant/subscription/edit';

const getMonoErrorText = (payload) => {
    if (!payload) return '';
    if (typeof payload === 'string') return payload.trim();
    const candidates = [
        payload?.errText,
        payload?.errorDescription,
        payload?.message,
        payload?.description,
        payload?.error,
        payload?.details,
    ];
    for (const item of candidates) {
        const text = String(item || '').trim();
        if (text) return text;
    }
    try {
        return JSON.stringify(payload);
    } catch {
        return '';
    }
};

const createMonoRequestError = (action, err) => {
    const status = Number(err?.response?.status || 0);
    const detail = getMonoErrorText(err?.response?.data);
    const errCode = String(err?.response?.data?.errCode || '').trim();
    const fallback = String(err?.message || err || '').trim();
    const parts = [];
    if (status > 0) parts.push(`HTTP ${status}`);
    if (errCode) parts.push(errCode);
    if (detail) parts.push(detail);
    if (!detail && fallback && !/status code/i.test(fallback)) parts.push(fallback);
    return new Error(`Monobank ${action} failed${parts.length ? `: ${parts.join(' | ')}` : ''}`);
};

const safeJsonStringify = (value) => {
    try {
        return JSON.stringify(value);
    } catch {
        return '[unserializable]';
    }
};

const buildMonobankDebugHeaders = (headers) => {
    if (!headers || typeof headers !== 'object') return null;
    const keys = ['x-request-id', 'x-correlation-id', 'content-type', 'server', 'date'];
    const result = {};
    for (const key of keys) {
        const value = headers[key];
        if (value) result[key] = value;
    }
    return Object.keys(result).length ? result : null;
};

const sanitizeMonobankPayloadForLog = (payload) => {
    if (!payload || typeof payload !== 'object') return payload;
    const next = { ...payload };
    if (next.cardToken) next.cardToken = `${String(next.cardToken).slice(0, 6)}...`;
    if (next.cardData) next.cardData = '[redacted]';
    if (next.applePay) next.applePay = '[redacted]';
    if (next.googlePay) next.googlePay = '[redacted]';
    if (next.saveCardData && typeof next.saveCardData === 'object') {
        next.saveCardData = {
            ...next.saveCardData,
            walletId: next.saveCardData.walletId ? `${String(next.saveCardData.walletId).slice(0, 8)}...` : next.saveCardData.walletId,
        };
    }
    return next;
};

const buildMonobankDebugError = (err) => ({
    status: Number(err?.response?.status || 0) || null,
    data: err?.response?.data ?? null,
    headers: buildMonobankDebugHeaders(err?.response?.headers),
    message: String(err?.message || err || '').trim() || null,
});

const normalizeMonobankSubscriptionPageUrl = ({ pageUrl, subscriptionId }) => {
    const rawUrl = String(pageUrl || '').trim();
    const cleanSubscriptionId = String(subscriptionId || '').trim();
    if (!rawUrl) {
        return cleanSubscriptionId ? `https://pay.monobank.ua/subscription/${encodeURIComponent(cleanSubscriptionId)}` : '';
    }
    if (!cleanSubscriptionId) return rawUrl;

    try {
        const parsed = new URL(rawUrl);
        const host = String(parsed.hostname || '').trim().toLowerCase();
        const pathSegments = String(parsed.pathname || '')
            .split('/')
            .map((item) => String(item || '').trim())
            .filter(Boolean);
        const isKnownMonobankPayHost = host === 'pay.monobank.ua' || host === 'pay.mbnk.biz';
        const alreadySubscriptionPath = pathSegments.length >= 2 && String(pathSegments[0] || '').toLowerCase() === 'subscription';
        if (!isKnownMonobankPayHost || alreadySubscriptionPath) {
            return parsed.toString();
        }
        if (pathSegments.length <= 1) {
            parsed.pathname = `/subscription/${encodeURIComponent(cleanSubscriptionId)}`;
            parsed.search = '';
            parsed.hash = '';
            return parsed.toString();
        }
        return parsed.toString();
    } catch {
        return `https://pay.monobank.ua/subscription/${encodeURIComponent(cleanSubscriptionId)}`;
    }
};

// Cache public key for webhook verification (refreshes hourly)
let cachedPubKey = null;
let cachedPubKeyAt = 0;
const PUBKEY_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Create a Monobank invoice.
 * @param {object} params
 * @param {string} params.token - Monobank merchant X-Token
 * @param {number} params.amount - Amount in UAH (will be converted to kopecks)
 * @param {string} params.sessionId - Internal session/order ID
 * @param {string} params.redirectUrl - URL to redirect after payment
 * @param {string} params.webhookUrl - URL for payment status callbacks
 * @param {string} [params.destination] - Payment description
 * @returns {{ invoiceId: string, pageUrl: string }}
 */
const postMonoInvoice = async ({ token, body }) => {
    let res;
    try {
        res = await axios.post(`${MONO_API_BASE}${MONO_INVOICE_CREATE_PATH}`, body, {
            headers: {
                'X-Token': token,
                'Content-Type': 'application/json',
            },
            timeout: 15000,
        });
    } catch (err) {
        if (err?.response) throw createMonoRequestError('invoice creation', err);
        throw err;
    }

    const data = res.data;
    if (!data?.invoiceId || !data?.pageUrl) {
        throw new Error(`Mono API error: ${JSON.stringify(data)}`);
    }

    return {
        invoiceId: data.invoiceId,
        pageUrl: data.pageUrl,
    };
};

export const createMonoInvoice = async ({ token, amount, sessionId, redirectUrl, webhookUrl, destination, comment }) => {
    const amountKopecks = Math.round(Number(amount) * 100);
    if (amountKopecks <= 0) throw new Error('Amount must be positive');

    const body = {
        amount: amountKopecks,
        ccy: 980, // UAH
        merchantPaymInfo: {
            reference: sessionId,
            destination: destination || 'Підписка Mapest',
            comment: String(comment || '').trim() || undefined,
        },
        redirectUrl,
        webHookUrl: webhookUrl,
        validity: 3600, // 1 hour
        paymentType: 'debit',
    };

    return postMonoInvoice({ token, body });
};

export const createMonoTokenizedInvoice = async ({ token, amount, sessionId, redirectUrl, webhookUrl, destination, walletId, comment }) => {
    const amountKopecks = Math.round(Number(amount) * 100);
    if (amountKopecks <= 0) throw new Error('Amount must be positive');
    const cleanWalletId = String(walletId || '').trim();
    if (!cleanWalletId) throw new Error('walletId is required for tokenized invoice');

    const body = {
        amount: amountKopecks,
        ccy: 980,
        merchantPaymInfo: {
            reference: sessionId,
            destination: destination || 'Підписка Mapest',
            comment: String(comment || '').trim() || undefined,
        },
        redirectUrl,
        webHookUrl: webhookUrl,
        validity: 3600,
        paymentType: 'debit',
        saveCardData: {
            saveCard: true,
            walletId: cleanWalletId,
        },
    };

    return postMonoInvoice({ token, body });
};

export const createMonoSubscription = async ({ token, amount, redirectUrl, chargeUrl, statusUrl, interval, validity = 3600, ccy = 980 }) => {
    const amountKopecks = Math.round(Number(amount) * 100);
    if (amountKopecks <= 0) throw new Error('Amount must be positive');
    const cleanInterval = String(interval || '').trim();
    if (!cleanInterval) throw new Error('interval is required for subscription');

    const body = {
        amount: amountKopecks,
        ccy: Number(ccy || 980),
        redirectUrl,
        webHookUrls: {
            chargeUrl,
            statusUrl,
        },
        interval: cleanInterval,
        validity: Math.max(1, Number(validity || 3600)),
    };

    const tokenPrefix = String(token || '').slice(0, 8);
    console.log(`[Mono:subscription:create] endpoint=${MONO_SUBSCRIPTION_CREATE_PATH} token_prefix=${tokenPrefix}... payload=${safeJsonStringify(sanitizeMonobankPayloadForLog(body))}`);

    let res;
    try {
        res = await axios.post(`${MONO_API_BASE}${MONO_SUBSCRIPTION_CREATE_PATH}`, body, {
            headers: {
                'X-Token': token,
                'Content-Type': 'application/json',
            },
            timeout: 15000,
        });
    } catch (err) {
        console.error(`[Mono:subscription:create:FAIL] token_prefix=${tokenPrefix}... payload=${safeJsonStringify(sanitizeMonobankPayloadForLog(body))} debug=${safeJsonStringify(buildMonobankDebugError(err))}`);
        if (err?.response) throw createMonoRequestError('subscription creation', err);
        throw err;
    }

    const data = res.data;
    if (!data?.subscriptionId || !data?.pageUrl) {
        console.error(`[Mono:subscription:create:FAIL] unexpected response=${safeJsonStringify(data)} payload=${safeJsonStringify(sanitizeMonobankPayloadForLog(body))}`);
        throw new Error(`Mono subscription API error: ${JSON.stringify(data)}`);
    }

    const normalizedPageUrl = normalizeMonobankSubscriptionPageUrl({
        pageUrl: data.pageUrl,
        subscriptionId: data.subscriptionId,
    });
    console.log(`[Mono:subscription:create:OK] subscriptionId=${data.subscriptionId} rawPageUrl=${String(data.pageUrl || '').trim()} normalizedPageUrl=${normalizedPageUrl} response=${safeJsonStringify(data)}`);
    return {
        subscriptionId: data.subscriptionId,
        pageUrl: normalizedPageUrl,
    };
};

export const getMonoSubscriptionStatus = async (token, subscriptionId) => {
    const res = await axios.get(`${MONO_API_BASE}${MONO_SUBSCRIPTION_STATUS_PATH}`, {
        params: { subscriptionId },
        headers: { 'X-Token': token },
        timeout: 10000,
    });
    return res.data;
};

export const removeMonoSubscription = async (token, subscriptionId) => {
    await axios.post(`${MONO_API_BASE}${MONO_SUBSCRIPTION_REMOVE_PATH}`, { subscriptionId }, {
        headers: {
            'X-Token': token,
            'Content-Type': 'application/json',
        },
        timeout: 10000,
    });
    return { ok: true };
};

export const cancelMonoSubscription = async (token, subscriptionId, refundAmount = null) => {
    const body = {
        subscriptionId,
        action: 'cancel',
    };
    if (refundAmount != null) {
        body.refundAmount = Number(refundAmount);
    }
    await axios.post(`${MONO_API_BASE}${MONO_SUBSCRIPTION_EDIT_PATH}`, body, {
        headers: {
            'X-Token': token,
            'Content-Type': 'application/json',
        },
        timeout: 10000,
    });
    return { ok: true };
};

/**
 * Fetch Monobank public key for webhook signature verification.
 */
export const fetchMonoPubKey = async (token) => {
    if (cachedPubKey && Date.now() - cachedPubKeyAt < PUBKEY_TTL_MS) {
        return cachedPubKey;
    }

    const res = await axios.get(`${MONO_API_BASE}/api/merchant/pubkey`, {
        headers: { 'X-Token': token },
        timeout: 10000,
    });

    const keyBase64 = res.data?.key;
    if (!keyBase64) throw new Error('Failed to fetch Mono public key');

    // Decode base64 → PEM → crypto.KeyObject
    const pemBuffer = Buffer.from(keyBase64, 'base64');
    const pemStr = pemBuffer.toString('utf-8');
    const pubKey = crypto.createPublicKey(pemStr);

    cachedPubKey = pubKey;
    cachedPubKeyAt = Date.now();
    return pubKey;
};

/**
 * Verify Monobank webhook signature (ECDSA p256 over SHA-256 of body).
 * @param {Buffer|string} bodyRaw - Raw request body
 * @param {string} xSign - X-Sign header (base64)
 * @param {crypto.KeyObject} pubKey - Public key object
 * @returns {boolean}
 */
export const verifyMonoSignature = (bodyRaw, xSign, pubKey) => {
    if (!xSign || !pubKey) return false;

    const bodyBuffer = typeof bodyRaw === 'string' ? Buffer.from(bodyRaw, 'utf-8') : bodyRaw;
    const signatureBuffer = Buffer.from(xSign, 'base64');

    const verify = crypto.createVerify('SHA256');
    verify.update(bodyBuffer);
    verify.end();

    return verify.verify(pubKey, signatureBuffer);
};

/**
 * Check Monobank invoice status.
 */
export const getMonoInvoiceStatus = async (token, invoiceId) => {
    const res = await axios.get(`${MONO_API_BASE}${MONO_INVOICE_STATUS_PATH}`, {
        params: { invoiceId },
        headers: { 'X-Token': token },
        timeout: 10000,
    });
    return res.data;
};

/**
 * Charge a saved card token (merchant-initiated recurring payment).
 * Uses /api/merchant/wallet/payment
 * @param {object} params
 * @param {string} params.token - Monobank merchant X-Token
 * @param {string} params.cardToken - Saved card token from previous payment
 * @param {number} params.amount - Amount in UAH (will be converted to kopecks)
 * @param {string} params.sessionId - Internal session/order ID (used as reference)
 * @param {string} [params.redirectUrl] - URL to redirect if 3DS is required
 * @param {string} [params.webhookUrl] - URL for payment status callbacks
 * @param {string} [params.destination] - Payment description
 * @returns {{ invoiceId: string, status: string, tdsUrl?: string }}
 */
export const chargeByCardToken = async ({ token, cardToken, amount, sessionId, redirectUrl, webhookUrl, destination, comment }) => {
    const amountKopecks = Math.round(Number(amount) * 100);
    if (amountKopecks <= 0) throw new Error('Amount must be positive');
    const cleanCardToken = String(cardToken || '').trim();
    if (!cleanCardToken) throw new Error('cardToken is required for wallet payment');

    const body = {
        cardToken: cleanCardToken,
        amount: amountKopecks,
        ccy: 980,
        initiationKind: 'merchant',
        merchantPaymInfo: {
            reference: sessionId,
            destination: destination || 'Автопродовження підписки Mapest',
            comment: String(comment || '').trim() || undefined,
        },
    };
    if (redirectUrl) body.redirectUrl = redirectUrl;
    if (webhookUrl) body.webHookUrl = webhookUrl;

    const tokenPrefix = String(token || '').slice(0, 8);
    console.log(`[Mono:wallet:payment] endpoint=/api/merchant/wallet/payment token_prefix=${tokenPrefix}... cardToken_prefix=${cleanCardToken.slice(0, 6)}... amount=${amountKopecks} reference=${sessionId}`);

    let res;
    try {
        res = await axios.post(`${MONO_API_BASE}/api/merchant/wallet/payment`, body, {
            headers: {
                'X-Token': token,
                'Content-Type': 'application/json',
            },
            timeout: 15000,
        });
    } catch (err) {
        console.error(`[Mono:wallet:payment:FAIL] token_prefix=${tokenPrefix}... debug=${safeJsonStringify(buildMonobankDebugError(err))}`);
        if (err?.response) throw createMonoRequestError('wallet payment', err);
        throw err;
    }

    const data = res.data;
    console.log(`[Mono:wallet:payment:OK] invoiceId=${data?.invoiceId || 'none'} status=${data?.status || 'unknown'} tdsUrl=${data?.tdsUrl ? 'present' : 'absent'}`);
    return {
        invoiceId: data?.invoiceId || null,
        status: data?.status || 'unknown',
        tdsUrl: data?.tdsUrl || null,
        failureReason: data?.failureReason || null,
    };
};

/**
 * Get list of saved cards in a wallet.
 */
export const getMonoWalletCards = async (token, walletId) => {
    const res = await axios.get(`${MONO_API_BASE}/api/merchant/wallet`, {
        params: { walletId },
        headers: { 'X-Token': token },
        timeout: 10000,
    });
    return Array.isArray(res.data?.wallet) ? res.data.wallet : [];
};

export const fetchMerchantDetails = async (token) => {
    try {
        const res = await axios.get(`${MONO_API_BASE}/api/merchant/details`, {
            headers: { 'X-Token': token },
            timeout: 10000,
        });
        return { ok: true, data: res.data };
    } catch (err) {
        const status = Number(err?.response?.status || 0);
        const detail = getMonoErrorText(err?.response?.data);
        return { ok: false, status, error: detail || String(err?.message || err) };
    }
};
