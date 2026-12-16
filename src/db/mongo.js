'use strict';

const mongoose = require('mongoose');
const Settings = require('../config/settings');
const logger = require('../logs/logger');
const sleep = require('../utils/sleep');

/**
 * MongoDB bağlantısı kurar. Yeniden deneme desteği vardır.
 *
 * mongoose.connection.readyState tek kaynak-of-truth olarak kullanılır;
 * ayrı bir `connected` değişkeni tutulmaz — tutarsızlık riski ortadan kalkar.
 *
 * readyState değerleri:
 *   0 = disconnected, 1 = connected, 2 = connecting, 3 = disconnecting
 */
async function connectMongo({ retries = 5, delay = 5000 } = {}) {
    if (mongoose.connection.readyState === 1) return mongoose.connection;

    mongoose.set('strictQuery', false);

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            await mongoose.connect(Settings.MongoURI, {
                serverSelectionTimeoutMS: 10_000,
            });
            logger.info('MongoDB bağlantısı kuruldu.');
            return mongoose.connection;
        } catch (error) {
            logger.error(`MongoDB bağlantı hatası (${attempt}/${retries}): ${error.message}`);
            if (attempt < retries) await sleep(delay);
        }
    }

    throw new Error('MongoDB bağlantısı kurulamadı. MongoDB servisinin çalıştığını kontrol et.');
}

mongoose.connection.on('error', err => {
    logger.error(`MongoDB hatası: ${err.message}`);
});

mongoose.connection.on('disconnected', () => {
    // Kasıtlı disconnect (shutdown) sırasında zaten readyState güncellenir;
    // yalnızca daha önce bağlanılmışsa uyar.
    logger.warn('MongoDB bağlantısı koptu.');
});

mongoose.connection.on('reconnected', () => {
    logger.info('MongoDB bağlantısı yeniden kuruldu.');
});

module.exports = { connectMongo, mongoose };
