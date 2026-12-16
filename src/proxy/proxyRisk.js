/**
 * Proxy çıkış IP'si için güvenlik sınıflandırması.
 *
 * Ağ isteği yapmaz; yalnızca IP bilgi servislerinden gelen veriyi yorumlar.
 * Böylece karar mantığı test edilebilir ve proxy seçimi sırasında sürpriz
 * davranış oluşmaz.
 */

// Bilinen datacenter / barındırma ASN'leri. Liste kasıtlı olarak geniş
// tutuldu; ücretsiz proxy listelerinin büyük kısmı bu ağlardan çıkar.
const HOSTING_ASNS = new Set([
    'AS14061', // DigitalOcean
    'AS16509', // Amazon AWS
    'AS14618', // Amazon AWS
    'AS15169', // Google
    'AS396982', // Google Cloud
    'AS8075', // Microsoft Azure
    'AS16276', // OVH
    'AS24940', // Hetzner
    'AS51167', // Contabo
    'AS20473', // Vultr / Choopa
    'AS63949', // Linode / Akamai
    'AS13335', // Cloudflare
    'AS9009', // M247
    'AS212238', // Datacamp
    'AS210644', // AEZA Group
    'AS213230', // Hetzner alt
    'AS197540', // netcup
    'AS12876', // Scaleway / Online SAS
    'AS60781', // LeaseWeb
    'AS49392', // Melbicom
    'AS49505', // Selectel
    'AS9123', // Timeweb
    'AS200350', // Yandex Cloud
    'AS31898', // Oracle Cloud
    'AS45102', // Alibaba Cloud
    'AS132203', // Tencent Cloud
]);

// Organizasyon adında geçen barındırma ipuçları. ASN bilgisi yoksa
// ikinci savunma hattı olarak kullanılır.
const HOSTING_KEYWORDS = [
    'digitalocean',
    'amazon',
    'aws',
    'google cloud',
    'microsoft azure',
    'azure',
    'oracle cloud',
    'hetzner',
    'ovh',
    'contabo',
    'vultr',
    'choopa',
    'linode',
    'akamai',
    'cloudflare',
    'm247',
    'datacamp',
    'aeza',
    'pq hosting',
    'stark industries',
    'zomro',
    'hostinger',
    'namecheap',
    'server',
    'hosting',
    'datacenter',
    'data center',
    'colocation',
    'vps',
    'cloud',
    'leaseweb',
    'equinix',
    'frantech',
    'buyvm',
    'racknerd',
    'kimsufi',
    'scaleway',
    'upcloud',
    'ionos',
    'godaddy',
    'alibaba cloud',
    'tencent cloud',
    'huawei cloud',
    'gcore',
    'melbicom',
    'timeweb',
    'selectel',
    'reg.ru',
    'firstbyte',
    'thefirst',
    'fly.io',
    'railway',
    'render',
    'heroku',
    'vercel',
    'netlify',
];

function normalizeAsn(value) {
    if (value === undefined || value === null || value === '') return '';

    const text = String(value).trim().toUpperCase();
    if (!text) return '';

    if (/^\d+$/.test(text)) return `AS${text}`;

    const match = text.match(/\bAS\s*(\d{1,10})\b/);
    return match ? `AS${match[1]}` : '';
}

function parseAsnList(value) {
    const items = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
    return [...new Set(items.map(normalizeAsn).filter(Boolean))];
}

function normalizeCountry(value) {
    const text = String(value || '').trim().toUpperCase();
    return /^[A-Z]{2}$/.test(text) ? text : '';
}

function isPrivateIp(value) {
    const ip = String(value || '').trim();
    if (!ip) return true;

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        const parts = ip.split('.').map(Number);
        if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;

        return (
            parts[0] === 0 ||
            parts[0] === 10 ||
            parts[0] === 127 ||
            (parts[0] === 169 && parts[1] === 254) ||
            (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
            (parts[0] === 192 && parts[1] === 168) ||
            (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
        );
    }

    const lower = ip.toLowerCase();
    return (
        lower === '::1' ||
        lower === '::' ||
        lower.startsWith('fe80:') ||
        lower.startsWith('fc') ||
        lower.startsWith('fd') ||
        lower.startsWith('::ffff:127.') ||
        lower.startsWith('::ffff:10.') ||
        lower.startsWith('::ffff:192.168.')
    );
}

function detectHosting(info) {
    if (info?.hosting === true) return true;
    if (info?.hosting === false) return false;

    const asn = normalizeAsn(info?.asn);
    if (asn && HOSTING_ASNS.has(asn)) return true;

    const haystack = [info?.org, info?.isp, info?.asnName, info?.domain]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    return HOSTING_KEYWORDS.some(keyword => haystack.includes(keyword));
}

/**
 * Çıkış IP'sini güvenlik açısından değerlendirir.
 *
 * @param {object} info
 * @param {string} [info.ip]
 * @param {string} [info.country]
 * @param {string} [info.asn]
 * @param {string} [info.org]
 * @param {string} [info.isp]
 * @param {boolean} [info.hosting]
 * @param {boolean} [info.proxyFlag]
 * @param {{expectedCountry?: string, blockedAsns?: string[], blockHosting?: boolean, requireInfo?: boolean}} options
 * @returns {{ok: boolean, reasons: string[], ip: string, asn: string, country: string, hosting: boolean}}
 */
function evaluateProxyRisk(info, options = {}) {
    const reasons = [];
    const ip = String(info?.ip || '').trim();
    const asn = normalizeAsn(info?.asn);
    const country = normalizeCountry(info?.country);
    const hosting = detectHosting(info);
    const expectedCountry = normalizeCountry(options.expectedCountry);
    const blockedAsns = parseAsnList(options.blockedAsns || []);

    if (!ip) reasons.push('Çıkış IP alınamadı');
    else if (isPrivateIp(ip)) reasons.push(`Özel/yerel IP: ${ip}`);

    if (options.requireInfo) {
        if (!country) reasons.push('Ülke bilgisi eksik');
        if (!asn) reasons.push('ASN bilgisi eksik');
    }

    if (expectedCountry && country !== expectedCountry) {
        reasons.push(`Ülke uyuşmuyor: ${country || 'bilinmiyor'} (beklenen ${expectedCountry})`);
    }

    if (asn && blockedAsns.includes(asn)) {
        reasons.push(`Engelli ASN: ${asn}`);
    }

    if (options.blockHosting && hosting) {
        reasons.push(
            `Barındırma/datacenter ağı: ${info?.org || info?.isp || asn || 'bilinmiyor'}`,
        );
    }

    if (info?.proxyFlag === true) {
        reasons.push('IP itibar servisi bu adresi proxy/VPN olarak işaretliyor');
    }

    return {
        ok: reasons.length === 0,
        reasons,
        ip,
        asn,
        country,
        hosting,
    };
}

module.exports = {
    HOSTING_ASNS,
    HOSTING_KEYWORDS,
    normalizeAsn,
    parseAsnList,
    normalizeCountry,
    isPrivateIp,
    detectHosting,
    evaluateProxyRisk,
};
