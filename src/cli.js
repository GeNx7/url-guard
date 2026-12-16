#!/usr/bin/env node
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const moment = require('moment');
require('moment/locale/tr');
const { connectMongo, mongoose } = require('./db/mongo');
const Settings = require('./config/settings');
const {
    getDecryptedAccount,
    upsertAccount,
    setToken,
    removeAccount,
} = require('./auth/accountManager');
const { maskToken, maskEmail, maskSecret } = require('./auth/crypto');
const { isValidSecret } = require('./auth/totp');
const proxyManager = require('./proxy/proxyManager');

moment.locale('tr');

const COMMANDS = [
    'add-account',
    'set-token',
    'qr-login',
    'status',
    'test-proxy',
    'remove-account',
    'help',
];

function line(char = '─', length = 60) {
    console.log(char.repeat(length));
}

function printHeader(title) {
    line();
    console.log(`  URL GUARD  •  ${title}`);
    line();
}

let rl = null;
let pendingResolve = null;
const lineQueue = [];

function getRl() {
    if (rl) return rl;

    rl = readline.createInterface({
        input: stdin,
        output: stdout,
        terminal: stdout.isTTY,
    });

    rl.on('line', line => {
        if (pendingResolve) {
            const resolve = pendingResolve;
            pendingResolve = null;
            resolve(line);
        } else {
            // Boru girdisinde satırlar tek seferde gelebilir; sıraya al.
            lineQueue.push(line);
        }
    });

    // Girdi erken kapanırsa bekleyen soruyu boş cevapla bitir (kilitlenme yok).
    rl.on('close', () => {
        if (pendingResolve) {
            const resolve = pendingResolve;
            pendingResolve = null;
            resolve('');
        }
    });

    return rl;
}

function closeRl() {
    if (!rl) return;
    const current = rl;
    rl = null;
    current.close();
}

function readLine(prompt) {
    getRl();
    stdout.write(prompt);

    if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());

    return new Promise(resolve => {
        pendingResolve = resolve;
    });
}

async function ask(question, defaultValue = '') {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const answer = await readLine(`${question}${suffix}: `);
    const trimmed = answer.trim();
    return trimmed || defaultValue;
}

async function askHidden(question) {
    // Boru/yonlendirme girdisinde gizleme anlamsız; normal soru olarak oku.
    if (!stdin.isTTY) return ask(question);

    const r = getRl();
    stdout.write(`${question}: `);

    const originalWrite = r._writeToOutput;
    if (typeof originalWrite === 'function') {
        r._writeToOutput = chunk => {
            // Yalnızca satır sonunu göster, yazılan karakterleri gizle.
            if (/^[\r\n]+$/.test(chunk)) stdout.write('\n');
        };
    }

    try {
        const answer = await readLine('');
        return answer.trim();
    } finally {
        if (typeof originalWrite === 'function') {
            r._writeToOutput = originalWrite;
        }
    }
}

async function confirm(question) {
    const answer = (await ask(`${question} (e/h)`, 'h')).toLowerCase();
    return answer === 'e' || answer === 'evet' || answer === 'y' || answer === 'yes';
}

async function cmdAddAccount() {
    printHeader('Hesap Ekle / Güncelle');

    const existing = await getDecryptedAccount();
    if (existing) {
        console.log(`Mevcut kayıt: ${maskEmail(existing.email)}`);
        console.log(`Token: ${maskToken(existing.token)}`);
        console.log('Boş bıraktığın alanlar olduğu gibi kalır.\n');
    }

    const email = await ask('E-posta', existing?.email || '');
    const password = await askHidden('Şifre (gizli, boş = değişmesin)');
    const totpSecret = await askHidden('2FA TOTP secret (gizli, boş = değişmesin)');
    const token = await askHidden('Discord token (gizli, boş = değişmesin)');

    const payload = {};
    if (email) payload.email = email;
    if (password) payload.password = password;
    if (totpSecret) {
        if (!isValidSecret(totpSecret)) {
            console.error('\nHATA: TOTP secret geçersiz. Base32 formatında olmalı (örn. JBSWY3DPEHPK3PXP).');
            process.exitCode = 1;
            return;
        }
        payload.totpSecret = totpSecret;
    }
    if (token) {
        payload.token = token.replace(/^(Bot|Bearer)\s*/i, '').trim();
    }

    if (!existing && !payload.token && !(payload.email && payload.password)) {
        console.error('\nHATA: En az bir token veya e-posta + şifre girmelisin.');
        process.exitCode = 1;
        return;
    }

    await upsertAccount(payload);
    console.log('\n✅ Hesap kaydedildi. Bilgiler AES-256-GCM ile şifrelendi.');
    console.log('Şimdi `npm start` veya `pm2 start ecosystem.config.js` ile başlatabilirsin.');
}

