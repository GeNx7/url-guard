'use strict';

const { getAccount, decryptAccount, setToken } = require('./accountManager');

// Token cache TTL: 5 dakika (gereksiz DB çağrısını azaltır)
const TTL_MS = 5 * 60 * 1000;

let cache = {
    token: null,
    at: 0,
    account: null,
};

/**
 * MongoDB'deki hesap kaydından token'ı çözer.
 * TTL_MS boyunca bellek içi cache kullanır.
 *
 * @param {boolean} [force=false]  cache'i atlayarak taze veri çek
 * @returns {Promise<string|null>}
 */
async function getToken(force = false) {
    if (!force && cache.token && Date.now() - cache.at < TTL_MS) return cache.token;

    const doc = await getAccount();
    if (!doc) {
        cache = { token: null, at: Date.now(), account: null };
        return null;
    }

    const account = decryptAccount(doc);
    cache = {
        token: account.token || null,
        at: Date.now(),
        account,
    };
    return cache.token;
}

/** Cache'i ve token'ı geçersiz kılar. */
function invalidate() {
    cache = { token: null, at: 0, account: null };
}

/** Yeni token'ı hem DB'ye hem cache'e yazar. */
async function saveToken(token) {
    await setToken(token);
    cache = { token: token || null, at: Date.now(), account: cache.account };
}

/** Cache'teki çözülmüş hesap nesnesini döndürür (DB çağrısı yapmaz). */
function getCachedAccount() {
    return cache.account;
}

module.exports = { getToken, invalidate, saveToken, getCachedAccount };
