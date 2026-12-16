#!/usr/bin/env node
const assert = require('node:assert');
const { encrypt, decrypt, maskToken } = require('../src/auth/crypto');
const { generateTotp, isValidSecret } = require('../src/auth/totp');
const {
    parseProxyString,
    parseJson,
    parseText,
} = require('../src/proxy/proxyApi');
const {
    normalizeAsn,
    parseAsnList,
    normalizeCountry,
    isPrivateIp,
    detectHosting,
    evaluateProxyRisk,
} = require('../src/proxy/proxyRisk');
const { vanityUrl, buildGuardLogContent } = require('../src/logs/logger');
const { setMfaToken, getMfaToken, clearMfaToken } = require('../src/auth/mfaManager');

const results = [];

function test(name, fn) {
    try {
        fn();
        results.push({ ok: true, name });
        console.log(`✅ ${name}`);
    } catch (error) {
        results.push({ ok: false, name, error });
        console.error(`❌ ${name}: ${error.message}`);
    }
}

test('AES-256-GCM şifreleme / çözme', () => {
    const value = 'test-token-12345-abcde';
    const encrypted = encrypt(value);
    assert.notStrictEqual(encrypted, value);
    assert.match(encrypted, /^v1:/);
    assert.strictEqual(decrypt(encrypted), value);
});

test('Token maskeleme', () => {
    assert.strictEqual(maskToken(''), '(yok)');
    assert.match(maskToken('abcdefghijklmnopqrstuvwxyz'), /^abcdef\.\.\.wxyz$/);
});

test('TOTP üretimi', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    assert.strictEqual(isValidSecret(secret), true);
    assert.strictEqual(generateTotp(secret).length, 6);
    assert.strictEqual(isValidSecret('gecersiz-secret!'), false);
});

test('MFA Token önbellek yönetimi (Sniper 0ms 2FA)', () => {
    clearMfaToken();
    assert.strictEqual(getMfaToken(), null);

    setMfaToken('test-mfa-jwt-token', 5000);
    assert.strictEqual(getMfaToken(), 'test-mfa-jwt-token');

    // Süresi dolmuş token testi
    setMfaToken('expired-token', -100);
    assert.strictEqual(getMfaToken(), null);
    clearMfaToken();
});

