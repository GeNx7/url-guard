'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('discord.js-selfbot-v13');
const Settings = require('./config/settings');
const logger = require('./logs/logger');
const { connectMongo } = require('./db/mongo');
const proxyManager = require('./proxy/proxyManager');
const { validateToken, loginWithCredentials } = require('./auth/discordLogin');
const { getToken, saveToken, invalidate } = require('./auth/tokenCache');
const {
    getAccount,
    decryptAccount,
    setStatus,
    ensureAccountFromEnv,
} = require('./auth/accountManager');
const { AuthError, CaptchaRequiredError } = require('./auth/errors');
const { hookClientMfa } = require('./auth/mfaManager');
const { stopPolling } = require('./guard/vanityGuard');
const sleep = require('./utils/sleep');

const eventsPath = path.join(__dirname, 'Events');

// Bu kodlar kalıcıdır; PM2 restart döngüsü hesabı daha fazla yormasın diye
// süreç exit code 2 ile durur (ecosystem.config.js -> stop_exit_codes).
const FATAL_GATEWAY_CODES = new Set([4003, 4004, 4010, 4011, 4012, 4013, 4014]);

// Gateway watchdog: bağlantı koptuğunda belirli süre içinde yeniden bağlanamazsa process'i sonlandırır.
const GATEWAY_WATCHDOG_MS = 30_000;

let client = null;
let shuttingDown = false;
let authFailure = false;
let lastAutoLoginAttempt = 0;
let lastCaptchaAlert = 0;
let gatewayWatchdog = null;
let tokenWatchTimer = null;

function clearGatewayWatchdog() {
    if (gatewayWatchdog) {
        clearTimeout(gatewayWatchdog);
        gatewayWatchdog = null;
    }
}

function clearTokenWatch() {
    if (tokenWatchTimer) {
        clearInterval(tokenWatchTimer);
        tokenWatchTimer = null;
    }
}

/**
 * Verilen hatanın bir kimlik/token hatası olup olmadığını belirler.
 */
function isAuthError(error) {
    if (!error) return false;
    if (error instanceof AuthError) return true;

    const status = Number(error.status || error.httpStatus || error.code);
    if (status === 401 || status === 4003 || status === 4004) return true;

    const text = `${error.name || ''} ${error.message || ''} ${error.code || ''}`.toLowerCase();
    return /invalid token|token_invalid|unauthorized|authentication failed|not authenticated/.test(text);
}

/**
 * Token/oturum kalıcı olarak reddedildiğinde çağrılır.
 * Tekrar tekrar giriş denemesi yapmaz; PM2'nin restart döngüsünü durdurur.
 */
async function failAuth(title, detail, exitCode = 2) {
    if (authFailure || shuttingDown) return;
    authFailure = true;

    clearGatewayWatchdog();
    clearTokenWatch();
    stopPolling();

    logger.error(`${title}: ${detail}`);
    invalidate();
    await setStatus('expired', detail).catch(() => {});

    await Promise.race([
        logger
            .sendAlert(
                title,
                [
                    detail,
                    '',
                    'Token yenilenmeli. Yerel terminalde:',
                    '`npm run set-token` veya `npm run qr-login`',
                    'Token\'ı sohbete yapıştırma.',
                    'Yeni token girildikten sonra: `pm2 restart url-guard`',
                ].join('\n'),
                'auth-failure',
            )
            .catch(() => {}),
        sleep(4000),
    ]);

    try {
        if (client) client.destroy();
    } catch {
        // yoksay
    }
    client = null;

    setTimeout(() => process.exit(exitCode), 500);
}

function attachEvents(target) {
    const files = fs.readdirSync(eventsPath).filter(f => f.endsWith('.js'));

    for (const file of files) {
        const event = require(path.join(eventsPath, file));
        if (!event?.name || typeof event.execute !== 'function') {
            logger.warn(`Geçersiz event dosyası: ${file}`);
            continue;
        }

        const handler = (...args) => {
            Promise.resolve(event.execute(...args, target)).catch(err => {
                logger.error(`[${event.name}] Event hatası:`, err);
            });
        };

        if (event.once) target.once(event.name, handler);
        else target.on(event.name, handler);
    }
}

