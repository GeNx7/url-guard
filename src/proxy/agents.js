const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

function isSocks(proxy) {
    return /^socks/i.test(proxy.protocol);
}

function createAgent(proxy) {
    if (!proxy?.url) throw new Error('Proxy URL boş.');
    return isSocks(proxy) ? new SocksProxyAgent(proxy.url) : new HttpsProxyAgent(proxy.url);
}

/**
 * Discord.js-selfbot-v13, WebSocket proxy'sini sadece
 * { httpAgent, httpsAgent } şeklinde kabul ediyor. Aynı agent'ı
 * kendine referanslayarak hem kontrolü geçiyor hem ws tarafında
 * gerçek bir http.Agent olarak çalışıyor.
 */
function createWsAgent(proxy) {
    const agent = createAgent(proxy);
    agent.httpAgent = agent;
    agent.httpsAgent = agent;
    return agent;
}

function createAxiosAgents(proxy) {
    if (!proxy) return {};
    const agent = createAgent(proxy);
    return { httpAgent: agent, httpsAgent: agent };
}

module.exports = { createAgent, createWsAgent, createAxiosAgents, isSocks };
