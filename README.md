# URL GUARD :D parayla satan kardeslerime selam alın kullanın hayrını görün free url guard

`discord.gg/`vanity URL'leri koruyan bir selfbot. Biri URL'yi değiştirmeye kalkarsa anında eski haline geri koyuyor, istersen o kişiyi banlıyor, log kanalına da "bakın bu yaptı" diye rapor geçiyor.

Baştan söyleyeyim: bu olay user token ile çalışıyor, yani Discord ToS'a aykırı. Hesabın banlanabilir, risk tamamen sende. Token'ını kimseye verme, `.env` dosyasını da git'e falan atma. Ben uyarımı yaptım xd

## Ne var bu botta?

- URL değişince anında yakalıyor (`guildUpdate` + ham gateway paketi)
- Eski URL'yi geri yazıyor, kaç kez deneyeceğini `.env`'den ayarlıyorsun
- İstersen değiştiren adamı banlıyor (default kapalı, açması sende)
- Dry-run modu var: hiçbir şeye dokunmadan sadece izliyor, logluyor, "biri kurcaladı" diye haber veriyor
- Cooldown ve saatlik limit var, hesabı PATCH manyağı yapmıyor
- Whitelist, `OWNER_ID` ve sunucu sahibi muaf
- Bot kapalıyken URL değiştiyse açılışta fark ediyor ve düzeltiyor
- 60 saniyede bir yedek kontrol yapıyor, event kaçsa bile yakalıyor
- Token cache, QR ile login, TOTP/2FA, şifreli hesap kaydı
- Proxy desteği (GitHub listeleri, API, sticky proxy, IP/ASN kontrolü falan)
- Captcha solver yok, boşuna aramayın. Discord captcha sorarsa manuel token yenilemen gerekiyor

## Neyi nereye koycam?

| Ne | Nereye | Not |
|---|---|---|
| Ayarlar | Kökteki `.env` | `.env.example`'ı `.env` diye kopyala, içini doldur |
| Discord token | `.env` → `DISCORD_TOKEN` ya da CLI | `npm run set-token` / `npm run qr-login` dersen MongoDB'ye şifreli kaydolur |
| 2FA TOTP secret | `.env` → `TOTP_SECRET` ya da CLI | Opsiyonel. `npm run add-account` da soruyor |
| Sunucu ID | `.env` → `SERVER_ID` | Sunucuya sağ tık → ID kopyala (Geliştirici Modu açık olsun) |
| Kendi Discord ID'n | `.env` → `OWNER_ID` | Virgülle birden fazla yazabilirsin, bunlar muaf |
| Log kanalı ID | `.env` → `VANITY_LOG_CHANNEL_ID` | Opsiyonel. Boşsa DB'deki `Guard_Logs` kaydına bakar (`vanityLog` / `guard3Log`) |
| MongoDB adresi | `.env` → `MONGO_URI` | Default: `mongodb://127.0.0.1:27017/url-guard` |
| Şifreleme anahtarı | `.env` → `ENCRYPTION_KEY` | 64 karakter hex, üretme komutu aşağıda |
| Webhook | `.env` → `ALERT_WEBHOOK_URL` | Opsiyonel, captcha/hata uyarısı için |
| İzinli vanity kodları | `.env` → `VANITY_ALLOWED_CODES` | Virgülle. Canlı modda ilk yazdığın kod geri yüklenecek hedef kod oluyor |
| Proxy ayarları | `.env` → `PROXY_*` | Default kapalı, ev IP'si daha güvenli |
| Taşınabilir MongoDB | `mongodb/bin/mongod.exe` (Windows) / `mongodb/bin/mongod` | ZIP'i buraya çıkar, `npm run mongo:start` bulur |
| PM2 ayarları | `ecosystem.config.js` | Süreç adı `url-guard` |
| Hesap kaydı | MongoDB (`Guard_Account`) | CLI ile eklenir, alanlar şifreli tutulur |

