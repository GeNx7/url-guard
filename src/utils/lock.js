'use strict';

/**
 * Mutex benzeri kilitleme yapısı.
 *
 * Her key için en fazla bir işlem aynı anda çalışabilir.
 * releaseLater(): lock'u belirli ms sonra serbest bırakır;
 * bu süre zarfında gelen yeni istekler reddedilir.
 */
class KeyedLock {
    constructor() {
        /** @type {Map<string, ReturnType<typeof setTimeout>|true>} */
        this.keys = new Map();
    }

    has(key) {
        return this.keys.has(key);
    }

    /**
     * Key'i kilitler.
     * @returns {boolean} true = kilitleme başarılı; false = zaten kilitli
     */
    acquire(key) {
        if (this.keys.has(key)) return false;
        this.keys.set(key, true);
        return true;
    }

    /** Key'i hemen serbest bırakır. */
    release(key) {
        const existing = this.keys.get(key);
        if (existing && existing !== true) clearTimeout(existing);
        this.keys.delete(key);
    }

    /**
     * Key'i `ms` milisaniye sonra serbest bırakır.
     * Bu süre içinde acquire() çağrıları false döner.
     */
    releaseLater(key, ms) {
        // Önceki zamanlayıcı varsa iptal et
        const existing = this.keys.get(key);
        if (existing && existing !== true) clearTimeout(existing);

        const timer = setTimeout(() => this.keys.delete(key), ms);
        if (typeof timer.unref === 'function') timer.unref();
        this.keys.set(key, timer);
    }
}

module.exports = KeyedLock;
