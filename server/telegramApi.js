import axios from 'axios';
import http from 'http';
import https from 'https';

const TG_API_BASE = (token) => `https://api.telegram.org/bot${token}`;
const TG_API_TIMEOUT_MS = Math.max(5000, Number(process.env.TG_API_TIMEOUT_MS) || 30000);
const TG_API_RETRIES = Math.max(1, Math.min(5, Number(process.env.TG_API_RETRIES) || 2));
const telegramHttpAgent = new http.Agent({ keepAlive: true, family: 4 });
const telegramHttpsAgent = new https.Agent({ keepAlive: true, family: 4 });
const formatDebugUrl = (value) => JSON.stringify(String(value ?? ''));
const collectOutgoingTelegramUrls = (data = {}) => {
    const urls = [];
    const previewUrl = String(data?.link_preview_options?.url || '').trim();
    if (previewUrl) urls.push(previewUrl);
    const rows = Array.isArray(data?.reply_markup?.inline_keyboard) ? data.reply_markup.inline_keyboard : [];
    for (const row of rows) {
        for (const button of Array.isArray(row) ? row : []) {
            const url = String(button?.url || '').trim();
            if (url) urls.push(url);
        }
    }
    return Array.from(new Set(urls));
};
const logTelegramOutgoingPayload = (method, data = {}) => {
    const urls = collectOutgoingTelegramUrls(data);
    if (!urls.length && !data?.parse_mode) return;
    console.info(`[TG API] ${method} parse_mode=${JSON.stringify(String(data?.parse_mode || ''))} urls=${JSON.stringify(urls.map((url) => formatDebugUrl(url)))}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableTelegramNetworkError = (error) => {
    const code = String(error?.code || error?.cause?.code || '').toUpperCase();
    if (['ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return true;
    const status = Number(error?.response?.status);
    return status === 429 || status >= 500;
};

// Telegram returns 403 ("Forbidden: bot was blocked by the user", "user is
// deactivated", "Forbidden: bot was kicked from the supergroup chat", etc.) and
// 400 with `chat not found` when the target chat is permanently unreachable.
// We surface those as explicit fields so callers can deactivate subscriptions
// instead of retrying on every cycle.
const TELEGRAM_CHAT_UNAVAILABLE_DESCRIPTIONS = [
    'chat not found',
    'bot was blocked by the user',
    'user is deactivated',
    'forbidden: bot was kicked',
    'forbidden: bot was blocked',
    'forbidden: user is deactivated',
    'forbidden: chat',
    'group chat was upgraded',
    'peer_id_invalid',
];

const isTelegramChatUnavailableResponse = (status, descriptionLower) => {
    if (status === 403) return true;
    if (!descriptionLower) return false;
    return TELEGRAM_CHAT_UNAVAILABLE_DESCRIPTIONS.some((m) => descriptionLower.includes(m));
};

const toTelegramRequestError = (error, method, attempt) => {
    const status = Number(error?.response?.status) || null;
    const code = String(error?.code || error?.cause?.code || status || 'TG_REQUEST_FAILED');
    const responseData = error?.response?.data ?? null;
    const description = String(responseData?.description || '').trim();
    const errorCode = Number(responseData?.error_code) || null;
    const details = Array.isArray(error?.errors)
        ? error.errors.map((item) => String(item?.code || item?.message || item || '').trim()).filter(Boolean).slice(0, 3)
        : [];
    // Prefer Telegram's human-readable description in the message so log lines and
    // downstream string matchers (e.g. saved-search auto-deactivation heuristic)
    // can recognise "Forbidden: bot was blocked by the user" instead of the
    // opaque axios `ERR_BAD_REQUEST`.
    const messageSuffix = description || code;
    const err = new Error(`Telegram ${method} failed${status ? ` with HTTP ${status}` : ''}: ${messageSuffix}`);
    err.code = code;
    err.status = status;
    err.method = method;
    err.attempt = attempt;
    err.retryable = isRetryableTelegramNetworkError(error);
    if (description) err.description = description;
    if (errorCode) err.errorCode = errorCode;
    // Re-attach the raw Telegram response payload so legacy code paths that
    // inspect `err.response.data.description` keep working after the wrap.
    if (responseData) err.response = { status, data: responseData };
    err.isTelegramChatUnavailable = isTelegramChatUnavailableResponse(status, description.toLowerCase());
    if (details.length) err.details = details;
    return err;
};

export const tgCall = async (token, method, data) => {
    const url = `${TG_API_BASE(token)}/${method}`;
    logTelegramOutgoingPayload(method, data);
    for (let attempt = 1; attempt <= TG_API_RETRIES; attempt += 1) {
        try {
            const res = await axios.post(url, data, {
                timeout: TG_API_TIMEOUT_MS,
                httpAgent: telegramHttpAgent,
                httpsAgent: telegramHttpsAgent,
            });
            if (!res?.data?.ok) {
                const desc = res?.data?.description || 'Telegram API error';
                const code = res?.data?.error_code;
                const err = new Error(code ? `TG ${code}: ${desc}` : desc);
                err.tg = res?.data;
                err.isTelegramApiError = true;
                throw err;
            }
            return res.data.result;
        } catch (error) {
            if (error?.isTelegramApiError) throw error;
            const retryable = isRetryableTelegramNetworkError(error);
            if (!retryable || attempt >= TG_API_RETRIES) {
                throw toTelegramRequestError(error, method, attempt);
            }
            await sleep(500 * attempt);
        }
    }
};

export const tgSendMessage = (token, chatId, text, extra = {}) => {
    return tgCall(token, 'sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...extra,
    });
};

export const tgSendPhoto = (token, chatId, photo, caption, extra = {}) => {
    return tgCall(token, 'sendPhoto', {
        chat_id: chatId,
        photo,
        caption,
        parse_mode: 'HTML',
        ...extra,
    });
};

export const tgAnswerCallbackQuery = (token, callbackQueryId, text) => {
    return tgCall(token, 'answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text: text || undefined,
        show_alert: false,
    });
};

export const tgSendInvoice = (token, chatId, invoice, extra = {}) => {
    return tgCall(token, 'sendInvoice', {
        chat_id: chatId,
        title: invoice.title,
        description: invoice.description,
        payload: invoice.payload,
        provider_token: invoice.providerToken,
        currency: invoice.currency,
        prices: invoice.prices,
        start_parameter: invoice.startParameter || undefined,
        photo_url: invoice.photoUrl || undefined,
        need_name: false,
        need_phone_number: false,
        need_email: false,
        need_shipping_address: false,
        is_flexible: false,
        ...extra,
    });
};

export const tgAnswerPreCheckoutQuery = (token, preCheckoutQueryId, ok, errorMessage = '') => {
    return tgCall(token, 'answerPreCheckoutQuery', {
        pre_checkout_query_id: preCheckoutQueryId,
        ok: Boolean(ok),
        error_message: ok ? undefined : (errorMessage || 'Payment is unavailable right now.'),
    });
};

export const tgEditMessageReplyMarkup = (token, chatId, messageId, replyMarkup) => {
    return tgCall(token, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: replyMarkup,
    });
};

export const tgEditMessageText = (token, chatId, messageId, text, extra = {}) => {
    return tgCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        ...extra,
    });
};

export const tgDeleteMessage = (token, chatId, messageId) => {
    return tgCall(token, 'deleteMessage', {
        chat_id: chatId,
        message_id: messageId,
    });
};