Depoda `.env` yok, `data/`, `logs/`, `mongodb/`, `node_modules/` falan da yok. Hepsi sende oluşacak, `.gitignore` zaten dışarıda tutuyor.

```
url-guard/
├── .env.example
├── .gitignore
├── LICENSE
├── README.md
├── ecosystem.config.js
├── package.json
├── package-lock.json
├── scripts/
│   ├── self-test.js
│   ├── db-test.js
│   ├── live-check.js
│   ├── proxy-check.js
│   └── mongo.js
└── src/
    ├── index.js
    ├── cli.js
    ├── auth/
    ├── proxy/
    ├── guard/
    ├── db/
    ├── logs/
    ├── Events/
    ├── config/
    └── utils/
```

Çalıştırınca kökte `data/`, `logs/`, `.cache/` gibi klasörler kendiliğinden oluşur, bunlar git'e girmez.

## Kurulum

Node 18+ ve bir MongoDB lazım. Onun dışında çok bir şey yok.

```powershell
cd url-guard
npm install
```

`.env` dosyasını oluştur:

```powershell
Copy-Item .env.example .env
```

Linux/macOS:

```bash
cp .env.example .env
```

Sonra `.env`'i aç ve şuraları doldur, gerisi default haliyle de çalışır:

```env
DISCORD_TOKEN=<token ya da boş bırak, CLI'dan girerim>
SERVER_ID=<sunucu ID>
OWNER_ID=<senin Discord ID>
MONGO_URI=mongodb://127.0.0.1:27017/url-guard
ENCRYPTION_KEY=<64 karakter hex>
AUTO_LOGIN_ENABLED=false
VANITY_DRY_RUN=true
VANITY_BAN_OFFENDER=false
PROXY_ENABLED=false
```

`ENCRYPTION_KEY` üretmek için:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Bu anahtarı kaybetme. Kaybedersen DB'deki şifreli hesap bilgilerini bir daha açamazsın, çözümü yok.

### MongoDB

Üç yol var, birini seç:

**1) Bilgisayarda normal MongoDB servisi:** Kur, çalıştır, `MONGO_URI` default haliyle kalsın.

**2) Taşınabilir MongoDB (proje içinde):** [MongoDB Community Server](https://www.mongodb.com/try/download/community) ZIP'ini indir, proje kökündeki `mongodb/` klasörüne çıkar. İçinde `mongodb/bin/mongod.exe` (Linux/macOS'ta `mongodb/bin/mongod`) olacak. Sonra:

```powershell
npm run mongo:start
npm run mongo:status
npm run mongo:stop
```

Veriler `data/db` içine, loglar `logs/mongod.log` dosyasına gider. `mongod` başka yerdeyse `MONGOD_BIN` ile yolunu verebilirsin, port için `MONGO_PORT` var.

**3) MongoDB Atlas:** Ücretsiz cluster aç, `MONGO_URI`'yi `mongodb+srv://...` yap. Network Access kısmına sunucunun IP'sini eklemeyi unutma.

Mongo çalışmıyorsa `ECONNREFUSED 127.0.0.1:27017` alırsın, olay bu yani.

### Hesap ekleme

**E-posta + şifre + token (otomatik giriş için):**

```powershell
npm run add-account
```

E-posta, şifre, varsa TOTP secret ve token soruyor. E-posta + şifre + TOTP girersen ve `AUTO_LOGIN_ENABLED=true` yaparsan token düşünce kendi giriş deniyor. Sadece token girersen token düşünce `set-token` veya `qr-login` ile elle yenilemen lazım.

**Sadece token:**

```powershell
npm run set-token
```

Token'ı tarayıcıdan alacaksan: Discord'a gir → `F12` → Network → herhangi bir isteğe tıkla → Headers → Request Headers → `Authorization` değerini kopyala. Sonra tarayıcıdan çıkış yapma, token iptal olabilir.

