'use strict';

const sleep = require('./sleep');

/**
 * Verilen async fonksiyonu belirtilen sayıda yeniden dener.
 *
 * @template T
 * @param {(attempt: number) => Promise<T>} fn
 * @param {object}   [options]
 * @param {number}   [options.attempts=3]   toplam deneme sayısı
 * @param {number}   [options.delay=750]    ilk bekleme süresi (ms); her denemede katlanır
 * @param {boolean}  [options.exponential=true]  üstel bekleme aktif mi?
 * @param {(error: Error, attempt: number) => boolean|void} [options.onError]
 *   Her hata sonrası çağrılır. `false` döndürürse deneme durdurulur.
 * @returns {Promise<T>}
 */
async function retry(fn, { attempts = 3, delay = 750, exponential = true, onError } = {}) {
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            return await fn(attempt);
        } catch (error) {
            lastError = error;

            if (typeof onError === 'function') {
                const cont = onError(error, attempt);
                if (cont === false) break;
            }

            if (attempt < attempts) {
                const wait = exponential ? delay * attempt : delay;
                await sleep(wait);
            }
        }
    }

    throw lastError;
}

module.exports = retry;
