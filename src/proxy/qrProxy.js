const { createAgent, isSocks } = require('./agents');
const logger = require('../logs/logger');

/**
 * QR giriş akışını seçili proxy üzerinden geçirir.
 *
 * discord.js-selfbot-v13'in QR girişi (RemoteAuth) ws ve global fetch
 * kullanıyor; ikisi de proxy agent kabul etmiyor. Bu yüzden yalnızca
 * CLI süreci boyunca geçici olarak yamalıyoruz.
 *
 * @param {object|null} proxy
 * @returns {() => void} temizleme fonksiyonu
 */
function installQrProxy(proxy) {
    if (!proxy) return () => {};

    const cleanups = [];
    const label = `${proxy.protocol}://${proxy.host}:${proxy.port}`;

    // REST/fetch tarafı: undici global dispatcher.
    if (!isSocks(proxy)) {
        try {
            const undici = require('undici');
            const previous = typeof undici.getGlobalDispatcher === 'function'
                ? undici.getGlobalDispatcher()
                : null;
            undici.setGlobalDispatcher(new undici.ProxyAgent(proxy.url));
            cleanups.push(() => {
                if (previous) undici.setGlobalDispatcher(previous);
            });
            logger.info(`QR fetch proxy aktif: ${label}`);
        } catch (error) {
            logger.warn(`QR fetch proxy kurulamadı: ${error.message}`);
        }
    } else {
        logger.warn('QR fetch proxy SOCKS desteklemiyor; fetch doğrudan gidecek.');
    }

    // WebSocket tarafı: RemoteAuth `new WebSocket(url, { headers })` çağırıyor.
    try {
        const wsPath = require.resolve('ws');
        const OriginalWebSocket = require(wsPath);
        const agent = createAgent(proxy);

        function PatchedWebSocket(address, protocols, options) {
            if (typeof protocols === 'object' && protocols !== null) {
                options = protocols;
                protocols = undefined;
            }
            const finalOptions = options?.agent ? options : { ...(options || {}), agent };
            return new OriginalWebSocket(address, protocols, finalOptions);
        }

        PatchedWebSocket.prototype = OriginalWebSocket.prototype;
        Object.setPrototypeOf(PatchedWebSocket, OriginalWebSocket);
        require.cache[wsPath].exports = PatchedWebSocket;

        cleanups.push(() => {
            require.cache[wsPath].exports = OriginalWebSocket;
        });
        logger.info(`QR WebSocket proxy aktif: ${label}`);
    } catch (error) {
        logger.warn(`QR WebSocket proxy kurulamadı: ${error.message}`);
    }

    return () => {
        for (const cleanup of cleanups.reverse()) {
            try {
                cleanup();
            } catch {
                // yoksay
            }
        }
    };
}

module.exports = { installQrProxy };