function createClient() {
    const options = {
        presence: { status: Settings.Presence.Status },
        TOTPKey: Settings.TotpSecret ? Settings.TotpSecret.replace(/\s+/g, '').toUpperCase() : undefined,
    };

    const httpAgent = proxyManager.getHttpAgentOption();
    if (httpAgent) options.http = { agent: httpAgent };

    const wsAgent = proxyManager.getWsAgent();
    if (wsAgent) options.ws = { agent: wsAgent };

    const created = new Client(options);
    hookClientMfa(created);
    attachEvents(created);

    // ---- hata yönetimi ----

    created.on('error', err => {
        if (isAuthError(err)) {
            failAuth('Gateway kimlik hatası', err.message);
            return;
        }
        logger.error('Client error:', err);
    });

    created.on('shardError', (err, shardId) => {
        if (isAuthError(err)) {
            failAuth('Gateway kimlik hatası', `Shard ${shardId}: ${err.message}`);
            return;
        }
        logger.error(`Shard ${shardId} error:`, err);
    });

    created.on('shardDisconnect', (event, shardId) => {
        if (authFailure || shuttingDown) return;

        const code = Number(event?.code);
        logger.warn(`Shard ${shardId} bağlantısı koptu (code: ${code || '?'}).`);

        if (FATAL_GATEWAY_CODES.has(code)) {
            const detail =
                code === 4014
                    ? 'Gateway bağlantısı reddedildi (4014 - intents/bağlantı izni).'
                    : `Gateway kimlik doğrulaması başarısız (${code}). Token yenilenmeli.`;
            failAuth('Gateway oturumu reddedildi', detail);
            return;
        }

        // Proxy ölmüşse gateway sonsuza kadar yeniden bağlanmayı denemesin.
        // Watchdog: N saniye içinde shardReady / ready gelmezse çık.
        clearGatewayWatchdog();
        gatewayWatchdog = setTimeout(() => {
            if (authFailure || shuttingDown) return;
            logger.error(
                `Gateway ${GATEWAY_WATCHDOG_MS / 1000}s içinde yeniden bağlanamadı. ` +
                'Süreç yeniden başlatılıyor.',
            );
            process.exit(3);
        }, GATEWAY_WATCHDOG_MS);

        if (typeof gatewayWatchdog.unref === 'function') gatewayWatchdog.unref();
    });

    created.on('invalidated', () => {
        failAuth(
            'Oturum geçersiz kılındı',
            'Discord istemci oturumunu geçersiz kıldı. Token yenilenmeli.',
        );
    });

    created.on('shardReconnecting', shardId =>
        logger.info(`Shard ${shardId} yeniden bağlanıyor...`),
    );
    created.on('shardReady', () => clearGatewayWatchdog());
    created.on('ready', () => clearGatewayWatchdog());
    created.on('shardResume', (shardId, replayed) => {
        clearGatewayWatchdog();
        logger.info(`Shard ${shardId} devam etti (${replayed} event tekrarlandı).`);
    });

    return created;
}

// ---- token alma ----

