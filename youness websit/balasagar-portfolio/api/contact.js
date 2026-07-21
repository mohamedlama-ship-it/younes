const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_NAME_LENGTH = 100;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_SECONDS = 60 * 60;

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getRequestIp(req) {
    const forwardedFor = req.headers['x-forwarded-for'];
    if (forwardedFor) {
        return forwardedFor.split(',')[0].trim();
    }

    return req.headers['x-real-ip'] || req.headers['cf-connecting-ip'] || 'unknown';
}

function getAllowedOrigin() {
    const allowedOrigin = process.env.SITE_ORIGIN;
    if (!allowedOrigin) {
        throw new Error('SITE_ORIGIN is not configured');
    }

    return allowedOrigin;
}

function createResponseHeaders(origin) {
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
    };
}

function getBody(req) {
    if (typeof req.body === 'string') {
        return Object.fromEntries(new URLSearchParams(req.body));
    }

    if (req.body && typeof req.body === 'object') {
        return req.body;
    }

    return {};
}

async function upstashCommand(command, ...args) {
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (!redisUrl || !redisToken) {
        throw new Error('Upstash Redis is not configured');
    }

    const cleanedBase = redisUrl.replace(/\/$/, '');
    const commandUrl = `${cleanedBase}/${command}${args.length ? `/${args.map((arg) => encodeURIComponent(String(arg))).join('/')}` : ''}`;

    const response = await fetch(commandUrl, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${redisToken}`,
        },
    });

    if (!response.ok) {
        throw new Error(`Upstash command failed: ${response.status}`);
    }

    const payload = await response.json();
    return payload.result;
}

async function enforceRateLimit(ip) {
    const bucket = Math.floor(Date.now() / (RATE_LIMIT_WINDOW_SECONDS * 1000));
    const key = `contact:rate:${ip}:${bucket}`;
    const count = Number(await upstashCommand('incr', key));

    if (count === 1) {
        await upstashCommand('expire', key, String(RATE_LIMIT_WINDOW_SECONDS + 60));
    }

    if (count > RATE_LIMIT_MAX) {
        const error = new Error('Rate limit exceeded');
        error.statusCode = 429;
        throw error;
    }
}

async function verifyTurnstile(token, ip) {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    if (!secret) {
        throw new Error('TURNSTILE_SECRET_KEY is not configured');
    }

    if (!token) {
        const error = new Error('Missing turnstile token');
        error.statusCode = 400;
        throw error;
    }

    const verificationBody = new URLSearchParams({
        secret,
        response: token,
        remoteip: ip,
    });

    const verificationResponse = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: verificationBody.toString(),
    });

    if (!verificationResponse.ok) {
        const error = new Error('Turnstile verification failed');
        error.statusCode = 502;
        throw error;
    }

    const verificationResult = await verificationResponse.json();
    if (!verificationResult.success) {
        const error = new Error('Turnstile verification rejected');
        error.statusCode = 400;
        throw error;
    }
}

async function sendEmail({ name, email, message }) {
    const resendApiKey = process.env.RESEND_API_KEY;
    const fromEmail = process.env.RESEND_FROM_EMAIL;
    const toEmail = process.env.CONTACT_TO_EMAIL || 'YOUNESMMR10@GMAIL.COM';

    if (!resendApiKey || !fromEmail) {
        throw new Error('Email service is not configured');
    }

    const subject = `Portfolio inquiry from ${name}`;
    const escapedName = escapeHtml(name);
    const escapedEmail = escapeHtml(email);
    const escapedMessage = escapeHtml(message).replace(/\n/g, '<br>');

    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            from: fromEmail,
            to: [toEmail],
            reply_to: email,
            subject,
            html: `
                <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111;">
                    <h2>New portfolio contact submission</h2>
                    <p><strong>Name:</strong> ${escapedName}</p>
                    <p><strong>Email:</strong> ${escapedEmail}</p>
                    <p><strong>Message:</strong><br>${escapedMessage}</p>
                </div>
            `,
            text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}`,
        }),
    });

    if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`Resend failed: ${response.status} ${errorBody}`);
    }
}

function validateSubmission(body) {
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const message = String(body.message || '').trim();
    const honeypot = String(body._honey || body.honey || '').trim();
    const turnstileToken = String(body.turnstileToken || body['cf-turnstile-response'] || '').trim();

    if (honeypot) {
        const error = new Error('Spam detected');
        error.statusCode = 400;
        throw error;
    }

    if (!name || name.length > MAX_NAME_LENGTH) {
        const error = new Error('Invalid name');
        error.statusCode = 400;
        throw error;
    }

    if (!EMAIL_REGEX.test(email)) {
        const error = new Error('Invalid email');
        error.statusCode = 400;
        throw error;
    }

    if (!message || message.length > MAX_MESSAGE_LENGTH) {
        const error = new Error('Invalid message');
        error.statusCode = 400;
        throw error;
    }

    return { name, email, message, turnstileToken };
}

function sendJson(res, statusCode, payload, headers = {}) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    Object.entries(headers).forEach(([key, value]) => res.setHeader(key, value));
    res.end(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
    let allowedOrigin;

    try {
        allowedOrigin = getAllowedOrigin();
    } catch (error) {
        sendJson(res, 500, { ok: false, error: error.message });
        return;
    }

    const responseHeaders = createResponseHeaders(allowedOrigin);
    Object.entries(responseHeaders).forEach(([key, value]) => res.setHeader(key, value));

    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
    }

    if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, responseHeaders);
        return;
    }

    const requestOrigin = req.headers.origin;
    if (requestOrigin && requestOrigin !== allowedOrigin) {
        sendJson(res, 403, { ok: false, error: 'Origin not allowed' }, responseHeaders);
        return;
    }

    let submission;
    try {
        const body = getBody(req);
        submission = validateSubmission(body);

        await enforceRateLimit(getRequestIp(req));
        await verifyTurnstile(submission.turnstileToken, getRequestIp(req));
        await sendEmail(submission);
    } catch (error) {
        const statusCode = error.statusCode || 500;
        if ((req.headers.accept || '').includes('application/json')) {
            sendJson(res, statusCode, { ok: false, error: error.message }, responseHeaders);
            return;
        }

        res.statusCode = statusCode;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        Object.entries(responseHeaders).forEach(([key, value]) => res.setHeader(key, value));
        res.end(error.message);
        return;
    }

    if ((req.headers.accept || '').includes('application/json')) {
        sendJson(res, 200, { ok: true, message: 'Message sent' }, responseHeaders);
        return;
    }

    res.statusCode = 303;
    res.setHeader('Location', '/?contact=sent#studio');
    Object.entries(responseHeaders).forEach(([key, value]) => res.setHeader(key, value));
    res.end();
};