**QR ile token:**

```powershell
npm run qr-login
```

Terminalde QR çıkar, telefonun Discord'unda Ayarlar → QR Kod Tara'dan okut. Tarayıcıyla uğraşmak istemeyene kolay. Proxy açıksa QR da proxy üzerinden gider.

Durum kontrolü:

```powershell
npm run status
node src/cli.js status --check
```

`--check` token'ı Discord'a sorar, geçerli mi değil mi söyler.

### Ön kontrol ve çalıştırma

```powershell
npm run check:live
```

Token, sunucu, izinler, log kanalı, audit log erişimi ve proxy riskine bakıyor. Hiçbir URL'yi değiştirmiyor, kimseyi banlamıyor. Log kanalına bir test mesajı atıp siliyor, gerçekten yazabiliyor muyuz diye.

Direkt çalıştırma:

```powershell
npm start
```

PM2 ile (öneririm):

```powershell
npm install -g pm2
pm2 start ecosystem.config.js
pm2 logs url-guard
pm2 save
```

Sonrasında: `pm2 restart url-guard`, `pm2 stop url-guard`.

## Ayar tabloları

### Discord ve genel

| Değişken | Ne işe yarıyor |
|---|---|
| `DISCORD_TOKEN` | Selfbot hesabının user token'ı. Boş bırakıp CLI kullanabilirsin |
| `TOTP_SECRET` | 2FA TOTP secret (Base32, opsiyonel) |
| `OWNER_ID` | Muaf kullanıcı ID'leri, virgülle. Sunucu sahibi zaten muaf |
| `SERVER_ID` | Korunacak sunucu ID'si |
| `MONGO_URI` | MongoDB adresi |
| `ENCRYPTION_KEY` | 64 karakter hex. Hesap bilgilerini AES-256-GCM ile şifreliyor. Zorunlu |
| `PRESENCE_STATUS` | `online`, `idle`, `dnd`, `invisible` |
| `PRESENCE_MESSAGE` | Aktivite metni, boşsa bir şey göstermiyor |
| `PRESENCE_TYPE` | `0` Playing, `2` Listening, `3` Watching, `5` Competing |
| `DEBUG` | `true` yaparsan daha çok log basar |

### Vanity Guard

| Değişken | Default | Ne işe yarıyor |
|---|---|---|
| `VANITY_LOG_CHANNEL_ID` | boş | Log kanalı ID'si. Boşsa DB'deki `vanityLog` / `guard3Log` alanlarına bakar |
| `VANITY_DRY_RUN` | örnekte `true` | Kuru çalışma: görür, loglar, uyarır ama URL'ye dokunmaz, ban atmaz |
| `VANITY_BAN_OFFENDER` | `false` | Başarılı geri almadan sonra saldırganı banlar |
| `VANITY_RESTORE_ATTEMPTS` | `3` | Geri alma kaç kez denenecek |
| `VANITY_RESTORE_DELAY_MS` | `800` | Denemeler arası bekleme (ms) |
| `VANITY_RESTORE_COOLDOWN_MS` | `10000` | İki geri alma arası minimum süre (ms) |
| `VANITY_MAX_RESTORES_PER_HOUR` | `10` | Saatlik maksimum geri alma |
| `VANITY_POLL_INTERVAL_MS` | `60000` | Yedek kontrol aralığı (ms) |
| `VANITY_ALLOWED_CODES` | boş | İzinli kodlar, virgülle. Bunlara dokunmuyor. Canlı modda ilk sıradaki kod hedef kod oluyor |
| `VANITY_LOCK_RELEASE_MS` | `15000` | Guard kendi işleminden sonra ne kadar kilitli kalsın (ms) |

### Giriş ve uyarılar

