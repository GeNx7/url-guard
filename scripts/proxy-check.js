#!/usr/bin/env node
/**
 * GitHub / API proxy kaynaklarını çeker, Discord REST + gateway WebSocket
 * testinden geçirir ve en iyi adayları listeler.
 *
 * Token kullanmaz, vanity değiştirmez, hiçbir hesaba bağlanmaz.
 *
 * Kullanım:
 *   npm run proxy:check
 *   npm run proxy:check -- --limit=120
 */
const Settings = require('../src/config/settings');
const logger = require('../src/logs/logger');
const { fetchProxies } = require('../src/proxy/proxyApi');
const proxyManager = require('../src/proxy/proxyManager');
const mapLimit = require('../src/utils/mapLimit');

function parseLimit() {
    const arg = process.argv.find(item => item.startsWith('--limit='));
    if (!arg) return Settings.Proxy.CheckLimit;
    const value = parseInt(arg.split('=')[1], 10);
    return Number.isFinite(value) && value > 0 ? Math.min(value, 500) : Settings.Proxy.CheckLimit;
}

function label(proxy) {
    return `${proxy.protocol}://${proxy.username ? '***@' : ''}${proxy.host}:${proxy.port}`;
}

async function main() {
    console.log('URL GUARD proxy kontrolü');
    console.log(`Sağlık kontrolü: ${Settings.Proxy.HealthcheckUrl}`);
    console.log(`Kaynak sayısı: ${Settings.Proxy.Sources.length}, manuel liste: ${Settings.Proxy.List ? 'var' : 'yok'}`);
    console.log('');

    const proxies = await fetchProxies();
    if (proxies.length === 0) {
        console.error('❌ Hiç proxy bulunamadı. PROXY_SOURCES veya PROXY_LIST ayarla.');
        process.exitCode = 1;
        return;
    }

    const limit = parseLimit();
    const sample = proxies.slice(0, limit);

    console.log(`${proxies.length} proxy bulundu; ${sample.length} tanesi test edilecek.`);
    console.log('Discord REST /gateway testi başlıyor...\n');

    const restResults = await mapLimit(sample, Settings.Proxy.Concurrency, async proxy => ({
        proxy,
        ...(await proxyManager.test(proxy)),
    }));

    const healthy = restResults.filter(result => result.ok);
    console.log(`REST sağlıklı: ${healthy.length}/${sample.length}`);

    if (healthy.length === 0) {
        console.log('\n❌ Discord REST testini geçen proxy yok.');
        process.exitCode = 1;
        return;
    }

    healthy.sort((a, b) => a.ms - b.ms);
    const wsCandidates = healthy.slice(0, Math.min(20, healthy.length));

    console.log(`Gateway WebSocket testi: en hızlı ${wsCandidates.length} aday...\n`);

    const finalResults = await mapLimit(wsCandidates, Math.min(5, Settings.Proxy.Concurrency), async result => {
        const ws = await proxyManager.testWebSocket(result.proxy);
        let risk = null;
        if (ws.ok && Settings.Proxy.RiskCheck) {
            risk = await proxyManager.inspectProxy(result.proxy);
        }
        return { ...result, ws, risk };
    });

    const wsWorking = finalResults.filter(result => result.ws.ok);
    const working = wsWorking.filter(
        result => !Settings.Proxy.RiskCheck || (result.risk && result.risk.ok),
    );

    console.log(
        'Sıra  Proxy                              REST     WS       Çıkış / güvenlik',
    );
    console.log('─'.repeat(100));
    finalResults.forEach((result, index) => {
        const wsLabel = result.ws.ok ? `${result.ws.ms}ms` : `❌ ${result.ws.error || 'hata'}`;
        let riskLabel = 'risk kapalı';
        if (Settings.Proxy.RiskCheck) {
            if (!result.risk) {
                riskLabel = '-';
            } else if (result.risk.ok) {
                riskLabel =
                    `✅ ${result.risk.ip} ${result.risk.country || '?'} ` +
                    `${result.risk.asn || '?'} ${result.risk.org || ''}`.trim();
            } else {
                riskLabel = `❌ ${result.risk.reasons.join('; ')}`;
            }
        }

        console.log(
            `${String(index + 1).padStart(4)}  ${label(result.proxy).padEnd(34)} ` +
            `${String(`${result.ms}ms`).padEnd(8)} ${wsLabel.padEnd(8)} ${riskLabel}`,
        );
    });

    console.log('');
    if (wsWorking.length === 0) {
        console.log('❌ REST çalışıyor ama gateway WebSocket testini geçen proxy yok.');
        process.exitCode = 1;
        return;
    }

    if (working.length === 0) {
        console.log(
            '❌ WS çalışıyor ama güvenlik kontrolünü geçen proxy yok. ' +
            'Ücretsiz datacenter proxy\'leri bu yüzden reddedilir. ' +
            'Ev IP\'si (PROXY_ENABLED=false) veya statik residential/ISP proxy kullan.',
        );
        process.exitCode = 1;
        return;
    }

    const recommended = working
        .sort((a, b) => a.ms + a.ws.ms - (b.ms + b.ws.ms))
        .slice(0, 8)
        .map(result => `${result.proxy.host}:${result.proxy.port}`);

    console.log(`✅ ${working.length} proxy REST + WS + güvenlik kontrolünü geçti.`);
    console.log('');
    console.log('Önerilen PROXY_LIST satırı (.env):');
    console.log(`PROXY_LIST=${recommended.join(',')}`);
    console.log('');
    console.log('Not: Bu liste saatler içinde değişebilir. Bot başlamadan önce tekrar çalıştır.');
    console.log('Not: PROXY_RISK_CHECK=false yaparsan güvenlik kontrolü atlanır (önerilmez).');
}

main().catch(error => {
    logger.error('Proxy kontrolü başarısız:', error);
    process.exitCode = 1;
});
