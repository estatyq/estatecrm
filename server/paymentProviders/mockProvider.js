import crypto from 'crypto';

export const MOCK_PROVIDER_CODE = 'mock';

export const buildMockCheckoutUrl = ({ apiBaseUrl, sessionId }) => {
    const base = String(apiBaseUrl || '').replace(/\/+$/, '');
    return `${base}/mock-pay?session=${encodeURIComponent(sessionId)}`;
};

export const buildMockSignature = (secret, payload) => {
    if (!secret) return '';
    const data = `${payload.sessionId}|${payload.status}|${payload.provider}|${payload.planCode}|${payload.userId}`;
    return crypto.createHmac('sha256', secret).update(data).digest('hex');
};