| Değişken | Default | Ne işe yarıyor |
|---|---|---|
| `AUTO_LOGIN_ENABLED` | `false` | E-posta + şifre + TOTP ile otomatik giriş. Riskli, kapalı kalsın bence |
| `AUTO_LOGIN_COOLDOWN_MS` | `600000` | Otomatik giriş denemeleri arası süre (ms) |
| `ALERT_WEBHOOK_URL` | boş | Captcha veya kritik hata uyarıları için webhook |
| `ALERT_COOLDOWN_MS` | `3600000` | Aynı uyarıyı tekrar atmadan önce beklenen süre (ms) |

### Proxy

`PROXY_*` değişkenlerinin hepsi `.env.example` içinde yorumlu duruyor. Default hali kapalı (`PROXY_ENABLED=false`), direkt bağlanıyor.

## Önce şunu yap da hesap patlamasın

1. Token/2FA şüpheliyse temiz bir cihazdan şifreni ve 2FA'yı sıfırla, eski token'ları geçersiz say.
2. Token'ı sadece kendi terminalinde `npm run set-token` veya `npm run qr-login` ile gir. Sohbete, ekran görüntüsüne falan yapıştırma.
3. `npm run check:live` çalıştır.
4. `.env`'de `VANITY_DRY_RUN=true`, `VANITY_BAN_OFFENDER=false`, `AUTO_LOGIN_ENABLED=false`, `PROXY_ENABLED=false` kalsın. Botu bir süre böyle çalıştır, loglara bak.
5. Kuru çalışmada her şey yolundaysa `VANITY_DRY_RUN=false` yap ama banı hâlâ kapalı tut. Test hesabıyla URL'yi değiştir, geri yazıyor mu bak.
6. Geri alma çalışıyorsa `VANITY_BAN_OFFENDER=true` yap. Ban testini whitelist'te olmayan ayrı bir test hesabıyla yap, guard rolünün o hesabın rolünden üstte olduğundan emin ol.
7. Proxy'yi en son düşün. Ev IP'si en güvenlisi. Proxy şartsa aynı ülkeden statik residential/ISP proxy kullan, ücretsiz datacenter çöplerine bulaşma.

Ban ve canlı geri alma Discord'un anti-abuse sistemini tetikleyebilir. Önce test etmeden canlıya geçme, sonra "hesabım gitti" diye ağlama.

## Nasıl çalışıyor lan bu?

1. Selfbot user token ile giriş yapıyor.
2. Açılışta mevcut vanity kodunu ve DB'deki son iyi kodu okuyor.
3. `guildUpdate` (veya ham gateway paketi) gelince kodu kontrol ediyor.
4. Değişmişse audit log'dan kimin değiştirdiğini buluyor.
5. Kullanıcı sunucu sahibiyse, `OWNER_ID` listesindeyse, whitelist'te `FullAccess` / `ServerAccess` varsa ya da yeni kod `VANITY_ALLOWED_CODES` içindeyse sadece log atıyor, yeni kodu iyi kod olarak kaydediyor.
6. `VANITY_DRY_RUN=true` ise loglayıp uyarıyor, URL'ye dokunmuyor.
7. Canlı modda hedef kodu (izinli kodların ilki, yoksa eski kod) `VANITY_RESTORE_ATTEMPTS` kez geri yazmaya çalışıyor. Cooldown ve saatlik limit devrede.
8. Başarılıysa ve `VANITY_BAN_OFFENDER=true` ise saldırganı banlıyor, logu basıyor.
9. Başarısızsa hata loglanıyor, webhook'a uyarı gidiyor, yedek kontrol tekrar deniyor.
10. Guard'ın kendi geri alma isteğinden gelen event kilit sayesinde yoksayılıyor, sonsuz döngü yok.

DB'de `Guard_VanityState` koleksiyonunda son iyi kod tutuluyor. Bot kapalıyken URL değiştiyse açılışta fark edip düzeltiyor.

> İlk kurulumda mevcut kod "iyi kod" olarak kaydediliyor. Yani botu URL'n doğruyken başlat, sonra değiştir.