async function cmdSetToken() {
    printHeader('Token Güncelle');

    console.log('Discord\'dan user token al: Tarayıcıda Discord\'a gir,');
    console.log('DevTools > Network > herhangi bir istek > Authorization başlığı.\n');

    const token = (await askHidden('Yeni token')).replace(/^(Bot|Bearer)\s*/i, '').trim();
    if (!token || token.length < 30) {
        console.error('HATA: Token çok kısa veya boş.');
        process.exitCode = 1;
        return;
    }

    const { validateToken } = require('./auth/discordLogin');
    await proxyManager.init();
    console.log('\nToken doğrulanıyor...');

    try {
        const user = await validateToken(token);
        if (!user) {
            console.error('❌ Token geçersiz (401). Yeni token alıp tekrar dene.');
            process.exitCode = 1;
            return;
        }
        console.log(`✅ Token geçerli: ${user.username} (${user.id})`);
    } catch (error) {
        console.error(`❌ Token doğrulanamadı: ${error.message}`);
        process.exitCode = 1;
        return;
    }

    await setToken(token);
    console.log('\n✅ Token güncellendi ve şifrelenerek MongoDB\'ye kaydedildi.');
    console.log('PM2 kullanıyorsan: `pm2 restart url-guard`.');
    console.log('Token geçersiz olduğunda PM2 süreci durdurur (exit 2); restart loop yapmaz.');
}

async function cmdQrLogin() {
    printHeader('QR ile Giriş');

    console.log('1. Telefonunda Discord uygulamasını aç.');
    console.log('2. Ayarlar > QR Kod Tara (veya profil > QR kod) bölümüne gir.');
    console.log('3. Aşağıdaki QR kodu telefonunla tara ve girişi onayla.\n');
    console.log('İptal etmek için Ctrl+C.\n');
    console.log('Proxy hazırlanıyor...');

    await proxyManager.init();

    const { installQrProxy } = require('./proxy/qrProxy');
    const cleanupProxy = installQrProxy(proxyManager.getInfo());

    const { Client } = require('discord.js-selfbot-v13');
    const { validateToken } = require('./auth/discordLogin');
    const client = new Client();

    client.on('error', error => console.error('Client hatası:', error.message));

    try {
        const token = await client.QRLogin();
        if (!token) {
            console.error('❌ QR girişi token döndürmedi.');
            process.exitCode = 1;
            return;
        }

        console.log('\nToken doğrulanıyor...');
        const user = await validateToken(token);
        if (!user) {
            console.error('❌ QR girişinden gelen token doğrulanamadı (401).');
            process.exitCode = 1;
            return;
        }

        await setToken(token);
        console.log(`✅ Giriş başarılı: ${user.username} (${user.id})`);
        console.log(`Token: ${maskToken(token)}`);
        console.log('Token şifrelenerek MongoDB\'ye kaydedildi.');
        console.log('Şimdi `npm start` veya `pm2 restart url-guard` ile botu başlat.');
    } catch (error) {
        console.error(`❌ QR girişi başarısız: ${error.message}`);
        process.exitCode = 1;
    } finally {
        cleanupProxy();
        try {
            client.destroy();
        } catch {
            // yoksay
        }
    }
}

async function cmdStatus() {
    printHeader('Durum');

    const account = await getDecryptedAccount();
    if (!account) {
        console.log('Kayıtlı hesap yok. `node src/cli.js add-account` çalıştır.');
        return;
    }

    const check = process.argv.includes('--check');
    console.log(`Durum       : ${account.status}`);
    console.log(`E-posta     : ${maskEmail(account.email)}`);
    console.log(`TOTP secret : ${maskSecret(account.totpSecret)}`);
    console.log(`Token       : ${maskToken(account.token)}`);
    console.log(
        `Token tarihi: ${account.tokenUpdatedAt ? moment(account.tokenUpdatedAt).format('D MMMM YYYY HH:mm') : '(yok)'}`,
    );
    console.log(`Son hata    : ${account.lastError || '(yok)'}`);
    console.log(`Sunucu ID   : ${Settings.ServerID || '(yok)'}`);
    console.log(`MongoDB     : ${Settings.MongoURI}`);
    console.log(`Proxy       : ${Settings.Proxy.Enabled ? 'açık' : 'kapalı'}`);
    console.log(
        `Vanity modu : ${Settings.Vanity.DryRun ? 'KURU ÇALIŞMA (geri alma/ban yok)' : 'CANLI'}`,
    );
    console.log(`Ban         : ${Settings.Vanity.BanOffender ? 'açık' : 'kapalı'}`);
    console.log(
        `Oto. giriş  : ${Settings.Auth.AutoLoginEnabled ? 'açık' : 'kapalı'}`,
    );
    if (Settings.Proxy.Enabled) {
        console.log(
            `Proxy risk  : ${Settings.Proxy.RiskCheck ? 'açık' : 'kapalı'} | ` +
                `hosting engeli: ${Settings.Proxy.BlockHosting ? 'açık' : 'kapalı'}`,
        );
    }

    if (check && account.token) {
        console.log('\nToken doğrulanıyor...');
        const { validateToken } = require('./auth/discordLogin');
        await proxyManager.init();
        const activeProxy = proxyManager.getInfo();
        if (activeProxy) console.log(`Aktif proxy : ${proxyManager.mask(activeProxy)}`);
        const inspection = proxyManager.getLastInspection();
        if (inspection?.ip) {
            console.log(
                `Proxy çıkış : ${inspection.ip} ${inspection.country || '?'} ` +
                    `${inspection.asn || '?'} ${inspection.org || ''}`.trim(),
            );
            if (!inspection.ok) {
                console.log(`Proxy risk  : ❌ ${inspection.reasons.join('; ')}`);
            }
        }
        try {
            const user = await validateToken(account.token);
            if (user) {
                console.log(`✅ Token geçerli: ${user.username} (${user.id})`);
            } else {
                console.log('❌ Token geçersiz (401). `set-token` ile yenile.');
            }
        } catch (error) {
            console.log(`⚠️ Token doğrulanamadı: ${error.message}`);
        }
    } else if (check) {
        console.log('\nToken kayıtlı değil.');
    }
}

