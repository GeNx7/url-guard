'use strict';

/**
 * Verilen işi en fazla `limit` eşzamanlı görevle çalıştırır.
 * Sonuçlar girdi sırasıyla döner.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} iteratee
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, iteratee) {
    if (!items.length) return [];

    const results = new Array(items.length);
    let nextIndex = 0;

    const workerCount = Math.max(1, Math.min(limit, items.length));

    async function worker() {
        while (true) {
            const current = nextIndex++;
            if (current >= items.length) return;
            results[current] = await iteratee(items[current], current);
        }
    }

    await Promise.all(Array.from({ length: workerCount }, worker));
    return results;
}

module.exports = mapLimit;