Koleksiyonlar:

| Koleksiyon | Ne tutuyor |
|---|---|
| `Guard_Account` | Hesap kaydı (e-posta, şifre, TOTP, token — şifreli) |
| `Guard_VanityState` | Sunucu başına son iyi vanity kodu |
| `Guard_Logs` | Log kanalı ID'leri (`vanityLog`, `guard3Log` vb.) |
| `Guard_Whitelist` | Muaf listeler (`FullAccess`, `ServerAccess` vb.) |

## Log kanalı

Sırayla şuralara bakıyor:

1. `.env` → `VANITY_LOG_CHANNEL_ID`
2. DB `Guard_Logs` → `vanityLog`
3. DB `Guard_Logs` → `guard3Log`

En kolayı `.env`'ye kanal ID'sini yazmak. Kanal, guard hesabının mesaj atabildiği bir yazı kanalı olsun.

## Whitelist

`Guard_Whitelist` koleksiyonunda `guildID` eşleşen kayıttaki `FullAccess` ve `ServerAccess` listelerinde olanlar URL'yi değiştirse bile müdahale yok, sadece log var. Sunucu sahibi ve `OWNER_ID` listesi zaten her zaman muaf.

## Proxy işi

En güvenlisi ev IP'si, yani `PROXY_ENABLED=false`. Proxy kullanacaksan aynı ülkeden statik residential/ISP proxy kullan. Ücretsiz GitHub proxy'lerinin çoğu datacenter çıkışlı, Discord bunları sevmiyor, strict modda zaten reddediliyor.

Test için ücretsiz kaynaklar:

```env
PROXY_ENABLED=true
PROXY_STRICT=true
PROXY_STICKY=true
PROXY_REQUIRE_WS=true
PROXY_ALLOW_SOCKS=false
PROXY_SOURCES=https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt,https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt,https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.txt,https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt,https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt
PROXY_HEALTHCHECK_URL=https://discord.com/api/v9/gateway
```

- `PROXY_SOURCES`: Virgülle ayrılmış liste URL'leri. Bot çekip birleştiriyor, tekilleştiriyor.
- `PROXY_HEALTHCHECK_URL`: Discord gateway adresi. Proxy gerçekten Discord'a çıkabiliyor mu diye bakıyor.
- `PROXY_REQUIRE_WS`: Seçilen proxy gateway WebSocket el sıkışmasını da geçsin.
- `PROXY_STICKY`: Çalışan proxy oturum boyunca değişmesin. IP sürekli değişirse Discord şüphelenir.
- `PROXY_STRICT`: Sağlıklı ve güvenli proxy yoksa direkt bağlanmak yok, hata verip durur.
- `PROXY_RESTART_ON_DEAD`: Aktif proxy ölürse süreç çıkar, PM2 yeni proxy ile başlatır.

Çıkış IP kontrolü:

```env
PROXY_RISK_CHECK=true
PROXY_IP_CHECK_URL=https://ipwho.is/
PROXY_IP_STABILITY_CHECKS=3
PROXY_IP_STABILITY_DELAY_MS=1200
PROXY_BLOCK_HOSTING=true
PROXY_EXPECTED_COUNTRY=TR
PROXY_BLOCKED_ASNS=AS210644
PROXY_RISK_REQUIRE_INFO=true
```

Aynı proxy'den 3 kez çıkış IP'si ölçülüyor, değişiyorsa reddediliyor. Datacenter/barındırma ağları (AEZA, Hetzner, DigitalOcean, OVH, AWS, Azure vb.) `PROXY_BLOCK_HOSTING=true` ile eleniyor. `PROXY_EXPECTED_COUNTRY` boşsa ülke kontrolü yok, `TR` yazarsan sadece TR çıkışlılar kabul. Ülke/ASN bilgisi alınamazsa `PROXY_RISK_REQUIRE_INFO=true` yüzünden reddediliyor, bu bilinçli.

