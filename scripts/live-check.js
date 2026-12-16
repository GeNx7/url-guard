#!/usr/bin/env node
/**
 * Canlı ortam kontrolü.
 *
 * Hiçbir vanity değişikliği yapmaz, kimseyi banlamaz. Sadece:
 *  - token'ı doğrular
 *  - sunucu ve vanity durumunu okur
 *  - guard hesabının gerekli izinlerini kontrol eder
 *  - log kanalına content + embed test mesajı gönderip siler
 *  - son audit log kayıtlarını gösterir
 *
 * Kullanım: npm run check:live
 */
const axios = require('axios');
const Settings = require('../src/config/settings');
const logger = require('../src/logs/logger');
const { connectMongo, mongoose } = require('../src/db/mongo');
const { getToken } = require('../src/auth/tokenCache');
const { USER_AGENT } = require('../src/auth/discordLogin');
const proxyManager = require('../src/proxy/proxyManager');
const VanityState = require('../src/db/schemas/VanityState');
const Whitelist = require('../src/db/schemas/Whitelist');

const API_BASE = 'https://discord.com/api/v9';

const PERMISSIONS = {
    ADMINISTRATOR: 1n << 3n,
    BAN_MEMBERS: 1n << 2n,
    MANAGE_GUILD: 1n << 5n,
    VIEW_AUDIT_LOG: 1n << 7n,
};

const results = [];

function pass(name, detail = '') {
    results.push({ ok: true, name });
    console.log(`✅ ${name}${detail ? `: ${detail}` : ''}`);
}

function fail(name, detail = '') {
    results.push({ ok: false, name });
    console.error(`❌ ${name}${detail ? `: ${detail}` : ''}`);
}

function skip(name, detail = '') {
    console.log(`⏭️  ${name}${detail ? `: ${detail}` : ''}`);
}

function note(name, detail = '') {
    console.log(`ℹ️  ${name}${detail ? `: ${detail}` : ''}`);
}

function printSafetySummary() {
    note(
        'Vanity modu',
        Settings.Vanity.DryRun
            ? 'KURU ÇALIŞMA - tespit/log/uyarı var; geri alma ve ban yok'
            : 'CANLI - geri alma aktif',
    );
    note('Ban', Settings.Vanity.BanOffender ? 'AÇIK' : 'kapalı (önerilen)');
    note('Otomatik giriş', Settings.Auth.AutoLoginEnabled ? 'AÇIK' : 'kapalı (önerilen)');
    note(
        'Geri alma sınırı',
        `${Settings.Vanity.MaxRestoresPerHour}/saat, ` +
            `${Settings.Vanity.RestoreCooldownMs}ms bekleme`,
    );
}

function printProxySummary() {
    if (!Settings.Proxy.Enabled) {
        note('Proxy', 'kapalı - doğrudan bağlantı (ev IP önerilir)');
        return;
    }

    const active = proxyManager.getInfo();
    if (!active) {
        skip('Proxy', 'aktif proxy yok');
        return;
    }

    note(
        'Proxy',
        `${proxyManager.mask(active)} | strict=${Settings.Proxy.Strict} | ` +
            `risk=${Settings.Proxy.RiskCheck} | hosting engeli=${Settings.Proxy.BlockHosting}`,
    );

    if (!Settings.Proxy.RiskCheck) {
        skip('Proxy güvenlik kontrolü', 'PROXY_RISK_CHECK=false');
        return;
    }

    const inspection = proxyManager.getLastInspection();
    if (!inspection) {
        skip('Proxy çıkış bilgisi', 'henüz ölçülmedi');
        return;
    }

    const detail = [
        inspection.ip,
        inspection.country || '?',
        inspection.asn || '?',
        inspection.org || '',
        inspection.stable ? 'IP stabil' : 'IP DEĞİŞKEN',
    ]
        .filter(Boolean)
        .join(' / ');

    if (inspection.ok) {
        pass('Proxy güvenliği', detail);
    } else {
        fail('Proxy güvenliği', `${detail} | ${inspection.reasons.join('; ')}`);
    }
}

function snowflakeTime(id) {
    try {
        return new Date(Number(BigInt(id) >> 22n) + 1420070400000).toISOString();
    } catch {
        return '?';
    }
}

function createApi(token) {
    const agents = proxyManager.getAxiosAgents();
    return axios.create({
        baseURL: API_BASE,
        timeout: 20000,
        proxy: false,
        httpAgent: agents.httpAgent,
        httpsAgent: agents.httpsAgent,
        validateStatus: () => true,
        headers: {
            Accept: '*/*',
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
            'X-Discord-Locale': 'tr-TR',
            'X-Discord-Timezone': 'Europe/Istanbul',
            Origin: 'https://discord.com',
            Referer: 'https://discord.com/channels/@me',
        },
    });
}

