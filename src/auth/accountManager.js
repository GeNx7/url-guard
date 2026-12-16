'use strict';

const Account = require('../db/schemas/Account');
const { encrypt, decrypt } = require('./crypto');
const Settings = require('../config/settings');
const logger = require('../logs/logger');

/** Tek hesap kaydını döndürür (şifreli). */
async function getAccount() {
    return Account.findOne({ accountId: 'main' });
}

/** Hesap belgesindeki şifreli alanları çözer. */
function decryptAccount(account) {
    if (!account) return null;
    return {
        accountId:      account.accountId,
        email:          decrypt(account.email),
        password:       decrypt(account.password),
        totpSecret:     decrypt(account.totpSecret),
        token:          decrypt(account.token),
        tokenUpdatedAt: account.tokenUpdatedAt,
        status:         account.status,
        lastError:      account.lastError,
    };
}

/** Hesap belgesini çekip fields'ları çözerek döndürür. */
async function getDecryptedAccount() {
    return decryptAccount(await getAccount());
}

/**
 * Hesap kaydını oluşturur veya günceller.
 * Sadece geçilen alanlar güncellenir; diğerleri değişmez.
 */
async function upsertAccount({ email, password, totpSecret, token } = {}) {
    const update = {};

    if (email     !== undefined) update.email      = encrypt(email);
    if (password  !== undefined) update.password   = encrypt(password);
    if (totpSecret !== undefined) update.totpSecret = encrypt(totpSecret);
    if (token     !== undefined) {
        update.token          = encrypt(token);
        update.tokenUpdatedAt = token ? new Date() : null;
        update.status         = 'active';
        update.lastError      = '';
    }

    return Account.findOneAndUpdate(
        { accountId: 'main' },
        { $set: update, $setOnInsert: { accountId: 'main' } },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
}

/** Yalnızca token alanını günceller ve durumu 'active' yapar. */
async function setToken(token) {
    await Account.updateOne(
        { accountId: 'main' },
        {
            $set: {
                token:          encrypt(token),
                tokenUpdatedAt: new Date(),
                status:         'active',
                lastError:      '',
            },
            $setOnInsert: { accountId: 'main' },
        },
        { upsert: true },
    );
}

/** Hesap durumunu günceller. */
async function setStatus(status, lastError = '') {
    await Account.updateOne(
        { accountId: 'main' },
        {
            $set: {
                status,
                lastError: String(lastError || '').slice(0, 500),
            },
            $setOnInsert: { accountId: 'main' },
        },
        { upsert: true },
    );
}

/**
 * .env'deki DISCORD_TOKEN ve TOTP_SECRET değerlerinden hesap kaydı oluşturur/günceller.
 */
async function ensureAccountFromEnv() {
    const existing = await getAccount();
    if (existing) {
        const decrypted = decryptAccount(existing);
        const update = {};

        if (Settings.DiscordToken && Settings.DiscordToken !== decrypted.token) {
            logger.info('DISCORD_TOKEN .env içinde bulundu/güncellendi, veritabanına kaydediliyor.');
            update.token = Settings.DiscordToken;
        }

        if (Settings.TotpSecret && Settings.TotpSecret !== decrypted.totpSecret) {
            logger.info('TOTP_SECRET .env içinde güncellendi, veritabanına kaydediliyor.');
            update.totpSecret = Settings.TotpSecret;
        }

        if (Object.keys(update).length > 0) {
            return upsertAccount(update);
        }
        return existing;
    }

    if (!Settings.DiscordToken && !Settings.TotpSecret) return null;

    logger.info('.env içinde kimlik bilgileri bulundu, hesap kaydı oluşturuluyor.');
    return upsertAccount({
        token: Settings.DiscordToken,
        totpSecret: Settings.TotpSecret,
    });
}

/** Hesap kaydını siler. */
async function removeAccount() {
    return Account.deleteOne({ accountId: 'main' });
}

module.exports = {
    getAccount,
    getDecryptedAccount,
    decryptAccount,
    upsertAccount,
    setToken,
    setStatus,
    ensureAccountFromEnv,
    removeAccount,
};