async function acquireToken() {
    let transientFailures = 0;

    while (!shuttingDown) {
        const cachedToken = await getToken(true);
        let tokenRejected = false;

        if (cachedToken) {
            try {
                const user = await validateToken(cachedToken);
                if (user) {
                    logger.info(`Token doğrulandı: ${user.username} (${user.id})`);
                    await setStatus('active');
                    return cachedToken;
                }

                tokenRejected = true;
                logger.error('Kayıtlı token geçersiz (HTTP 401).');
                invalidate();
                await setStatus('expired', 'Token geçersiz (HTTP 401)').catch(() => {});
            } catch (err) {
                if (err instanceof AuthError) {
                    tokenRejected = true;
                    logger.error(`Token reddedildi: ${err.message}`);
                    invalidate();
                    await setStatus('expired', err.message).catch(() => {});
                } else {
                    transientFailures += 1;
                    logger.warn(`Token doğrulanamadı (${transientFailures}/3): ${err.message}`);

                    if (transientFailures >= 3) {
                        await logger
                            .sendAlert(
                                'Token doğrulanamadı',
                                `Discord token kontrolü 3 kez başarısız: ${err.message}`,
                                'token-check-failed',
                            )
                            .catch(() => {});
                        return null;
                    }

                    await sleep(5000);
                    continue;
                }
            }
        }

        if (tokenRejected && !Settings.Auth.AutoLoginEnabled) {
            // Eğer .env içinde farklı ve taze bir token varsa onu dene
            if (Settings.DiscordToken && Settings.DiscordToken !== cachedToken) {
                logger.info('.env içindeki DISCORD_TOKEN deneniyor...');
                await saveToken(Settings.DiscordToken);
                continue;
            }

            await logger
                .sendAlert(
                    'Token yenilenmeli',
                    [
                        'Kayıtlı Discord token\'ı reddedildi.',
                        'Yerel terminalde yeni token gir:',
                        '`npm run set-token` veya `npm run qr-login`',
                        'Token\'ı sohbete yapıştırma.',
                    ].join('\n'),
                    'token-invalid',
                )
                .catch(() => {});
            return null;
        }

        const accountDoc = await getAccount();
        if (!accountDoc) {
            logger.error('Hesap kaydı yok. `node src/cli.js add-account` komutunu çalıştır.');
            await logger
                .sendAlert(
                    'Hesap tanımlı değil',
                    'URL Guard için hesap eklenmemiş. Yerel terminalde `node src/cli.js add-account` çalıştır.',
                    'no-account',
                )
                .catch(() => {});
            return null;
        }

        const account = decryptAccount(accountDoc);

        if (!Settings.Auth.AutoLoginEnabled) {
            logger.error(
                'Geçerli token yok ve otomatik giriş kapalı (AUTO_LOGIN_ENABLED=false). ' +
                '`npm run set-token` veya `npm run qr-login` ile yeni token gir.',
            );
            await setStatus('expired', 'Token yok; otomatik giriş kapalı').catch(() => {});
            await logger
                .sendAlert(
                    'Token yok',
                    [
                        'Geçerli token yok ve otomatik giriş kapalı.',
                        'Yerel terminalde `npm run set-token` veya `npm run qr-login` çalıştır.',
                    ].join('\n'),
                    'no-token-auto-login-off',
                )
                .catch(() => {});
            return null;
        }

        if (!account.email || !account.password) {
            logger.warn(
                'Geçerli token yok ve e-posta/şifre kayıtlı değil. ' +
                '`npm run set-token` ile yeni token gir.',
            );
            await logger
                .sendAlert(
                    'Token yok',
                    'Geçerli token yok; e-posta/şifre kayıtlı değil. `npm run set-token` çalıştır.',
                    'no-credentials',
                )
                .catch(() => {});
            return null;
        }

        if (Date.now() - lastAutoLoginAttempt < Settings.Vanity.AutoLoginCooldownMs) {
            logger.warn('Otomatik giriş bekleme süresinde; yeni token girilmesi bekleniyor.');
            return null;
        }

        lastAutoLoginAttempt = Date.now();

        try {
            logger.info('Otomatik giriş deneniyor...');
            const token = await loginWithCredentials(account);
            await saveToken(token);
            await setStatus('active');
            logger.info('Yeni token alındı ve veritabanına kaydedildi.');
            return token;
        } catch (err) {
            if (err instanceof CaptchaRequiredError) {
                await setStatus('captcha_required', err.message).catch(() => {});
                logger.error(`Captcha gerekli: ${err.message}`);

                if (Date.now() - lastCaptchaAlert > 3_600_000) {
                    lastCaptchaAlert = Date.now();
                    await logger
                        .sendAlert(
                            'Captcha gerekli',
                            [
                                'Discord otomatik girişte captcha istedi.',
                                'Tarayıcıdan Discord\'a girip yeni token al ve yerel terminalde:',
                                '`npm run set-token` veya `npm run qr-login`',
                                '',
                                `Hata: ${err.message}`,
                            ].join('\n'),
                            'captcha-required',
                        )
                        .catch(() => {});
                }
            } else {
                await setStatus('expired', err.message).catch(() => {});
                logger.error(`Otomatik giriş başarısız: ${err.message}`);
                await logger
                    .sendAlert('Otomatik giriş başarısız', err.message, 'auto-login-failed')
                    .catch(() => {});
            }

            return null;
        }
    }

    return null;
}

// ---- bootstrap ----