function hasPermission(permissions, bit) {
    return (permissions & bit) === bit;
}

function permissionNames(missing) {
    return missing.map(item => item[0]).join(', ');
}

async function main() {
    await connectMongo({ retries: 1 });

    try {
        await proxyManager.init();
    } catch (error) {
        fail('Proxy başlatma', error.message);
        return;
    }

    printSafetySummary();
    printProxySummary();

    const token = await getToken(true);
    if (!token) {
        fail('Token', 'MongoDB hesap kaydında token yok. `npm run set-token` çalıştır.');
        return;
    }

    const api = createApi(token);
    const auth = { headers: { Authorization: token } };

    // 1) Token
    const meResponse = await api.get('/users/@me', auth);
    if (meResponse.status !== 200 || !meResponse.data?.id) {
        fail(
            'Token doğrulama',
            `HTTP ${meResponse.status} ${meResponse.data?.message || ''}`.trim() +
                ' - `npm run set-token` veya `npm run qr-login` ile yeni token gir.',
        );
        return;
    }
    const me = meResponse.data;
    if (me.bot) {
        fail('Token türü', 'Bu bir bot tokenı. URL Guard user token gerektirir.');
        return;
    }
    pass('Token doğrulama', `${me.username} (${me.id})`);

    // 2) Sunucu
    const guildResponse = await api.get(`/guilds/${Settings.ServerID}`, auth);
    if (guildResponse.status !== 200) {
        fail('Sunucu', `HTTP ${guildResponse.status} ${guildResponse.data?.message || ''}`.trim());
        return;
    }
    const guild = guildResponse.data;
    pass('Sunucu', `${guild.name} (${guild.id})`);

    // 3) Vanity
    const vanityResponse = await api.get(`/guilds/${guild.id}/vanity-url`, auth);
    if (vanityResponse.status !== 200) {
        fail('Vanity okuma', `HTTP ${vanityResponse.status} ${vanityResponse.data?.message || ''}`.trim());
    } else {
        const code = vanityResponse.data?.code || null;
        pass('Vanity', logger.vanityUrl(code));

        if (Settings.Vanity.AllowedCodes.length > 0) {
            const allowed = code && Settings.Vanity.AllowedCodes.includes(code.toLowerCase());
            if (allowed) pass('İzinli kod listesi', `${code} listede`);
            else {
                fail(
                    'İzinli kod listesi',
                    `${logger.vanityUrl(code)} VANITY_ALLOWED_CODES içinde değil; ` +
                        (Settings.Vanity.DryRun
                            ? 'kuru çalışmada yalnızca uyarı üretir.'
                            : 'canlı modda geri alınır.'),
                );
            }
        }

        const state = await VanityState.findOne({ guildID: guild.id }).lean();
        if (!state) {
            fail('Vanity durumu (DB)', 'Guard_VanityState kaydı yok; bot ilk açılışta oluşturacak.');
        } else if ((state.code || null) === code) {
            pass('Vanity durumu (DB)', `kayıtlı kod güncel: ${logger.vanityUrl(code)}`);
        } else {
            fail(
                'Vanity durumu (DB)',
                `kayıtlı=${logger.vanityUrl(state.code)} mevcut=${logger.vanityUrl(code)} ` +
                    '(bot açılışta düzeltecek)',
            );
        }
    }

    // 4) Guard hesabının izinleri
    const [rolesResponse, memberResponse] = await Promise.all([
        api.get(`/guilds/${guild.id}/roles`, auth),
        api.get(`/guilds/${guild.id}/members/${me.id}`, auth),
    ]);

    if (rolesResponse.status !== 200 || memberResponse.status !== 200) {
        fail(
            'Üye / rol bilgisi',
            `roles HTTP ${rolesResponse.status}, member HTTP ${memberResponse.status}`,
        );
    } else {
        const roles = new Map((rolesResponse.data || []).map(role => [role.id, role]));
        const member = memberResponse.data;
        const everyone = roles.get(guild.id);
        let permissions = BigInt(everyone?.permissions || 0);

        if (guild.owner_id === me.id) {
            permissions = ~0n;
        } else {
            for (const roleId of member.roles || []) {
                const role = roles.get(roleId);
                if (role) permissions |= BigInt(role.permissions || 0);
            }
            if (hasPermission(permissions, PERMISSIONS.ADMINISTRATOR)) permissions = ~0n;
        }

        const required = [
            ['Sunucuyu Yönet (Manage Server)', PERMISSIONS.MANAGE_GUILD],
            ['Denetim Kaydını Gör (View Audit Log)', PERMISSIONS.VIEW_AUDIT_LOG],
        ];

        if (Settings.Vanity.BanOffender) {
            required.push(['Üyeleri Yasakla (Ban Members)', PERMISSIONS.BAN_MEMBERS]);
        } else {
            skip('Ban izni', 'VANITY_BAN_OFFENDER=false; ban izni gerekmez');
        }

        const missing = required.filter(([, bit]) => !hasPermission(permissions, bit));

        if (missing.length === 0) {
            pass('Guard izinleri', required.map(([name]) => name).join(', '));
        } else {
            fail('Guard izinleri', `eksik: ${permissionNames(missing)}`);
        }

        const isAdmin = hasPermission(permissions, PERMISSIONS.ADMINISTRATOR);
        pass('Yetki özeti', isAdmin ? 'Yönetici (Administrator)' : `${member.roles?.length || 0} rol`);
    }

    // 5) Log kanalı + gerçek gönderim
    if (!Settings.Vanity.LogChannelID) {
        fail('Log kanalı', 'VANITY_LOG_CHANNEL_ID boş.');
    } else {
        const channelResponse = await api.get(
            `/channels/${Settings.Vanity.LogChannelID}`,
            auth,
        );
        if (channelResponse.status !== 200) {
            fail(
                'Log kanalı',
                `HTTP ${channelResponse.status} ${channelResponse.data?.message || ''}`.trim(),
            );
        } else {
            const channel = channelResponse.data;
            pass('Log kanalı', `#${channel.name || channel.id} (tür: ${channel.type})`);

            const testResponse = await api.post(
                `/channels/${channel.id}/messages`,
                {
                    content: '🛡️ URL Guard canlı kontrol testi - otomatik silinecek.',
                    embeds: [
                        {
                            description:
                                'Bu mesaj `npm run check:live` tarafından gönderildi ve hemen silinir.',
                            color: 0x8e44ad,
                        },
                    ],
                    allowed_mentions: { parse: [] },
                },
                auth,
            );

            if (testResponse.status === 200 && testResponse.data?.id) {
                pass('Log gönderimi', 'content + embed kabul edildi');

                const deleteResponse = await api.delete(
                    `/channels/${channel.id}/messages/${testResponse.data.id}`,
                    auth,
                );
                if (deleteResponse.status === 204 || deleteResponse.status === 200) {
                    pass('Test mesajı silme', 'mesaj silindi');
                } else {
                    fail(
                        'Test mesajı silme',
                        `HTTP ${deleteResponse.status}; mesaj ID: ${testResponse.data.id}`,
                    );
                }
            } else {
                fail(
                    'Log gönderimi',
                    `HTTP ${testResponse.status} code=${testResponse.data?.code ?? '?'} ` +
                        `${testResponse.data?.message || ''}`.trim(),
                );
            }
        }
    }

    // 6) Audit log
    const auditResponse = await api.get(`/guilds/${guild.id}/audit-logs`, {
        ...auth,
        params: { limit: 5, action_type: 1 },
    });
    if (auditResponse.status !== 200) {
        fail(
            'Audit log okuma',
            `HTTP ${auditResponse.status} ${auditResponse.data?.message || ''}`.trim(),
        );
    } else {
        pass('Audit log okuma', `${auditResponse.data?.audit_log_entries?.length || 0} kayıt`);
        for (const entry of auditResponse.data?.audit_log_entries || []) {
            const change = (entry.changes || []).find(item => item.key === 'vanity_url_code');
            if (!change) continue;
            console.log(
                `   • ${snowflakeTime(entry.id)} kullanıcı=${entry.user_id} ` +
                    `${change.old_value || 'yok'} -> ${change.new_value || 'yok'}`,
            );
        }
    }

    // 7) Whitelist özeti
    const whitelist = await Whitelist.findOne({ guildID: guild.id }).lean();
    if (!whitelist) {
        skip('Whitelist', 'kayıt yok (sadece OWNER_ID whitelist sayılır)');
    } else {
        const total =
            (whitelist.FullAccess?.length || 0) +
            (whitelist.ServerAccess?.length || 0) +
            (whitelist.BanKickAccess?.length || 0);
        pass('Whitelist', `${total} kullanıcı kayıtlı`);
    }
}

main()
    .catch(error => {
        fail('Beklenmeyen hata', error.message);
    })
    .finally(async () => {
        const ok = results.filter(result => result.ok).length;
        const bad = results.length - ok;
        console.log('');
        console.log(`Sonuç: ${results.length} kontrol, ${ok} başarılı, ${bad} başarısız.`);
        if (bad > 0) process.exitCode = 1;
        await mongoose.disconnect().catch(() => {});
    });