async function cmdTestProxy() {
    printHeader('Proxy Testi');

    if (!Settings.Proxy.Enabled) {
        console.log('Proxy kapalı. `.env` içinde PROXY_ENABLED=true yap.');
        return;
    }

    await proxyManager.refresh();
    const results = await proxyManager.testAll({
        websocket: true,
        limit: Settings.Proxy.MaxTest,
    });

    if (results.length === 0) {
        console.log('Proxy listesi boş. PROXY_SOURCES, PROXY_API_URL veya PROXY_LIST ayarla.');
        return;
    }

    console.log('');
    let working = 0;
    for (const result of results) {
        const label = `${result.proxy.protocol}://${result.proxy.username ? '***@' : ''}${result.proxy.host}:${result.proxy.port}`;
        if (result.ok) {
            working++;
            const ws = result.wsOk ? `WS ${result.wsMs}ms` : `WS ❌ ${result.wsError || 'hata'}`;
            console.log(`✅ ${label}  REST ${result.ms}ms  ${ws}  IP: ${result.ip}`);
        } else {
            console.log(`❌ ${label}  ${result.ms}ms  ${result.error}`);
        }
    }

    console.log(`\nToplam: ${results.length} proxy test edildi, REST sağlıklı: ${working}.`);
}

async function cmdRemoveAccount() {
    printHeader('Hesabı Sil');

    const account = await getDecryptedAccount();
    if (!account) {
        console.log('Kayıtlı hesap yok.');
        return;
    }

    console.log(`Silinecek hesap: ${maskEmail(account.email)} / ${maskToken(account.token)}`);
    if (!(await confirm('Emin misin?'))) {
        console.log('İptal edildi.');
        return;
    }

    await removeAccount();
    console.log('✅ Hesap kaydı silindi.');
}

function help() {
    console.log(`
URL GUARD CLI

Kullanım:
  node src/cli.js <komut> [seçenekler]

Komutlar:
  add-account      Hesap ekle / güncelle (e-posta, şifre, TOTP, token)
  set-token        Token güncelle (captcha sonrası kullan)
  qr-login         Telefonla QR okutarak yeni token al
  status           Hesap durumunu göster
  status --check   Token'ı Discord'a karşı doğrula
  test-proxy       Proxy listesini Discord REST + WebSocket ile test et
  remove-account   Kayıtlı hesabı sil
  help             Bu yardımı göster

Örnekler:
  node src/cli.js add-account
  node src/cli.js set-token
  node src/cli.js status --check
  node src/cli.js test-proxy

Not: Token ve şifreler AES-256-GCM ile şifrelenmiş olarak MongoDB'de tutulur.
`);
}

async function main() {
    const command = (process.argv[2] || 'help').toLowerCase();

    if (command === 'help' || command === '--help' || command === '-h') {
        help();
        return;
    }

    if (!COMMANDS.includes(command)) {
        console.error(`Bilinmeyen komut: ${command}\n`);
        help();
        process.exitCode = 1;
        return;
    }

    if (command === 'test-proxy') {
        await cmdTestProxy();
        return;
    }

    await connectMongo({ retries: 2, delay: 2000 });

    switch (command) {
        case 'add-account':
            await cmdAddAccount();
            break;
        case 'set-token':
            await cmdSetToken();
            break;
        case 'qr-login':
            await cmdQrLogin();
            break;
        case 'status':
            await cmdStatus();
            break;
        case 'remove-account':
            await cmdRemoveAccount();
            break;
        default:
            help();
    }
}

main()
    .catch(error => {
        console.error('\nHATA:', error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        closeRl();
        await mongoose.disconnect().catch(() => {});
    });