test('Proxy URL formatı', () => {
    const proxy = parseProxyString('http://user:pass@1.2.3.4:8080');
    assert.deepStrictEqual(
        { protocol: proxy.protocol, host: proxy.host, port: proxy.port, username: proxy.username, password: proxy.password },
        { protocol: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pass' },
    );
});

test('Proxy host:port:user:pass formatı', () => {
    const proxy = parseProxyString('1.2.3.4:8080:user:pass');
    assert.strictEqual(proxy.url, 'http://user:pass@1.2.3.4:8080');
});

test('Proxy JSON formatı', () => {
    const proxies = parseJson({
        proxies: [
            { protocol: 'socks5', host: '5.6.7.8', port: 1080, username: 'u', password: 'p' },
            { proxy: '9.9.9.9:8080' },
        ],
    });
    assert.strictEqual(proxies.length, 2);
    assert.strictEqual(proxies[0].protocol, 'socks5');
    assert.strictEqual(proxies[1].url, 'http://9.9.9.9:8080');
});

test('Proxy text formatı', () => {
    const proxies = parseText('http://a:b@1.1.1.1:8080\n2.2.2.2:3128\n# yorum');
    assert.strictEqual(proxies.length, 2);
});

test('Proxy çöp / HTML satırlarını reddeder', () => {
    const proxies = parseText('<html><body>proxy list</body></html>\n1.2.3.4:8080\nbu bir proxy değil');
    assert.strictEqual(proxies.length, 1);
    assert.strictEqual(proxies[0].host, '1.2.3.4');
});

test('Vanity URL gösterimi', () => {
    assert.strictEqual(vanityUrl('example'), 'discord.gg/example');
    assert.strictEqual(vanityUrl(null), 'Yok');
});

test('Guard log içeriği boş olmamalı', () => {
    const content = buildGuardLogContent({ oldCode: 'example', newCode: 'other' });
    assert.ok(content.trim().length > 0);
    assert.ok(content.includes('discord.gg/example'));
    assert.ok(content.includes('discord.gg/other'));

    const nullContent = buildGuardLogContent({ oldCode: null, newCode: 'other' });
    assert.ok(nullContent.trim().length > 0);
    assert.ok(nullContent.includes('Yok'));
});

test('Proxy ASN normalize ve liste ayrıştırma', () => {
    assert.strictEqual(normalizeAsn('AS210644 AEZA GROUP LLC'), 'AS210644');
    assert.strictEqual(normalizeAsn('as24940'), 'AS24940');
    assert.strictEqual(normalizeAsn('14061'), 'AS14061');
    assert.strictEqual(normalizeAsn('bilinmiyor'), '');
    assert.deepStrictEqual(parseAsnList('as210644, 14061;AS24940'), [
        'AS210644',
        'AS14061',
        'AS24940',
    ]);
});

test('Proxy ülke normalize', () => {
    assert.strictEqual(normalizeCountry('tr'), 'TR');
    assert.strictEqual(normalizeCountry('TUR'), '');
    assert.strictEqual(normalizeCountry(''), '');
});

test('Özel / yerel IP tespiti', () => {
    assert.strictEqual(isPrivateIp('10.0.0.5'), true);
    assert.strictEqual(isPrivateIp('192.168.1.10'), true);
    assert.strictEqual(isPrivateIp('172.20.1.1'), true);
    assert.strictEqual(isPrivateIp('127.0.0.1'), true);
    assert.strictEqual(isPrivateIp('::1'), true);
    assert.strictEqual(isPrivateIp('147.45.42.90'), false);
    assert.strictEqual(isPrivateIp('8.8.8.8'), false);
});

test('Datacenter / hosting tespiti', () => {
    assert.strictEqual(
        detectHosting({ asn: 'AS210644', org: 'AEZA GROUP LLC' }),
        true,
    );
    assert.strictEqual(detectHosting({ asn: 'AS24940', org: 'Hetzner Online' }), true);
    assert.strictEqual(detectHosting({ asn: 'AS9121', org: 'Turk Telekom' }), false);
});

test('Proxy risk değerlendirmesi: güvenli residential', () => {
    const result = evaluateProxyRisk(
        {
            ip: '88.230.10.20',
            country: 'TR',
            asn: 'AS9121',
            org: 'Turk Telekom',
            hosting: false,
        },
        {
            expectedCountry: 'TR',
            blockedAsns: ['AS210644'],
            blockHosting: true,
            requireInfo: true,
        },
    );

    assert.strictEqual(result.ok, true, result.reasons.join('; '));
    assert.strictEqual(result.country, 'TR');
    assert.strictEqual(result.asn, 'AS9121');
});

test('Proxy risk değerlendirmesi: datacenter reddedilir', () => {
    const result = evaluateProxyRisk(
        {
            ip: '147.45.42.90',
            country: 'FR',
            asn: 'AS210644',
            org: 'AEZA GROUP LLC',
            hosting: true,
        },
        {
            expectedCountry: 'TR',
            blockedAsns: ['AS210644'],
            blockHosting: true,
            requireInfo: true,
        },
    );

    assert.strictEqual(result.ok, false);
    assert.ok(result.reasons.some(reason => reason.includes('Barındırma')));
    assert.ok(result.reasons.some(reason => reason.includes('Ülke uyuşmuyor')));
    assert.ok(result.reasons.some(reason => reason.includes('Engelli ASN')));
});

test('Proxy risk değerlendirmesi: eksik bilgi reddedilir', () => {
    const result = evaluateProxyRisk(
        { ip: '8.8.8.8' },
        { blockHosting: false, requireInfo: true },
    );
    assert.strictEqual(result.ok, false);
    assert.ok(result.reasons.some(reason => reason.includes('Ülke bilgisi eksik')));
    assert.ok(result.reasons.some(reason => reason.includes('ASN bilgisi eksik')));
});

const failed = results.filter(result => !result.ok);
console.log('');
console.log(`Toplam: ${results.length}, Başarılı: ${results.length - failed.length}, Başarısız: ${failed.length}`);

if (failed.length > 0) process.exitCode = 1;