API kullanacaksan:

```env
PROXY_API_URL=https://api.proxy-saglayicin.com/list
PROXY_API_KEY=API_KEY
PROXY_API_FORMAT=auto
```

Beklediği JSON:

```json
{
  "proxies": [
    { "protocol": "http", "host": "1.2.3.4", "port": 8080, "username": "user", "password": "pass" },
    { "protocol": "socks5", "host": "5.6.7.8", "port": 1080, "username": "user", "password": "pass" }
  ]
}
```

Düz metin `host:port:user:pass`, URL formatı, `socks5://...`, `{ proxies/data/results/list: [...] }` gibi şeyleri de otomatik anlıyor.

Elle liste:

```env
PROXY_LIST=http://user:pass@1.2.3.4:8080,socks5://user:pass@5.6.7.8:1080
```

Test komutları:

```powershell
npm run proxy:check    # Kaynakları çekip REST + WS + güvenlik testi yapar, liste önerir
npm run test-proxy     # .env'deki listeyi test eder
```

`proxy:check` token falan kullanmıyor, hesaba bağlanmıyor. Ücretsiz proxy'lerin çoğu güvenlik kontrolünde elenir, normaldir, üzülme.

Birkaç not:

- Seçilen proxy `data/proxy-state.json` dosyasına yazılıyor. `qr-login` ve bot aynı dosyayı kullanıyor, böylece token alma ve bot aynı IP'den çıkıyor. Yeni proxy seçmek istersen dosyayı sil.
- `PROXY_ALLOW_SOCKS=false` olsun, çünkü REST tarafı SOCKS desteklemiyor, IP uyuşmazlığı oluyor.
- Token'ı aldığın IP ile botun çıktığı IP aynı olsun. Evden token alıp yurt dışı datacenter proxy ile bağlanmak hesabı direkt şüpheli gösterir.
- IP bilgi servisi (`PROXY_IP_CHECK_URL`) ara sıra çökebilir, o zaman proxy'ler reddedilir, servis düzelince tekrar dene.

## Captcha

Bu bot captcha çözmüyor, öyle bir şey yok. `AUTO_LOGIN_ENABLED=false` iken token düşerse bot süreci exit code 2 ile kapatıyor, webhook'a uyarı atıyor. Sen `npm run set-token` veya `npm run qr-login` ile yeni token girip `pm2 restart url-guard` diyorsun. `AUTO_LOGIN_ENABLED=true` yaparsan e-posta + şifre + TOTP ile giriş deniyor, captcha çıkarsa hesap `captcha_required` oluyor ve bir daha zorlamıyor.

## Token geçersiz olunca ne oluyor?

401, 4003, 4004, `invalidated` gibi bir şey gelirse bot token'ı geçersiz sayıyor, durumu `expired` yapıyor, webhook'a uyarı atıyor ve exit code 2 ile çıkıyor. `ecosystem.config.js` içinde `stop_exit_codes: [2]` var, yani PM2 ölü token'la sonsuz restart döngüsüne girmiyor. Token'ı yenileyip `pm2 restart url-guard` diyorsun.

## İzinler

Selfbot hesabında şunlar olmalı:

- `Manage Server` — vanity URL'yi değiştirebilmek için
- `View Audit Log` — kimin değiştirdiğini bulmak için
- `Ban Members` — sadece `VANITY_BAN_OFFENDER=true` ise

Ban için guard rolü, banlanacak adamın rolünden üstte olmalı. Değilse URL geri alınır ama ban atlanır, logda da yazar.

## Sorun çıkarsa

