'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

// ---- yardımcılar ----

function toBool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    return ['1', 'true', 'yes', 'on', 'evet', 'açık', 'acik'].includes(
        String(value).toLowerCase(),
    );
}

function toInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
}

function toList(value) {
    return (value || '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function env(key, fallback = '') {
    return (process.env[key] || fallback).trim();
}

// ---- ayarlar ----

module.exports = {
    OwnerID:       toList(process.env.OWNER_ID),
    ServerID:      env('SERVER_ID'),
    MongoURI:      env('MONGO_URI', 'mongodb://127.0.0.1:27017/url-guard'),
    EncryptionKey: env('ENCRYPTION_KEY'),
    DiscordToken:  env('DISCORD_TOKEN'),
    TotpSecret:    env('TOTP_SECRET') || env('DISCORD_TOTP_SECRET'),
    Debug:         toBool(process.env.DEBUG, false),

    Presence: {
        Status:  env('PRESENCE_STATUS', 'online'),
        Message: env('PRESENCE_MESSAGE', ''),
        Type:    toInt(process.env.PRESENCE_TYPE, 0),
    },

    Auth: {
        // E-posta + şifre ile otomatik giriş varsayılan KAPALI.
        // Hesap kilidi / captcha / oturum düşürme riskini azaltır.
        AutoLoginEnabled: toBool(process.env.AUTO_LOGIN_ENABLED, false),
    },

    Vanity: {
        LogChannelID: env('VANITY_LOG_CHANNEL_ID'),

        // Kuru çalışma: değişikliği tespit eder, loglar ve uyarır; PATCH/ban atmaz.
        DryRun:      toBool(process.env.VANITY_DRY_RUN, false),
        BanOffender: toBool(process.env.VANITY_BAN_OFFENDER, false),

        RestoreAttempts:   Math.max(1, toInt(process.env.VANITY_RESTORE_ATTEMPTS, 3)),
        RestoreDelayMs:    Math.max(250, toInt(process.env.VANITY_RESTORE_DELAY_MS, 800)),
        RestoreCooldownMs: Math.max(0, toInt(process.env.VANITY_RESTORE_COOLDOWN_MS, 10_000)),
        MaxRestoresPerHour:Math.max(1, toInt(process.env.VANITY_MAX_RESTORES_PER_HOUR, 10)),
        PollIntervalMs:    Math.max(15_000, toInt(process.env.VANITY_POLL_INTERVAL_MS, 60_000)),
        LockReleaseMs:     Math.max(5_000, toInt(process.env.VANITY_LOCK_RELEASE_MS, 15_000)),

        AllowedCodes: toList(process.env.VANITY_ALLOWED_CODES).map(c => c.toLowerCase()),

        AutoLoginCooldownMs: Math.max(60_000,  toInt(process.env.AUTO_LOGIN_COOLDOWN_MS, 600_000)),
        AlertCooldownMs:     Math.max(60_000,  toInt(process.env.ALERT_COOLDOWN_MS, 3_600_000)),
    },

    Proxy: {
        Enabled:        toBool(process.env.PROXY_ENABLED, false),
        Strict:         toBool(process.env.PROXY_STRICT, true),
        Sticky:         toBool(process.env.PROXY_STICKY, true),
        RequireWs:      toBool(process.env.PROXY_REQUIRE_WS, true),
        RestartOnDead:  toBool(process.env.PROXY_RESTART_ON_DEAD, true),
        AllowSocks:     toBool(process.env.PROXY_ALLOW_SOCKS, false),

        ApiUrl:  env('PROXY_API_URL'),
        ApiKey:  env('PROXY_API_KEY'),
        Format:  env('PROXY_API_FORMAT', 'auto').toLowerCase(),

        HealthcheckUrl: env('PROXY_HEALTHCHECK_URL', 'https://discord.com/api/v9/gateway'),
        Sources: (process.env.PROXY_SOURCES || '')
            .split(/[\r\n,;]+/)
            .map(s => s.trim())
            .filter(Boolean),

        TimeoutMs:         Math.max(3_000,  toInt(process.env.PROXY_TIMEOUT_MS, 10_000)),
        RefreshIntervalMs: Math.max(60_000, toInt(process.env.PROXY_REFRESH_INTERVAL_MS, 600_000)),
        MaxTest:           Math.max(1,      toInt(process.env.PROXY_MAX_TEST, 25)),
        Concurrency:       Math.min(20, Math.max(1, toInt(process.env.PROXY_CONCURRENCY, 8))),
        CheckLimit:        Math.min(500, Math.max(1, toInt(process.env.PROXY_CHECK_LIMIT, 80))),
        List:              env('PROXY_LIST'),

        // ---- Proxy güvenlik kontrolü ----
        RiskCheck:          toBool(process.env.PROXY_RISK_CHECK, true),
        IpCheckUrl:         env('PROXY_IP_CHECK_URL', 'https://ipwho.is/'),
        IpStabilityChecks:  Math.min(5, Math.max(1, toInt(process.env.PROXY_IP_STABILITY_CHECKS, 3))),
        IpStabilityDelayMs: Math.max(0, toInt(process.env.PROXY_IP_STABILITY_DELAY_MS, 1200)),
        BlockHosting:       toBool(process.env.PROXY_BLOCK_HOSTING, true),
        ExpectedCountry:    env('PROXY_EXPECTED_COUNTRY').toUpperCase(),
        BlockedAsns:        toList(process.env.PROXY_BLOCKED_ASNS).map(a => a.toUpperCase()),
        RiskRequireInfo:    toBool(process.env.PROXY_RISK_REQUIRE_INFO, true),
    },

    Alerts: {
        WebhookURL: env('ALERT_WEBHOOK_URL'),
    },

    // Unicode escape ile tanımlandığı için encoding sorunlarından etkilenmez.
    Emojis: {
        Shield:      '\u{1F6E1}\uFE0F',     // 🛡️
        Star:        '\u2B50',             // ⭐
        Check:       '\u2705',             // ✅
        Mark:        '\u274C',             // ❌
        Info:        '\u2139\uFE0F',       // ℹ️
        Wait:        '\u23F3',             // ⏳
        Exclamation: '\u26A0\uFE0F',       // ⚠️
        ArrowRight:  '\u27A1\uFE0F',       // ➡️
    },
};
