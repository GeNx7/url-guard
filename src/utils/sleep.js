'use strict';

/**
 * Belirtilen süre kadar bekler.
 * @param {number} ms  bekleme süresi (milisaniye)
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = sleep;