| Sorun | Çözüm |
|---|---|
| `ECONNREFUSED 127.0.0.1:27017` | Mongo çalışmıyor. `npm run mongo:start` ya da `MONGO_URI`'yi Atlas yap |
| `SERVER_ID eksik` / `ENCRYPTION_KEY geçersiz` | `.env`'i doldurmamışsın |
| `Sunucu bulunamadı` | `SERVER_ID` yanlış ya da hesap sunucuda değil |
| `Vanity verisi alınamadı` | Hesapta `Manage Server` izni yok ya da sunucuda vanity özelliği yok |
| `Audit log okunamadı` | `View Audit Log` izni yok. URL yine geri alınır ama ban atlanabilir |
| URL geri alınamıyor | Eski kodu başkası kapmış olabilir, rate limit ya da cooldown olabilir. Loga/webhook'a bak |
| URL geri alınmadı ama log var | `VANITY_DRY_RUN=true` olabilir, kuru çalışmada PATCH atmıyor |
| Token geçersiz | `npm run set-token` veya `npm run qr-login`, sonra `pm2 restart url-guard` |
| Bağlanır bağlanmaz 4004 / 401 | Discord oturumu iptal etmiş olabilir. Temiz cihazdan şifre/2FA sıfırla, yeni token al, tarayıcıdan çıkış yapma |
| PM2 durdu, logda exit 2 | Token/proxy/ayar hatası. Düzelt ve `pm2 restart url-guard` de. Bilerek böyle yapılıyor, restart döngüsü hesabı yormasın diye |
| Captcha | Otomatik giriş kapalıysa elle token yenile. Solver yok |
| Proxy yok / güvenli proxy bulunamadı | Ücretsiz datacenter proxy'leri strict modda eleniyor. `npm run proxy:check` ile bak ya da ev IP'si/statik residential kullan |
| "Çıkış IP değişken" | Proxy her istekte IP değiştiriyor, reddedildi. Sticky/residential proxy kullan |
| `discord.js-selfbot-v13` deprecated diyor | Çalışıyor, npm uyarısını takma |

## Komutlar

```powershell
npm run add-account              # Hesap ekle / güncelle
npm run set-token                # Token güncelle
npm run qr-login                 # QR ile token al
npm run status                   # Duruma bak
node src/cli.js status --check   # Token'ı Discord'a doğrulat
npm run test-proxy               # Proxy listesini test et
npm run proxy:check              # Kaynakları çek, test et, öneri al
node src/cli.js remove-account   # Hesabı sil
node src/cli.js help             # Yardım
```

Mongo:

```powershell
npm run mongo:start
npm run mongo:status
npm run mongo:stop
```

Testler:

```powershell
npm test            # MongoDB gerektirmez (şifreleme, TOTP, proxy formatları)
npm run test:db     # MongoDB ister, adında "test" geçen DB kullanır
npm run check:live  # Canlı token/izin/kanal/audit kontrolü, hiçbir şeyi değiştirmez
```

`test:db` için önce `npm run mongo:start` yap. Yanlışlıkla gerçek DB'yi silmesin diye veritabanı adında `test` geçmesini şart koşuyor. Farklı test DB'si için `MONGO_TEST_URI` var.

## Güvenlik

- `.env`'i kimseyle paylaşma, git'e ekleme. Depoda sadece `.env.example` var.
- Token, şifre, TOTP DB'de AES-256-GCM ile şifreli tutuluyor.
- `ENCRYPTION_KEY` giderse kayıtlı bilgiler de gider, yedeğini güvenli bir yerde tut.
- Guard için ayrı bir Discord hesabı kullan, başka işler için kullanma. ToS riski artar.
- Paylaşmadan önce `git status`'a bir bak, `.env`, `data/`, `logs/` falan sahneye geldiyse dur.

## Lisans

ISC. Detaylar `LICENSE` dosyasında. Kullan gitsin kanka, sadece lisansı silme yeter. Discord ToS ihlalinden doğacak hesap kısıtlamalarından falan ben sorumlu değilim, kullanım sorumluluğu sende.
<img width="1069" height="191" alt="image" src="https://github.com/user-attachments/assets/bffda25c-0c53-4cb4-9caa-727f5b9419e7" />