async function bootstrap() {
    logger.info('URL Guard başlatılıyor...');

    if (!Settings.ServerID) {
        logger.error('SERVER_ID eksik. .env dosyasını kontrol et.');
        process.exit(2);
    }

    if (!/^[0-9a-f]{64}$/i.test(Settings.EncryptionKey)) {
        logger.error(
            'ENCRYPTION_KEY geçersiz. 64 karakterlik hex olmalı. ' +
            'Üretmek için: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
        );
        process.exit(2);
    }

    logger.info(`Mod: ${Settings.Vanity.DryRun ? 'KURU ÇALIŞMA (geri alma/ban yok)' : 'CANLI'}`);
    logger.info(
        `Ban: ${Settings.Vanity.BanOffender ? 'açık' : 'kapalı'} | ` +
        `Otomatik giriş: ${Settings.Auth.AutoLoginEnabled ? 'açık' : 'kapalı'} | ` +
        `Proxy: ${Settings.Proxy.Enabled ? 'açık' : 'kapalı'}`,
    );

    await connectMongo();
    await ensureAccountFromEnv();

    try {
        await proxyManager.init();
    } catch (err) {
        logger.error(`Proxy başlatma hatası: ${err.message}`);
        await logger
            .sendAlert('Proxy başlatma hatası', err.message, 'proxy-init-failed')
            .catch(() => {});
        process.exit(2);
    }

    let loginAttempts = 0;

    while (!shuttingDown) {
        const token = await acquireToken();
        if (!token) {
            if (!shuttingDown) {
                logger.error(
                    'Kimlik doğrulama tamamlanamadı. Süreç durduruluyor ' +
                    '(PM2 stop_exit_codes=2). Yeni token girip `pm2 restart` çalıştır.',
                );
                process.exit(2);
            }
            return;
        }

        const current = createClient();
        client = current;

        try {
            await current.login(token);
            logger.info('Gateway bağlantısı kuruldu.');
            startTokenWatch();
            return;
        } catch (err) {
            logger.error(`Login başarısız: ${err.message}`);
            invalidate();
            try { current.destroy(); } catch { /* yoksay */ }
            client = null;

            if (isAuthError(err)) {
                await failAuth('Gateway girişi reddedildi', err.message);
                return;
            }

            loginAttempts += 1;
            if (loginAttempts >= 3) {
                await logger
                    .sendAlert(
                        'Gateway bağlantısı kurulamadı',
                        `3 deneme başarısız oldu: ${err.message}`,
                        'gateway-login-failed',
                    )
                    .catch(() => {});
                process.exit(1);
            }

            await sleep(5000 * loginAttempts);
        }
    }
}

// ---- periyodik token kontrolü ----

function startTokenWatch() {
    clearTokenWatch();

    tokenWatchTimer = setInterval(async () => {
        if (authFailure || shuttingDown) return;

        try {
            const token = await getToken(true);
            if (!token) return;

            const user = await validateToken(token);
            if (user === null) {
                await failAuth('Token artık geçersiz', 'Periyodik token kontrolü HTTP 401 döndü.');
            }
        } catch (err) {
            if (err instanceof AuthError) {
                await failAuth('Token kontrolü başarısız', err.message);
            }
            // Ağ hatası — sonraki kontrolde tekrar dene
        }
    }, 15 * 60 * 1000);

    if (typeof tokenWatchTimer.unref === 'function') tokenWatchTimer.unref();
}

// ---- graceful shutdown ----

async function shutdown(signal = 'SIGINT') {
    if (shuttingDown) return;
    shuttingDown = true;
    clearGatewayWatchdog();
    clearTokenWatch();
    stopPolling();
    logger.info(`${signal} alındı, kapatılıyor...`);

    try {
        if (client) client.destroy();
    } catch { /* yoksay */ }

    process.exit(0);
}

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', reason => {
    logger.error('Unhandled rejection:', reason);
    if (isAuthError(reason)) {
        failAuth('Yakalanmamış kimlik hatası', reason?.message || String(reason));
    }
});

process.on('uncaughtException', err => {
    logger.error('Uncaught exception:', err);
    setTimeout(() => process.exit(1), 1000);
});

bootstrap().catch(err => {
    logger.error('Başlatma hatası:', err);
    process.exit(1);
});
