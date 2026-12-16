#!/usr/bin/env node
/**
 * MongoDB entegrasyon testi.
 *
 * Önce: npm run mongo:start
 * Sonra: npm run test:db
 *
 * Test veritabanı adı "test" içermek zorundadır; yanlışlıkla
 * ana veritabanını silmeyi engeller.
 */
process.env.MONGO_URI =
    process.env.MONGO_TEST_URI || 'mongodb://127.0.0.1:27017/url-guard-test';
process.env.VANITY_BAN_OFFENDER = 'true';
process.env.VANITY_DRY_RUN = 'false';
process.env.VANITY_ALLOWED_CODES = 'allowed-code';
process.env.VANITY_LOG_CHANNEL_ID = '';
process.env.VANITY_RESTORE_ATTEMPTS = '1';
process.env.VANITY_RESTORE_DELAY_MS = '250';
process.env.VANITY_RESTORE_COOLDOWN_MS = '0';
process.env.VANITY_MAX_RESTORES_PER_HOUR = '1000';
process.env.ALERT_WEBHOOK_URL = '';
process.env.AUTO_LOGIN_ENABLED = 'false';
process.env.DEBUG = 'false';

const assert = require('node:assert');
const mongoose = require('mongoose');
const { connectMongo } = require('../src/db/mongo');
const GuardLogs = require('../src/db/schemas/GuardLogs');
const Whitelist = require('../src/db/schemas/Whitelist');
const VanityState = require('../src/db/schemas/VanityState');
const {
    upsertAccount,
    getDecryptedAccount,
    setToken,
    setStatus,
} = require('../src/auth/accountManager');
const logger = require('../src/logs/logger');
const Settings = require('../src/config/settings');
const { findVanityExecutor } = require('../src/guard/auditLog');
const { restoreVanity, resetRestoreLimiter } = require('../src/guard/restore');
const { processChange, initialize, markSelfRestore } = require('../src/guard/vanityGuard');

function makeGuild({ id, name = 'Test Sunucusu', oldCode, newCode, executor, logChannelId }) {
    const sent = [];
    const patches = [];
    const bans = [];

    const channel = {
        send: async payload => {
            sent.push(payload);
            return payload;
        },
    };

    const members = {
        me: { roles: { highest: { position: 100 } } },
        fetch: async userId => {
            if (executor && userId === executor.id) {
                return { id: userId, roles: { highest: { position: 5 } } };
            }
            return null;
        },
        ban: async (userId, options) => {
            bans.push({ userId, options });
        },
    };

    const guild = {
        id,
        name,
        ownerId: 'owner-id',
        client: {
            user: { id: 'guard-self' },
            api: {
                guilds: () => ({
                    patch: async ({ data }) => {
                        patches.push(data.code);
                        return { code: data.code, uses: 0 };
                    },
                }),
            },
            users: { fetch: async () => null },
        },
        channels: {
            cache: new Map([[logChannelId, channel]]),
        },
        members,
        fetchAuditLogs: async () => ({
            entries: new Map([
                [
                    '1',
                    {
                        id: '1',
                        executor,
                        executorId: executor?.id,
                        createdTimestamp: Date.now(),
                        changes: [{ key: 'vanity_url_code', old: oldCode, new: newCode }],
                    },
                ],
            ]),
        }),
        fetchVanityData: async () => ({ code: newCode, uses: 0 }),
    };

    return { guild, sent, patches, bans };
}

function embedOf(sent) {
    return sent[0].embeds[0].toJSON();
}

const results = [];

function test(name, fn) {
    return Promise.resolve()
        .then(fn)
        .then(() => {
            results.push({ ok: true, name });
            console.log(`✅ ${name}`);
        })
        .catch(error => {
            results.push({ ok: false, name, error });
            console.error(`❌ ${name}: ${error.message}`);
        });
}

async function main() {
    console.log('MongoDB entegrasyon testi başlıyor...\n');

    await connectMongo({ retries: 1 });
    const dbName = mongoose.connection.name;
    if (!/test/i.test(dbName)) {
        throw new Error(`Güvenlik: Test veritabanı adı "test" içermeli. Mevcut: ${dbName}`);
    }

    console.log(`Test veritabanı: ${dbName}\n`);
    await mongoose.connection.db.dropDatabase();

    await test('Hesap ekleme, şifreleme ve çözme', async () => {
        await upsertAccount({
            email: 'test@example.com',
            password: 'super-secret-password',
            totpSecret: 'JBSWY3DPEHPK3PXP',
            token: 'fake-token-1234567890',
        });

        const account = await getDecryptedAccount();
        assert.strictEqual(account.email, 'test@example.com');
        assert.strictEqual(account.password, 'super-secret-password');
        assert.strictEqual(account.totpSecret, 'JBSWY3DPEHPK3PXP');
        assert.strictEqual(account.token, 'fake-token-1234567890');
        assert.strictEqual(account.status, 'active');
    });

    await test('Token güncelleme ve durum kaydı', async () => {
        await setToken('new-token-abcdefghijklmnop');
        await setStatus('captcha_required', 'test captcha');

        const account = await getDecryptedAccount();
        assert.strictEqual(account.token, 'new-token-abcdefghijklmnop');
        assert.strictEqual(account.status, 'captcha_required');
        assert.strictEqual(account.lastError, 'test captcha');
    });

    await test('GuardLogs vanityLog alanı', async () => {
        await GuardLogs.create({
            guildID: 'guild-test',
            vanityLog: 'channel-test',
            guard3Log: 'channel-guard3',
        });

        const logs = await GuardLogs.findOne({ guildID: 'guild-test' }).lean();
        assert.strictEqual(logs.vanityLog, 'channel-test');
        assert.strictEqual(logs.guard3Log, 'channel-guard3');
    });

    await test('Whitelist FullAccess / ServerAccess', async () => {
        await Whitelist.create({
            guildID: 'guild-test',
            FullAccess: ['user-full'],
            ServerAccess: ['user-server'],
        });

        const whitelist = await Whitelist.findOne({ guildID: 'guild-test' }).lean();
        assert.deepStrictEqual(whitelist.FullAccess, ['user-full']);
        assert.deepStrictEqual(whitelist.ServerAccess, ['user-server']);
    });

    await test('VanityState kaydetme / okuma', async () => {
        await VanityState.updateOne(
            { guildID: 'guild-test' },
            { $set: { code: 'eski-url', updatedAt: new Date() } },
            { upsert: true },
        );

        const state = await VanityState.findOne({ guildID: 'guild-test' }).lean();
        assert.strictEqual(state.code, 'eski-url');
    });

    await test('Log embed oluşturma ve kanala gönderme', async () => {
        const sent = [];
        const channel = {
            send: async payload => {
                sent.push(payload);
                return payload;
            },
        };
        const guild = {
            id: 'guild-test',
            name: 'Test Sunucusu',
            channels: {
                cache: new Map([['channel-test', channel]]),
                fetch: async id => (id === 'channel-test' ? channel : null),
            },
        };
        const executor = {
            id: 'user-test',
            tag: 'test#0001',
            username: 'test',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };

        const ok = await logger.sendGuardLog(guild, {
            executor,
            oldCode: 'eski-url',
            newCode: 'yeni-url',
            action: 'guard',
            success: true,
            banned: true,
            source: 'event',
        });

        assert.strictEqual(ok, true);
        assert.strictEqual(sent.length, 1);
        assert.ok(typeof sent[0].content === 'string' && sent[0].content.trim().length > 0);
        assert.match(sent[0].content, /eski-url/);
        assert.match(sent[0].content, /yeni-url/);
        assert.deepStrictEqual(sent[0].allowedMentions, { parse: [] });
        const embed = sent[0].embeds[0].toJSON();
        assert.strictEqual(embed.author.name, 'test#0001');
        assert.match(embed.description, /eski-url/);
        assert.match(embed.description, /yeni-url/);
        assert.match(embed.description, /yasaklandı/);
    });

    await test('Audit log vanity executor bulma', async () => {
        const entries = new Map([
            [
                '1',
                {
                    executor: { id: 'user-bad' },
                    createdTimestamp: Date.now(),
                    changes: [{ key: 'vanity_url_code', old: 'eski-url', new: 'yeni-url' }],
                },
            ],
        ]);

        const guild = {
            fetchAuditLogs: async () => ({ entries }),
        };

        const executor = await findVanityExecutor(guild, 'eski-url', 'yeni-url', { attempts: 1 });
        assert.strictEqual(executor.id, 'user-bad');
    });

    await test('Vanity geri alma isteği', async () => {
        const patches = [];
        const guild = {
            id: 'guild-test',
            client: {
                api: {
                    guilds: () => ({
                        patch: async ({ data }) => {
                            patches.push(data);
                            return { code: data.code };
                        },
                    }),
                },
            },
            fetchVanityData: async () => ({ code: 'eski-url' }),
        };

        const result = await restoreVanity(guild, 'eski-url');
        assert.strictEqual(result.ok, true);
        assert.deepStrictEqual(patches, [{ code: 'eski-url' }]);
    });

    await test('Vanity geri alma: kod yokken boş string gönderir', async () => {
        const patches = [];
        const guild = {
            id: 'guild-null',
            client: {
                api: {
                    guilds: () => ({
                        patch: async ({ data }) => {
                            patches.push(data);
                            return { code: null };
                        },
                    }),
                },
            },
            fetchVanityData: async () => ({ code: null }),
        };

        const result = await restoreVanity(guild, null);
        assert.strictEqual(result.ok, true);
        assert.deepStrictEqual(patches, [{ code: '' }]);
    });

    await test('Vanity geri alma: güvenlik cooldown sınırı', async () => {
        const patches = [];
        const guild = {
            id: 'guild-cooldown',
            client: {
                api: {
                    guilds: () => ({
                        patch: async ({ data }) => {
                            patches.push(data);
                            return { code: data.code };
                        },
                    }),
                },
            },
            fetchVanityData: async () => ({ code: 'eski-url' }),
        };

        Settings.Vanity.RestoreCooldownMs = 60000;
        resetRestoreLimiter();
        try {
            const first = await restoreVanity(guild, 'eski-url');
            assert.strictEqual(first.ok, true);

            const second = await restoreVanity(guild, 'eski-url');
            assert.strictEqual(second.ok, false);
            assert.strictEqual(second.skipped, true);
            assert.match(second.error.message, /bekleme süresinde/);
            assert.strictEqual(patches.length, 1);
        } finally {
            Settings.Vanity.RestoreCooldownMs = 0;
            resetRestoreLimiter();
        }
    });

    await test('processChange: yetkisiz değişiklikte geri alır ve banlar', async () => {
        const executor = {
            id: 'bad-user',
            tag: 'bad#0001',
            username: 'bad',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-guard',
            oldCode: 'old-guard',
            newCode: 'stolen-guard',
            executor,
            logChannelId: 'log-guard',
        });
        await GuardLogs.create({ guildID: 'guild-guard', vanityLog: 'log-guard' });

        await processChange(guild, 'old-guard', 'stolen-guard', guild.client, 'event');

        assert.deepStrictEqual(patches, ['old-guard']);
        assert.strictEqual(bans.length, 1);
        assert.strictEqual(bans[0].userId, 'bad-user');
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /yasaklandı/);

        const state = await VanityState.findOne({ guildID: 'guild-guard' }).lean();
        assert.strictEqual(state.code, 'old-guard');
    });

    await test('processChange: kuru çalışma geri alma ve ban yapmaz', async () => {
        const executor = {
            id: 'dry-user',
            tag: 'dry#0001',
            username: 'dry',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-dry-run',
            oldCode: 'old-dry',
            newCode: 'new-dry',
            executor,
            logChannelId: 'log-dry',
        });
        await GuardLogs.create({ guildID: 'guild-dry-run', vanityLog: 'log-dry' });

        Settings.Vanity.DryRun = true;
        try {
            await processChange(guild, 'old-dry', 'new-dry', guild.client, 'event');
        } finally {
            Settings.Vanity.DryRun = false;
        }

        assert.deepStrictEqual(patches, []);
        assert.strictEqual(bans.length, 0);
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /Kuru çalışma/);

        const state = await VanityState.findOne({ guildID: 'guild-dry-run' }).lean();
        assert.strictEqual(state, null, 'Kuru çalışma bilinen iyi kodu değiştirmemeli.');
    });

    await test('processChange: izin verilen kodu geri almaz', async () => {
        const executor = {
            id: 'allowed-user',
            tag: 'allowed#0001',
            username: 'allowed',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-allowed',
            oldCode: 'old-allowed',
            newCode: 'allowed-code',
            executor,
            logChannelId: 'log-allowed',
        });
        await GuardLogs.create({ guildID: 'guild-allowed', vanityLog: 'log-allowed' });

        await processChange(guild, 'old-allowed', 'allowed-code', guild.client, 'event');

        assert.deepStrictEqual(patches, []);
        assert.strictEqual(bans.length, 0);
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /izin verilenler listesinde/);

        const state = await VanityState.findOne({ guildID: 'guild-allowed' }).lean();
        assert.strictEqual(state.code, 'allowed-code');
    });

    await test('processChange: whitelist kullanıcısına müdahale etmez', async () => {
        const executor = {
            id: 'safe-user',
            tag: 'safe#0001',
            username: 'safe',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        await Whitelist.create({ guildID: 'guild-safe', FullAccess: ['safe-user'] });

        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-safe',
            oldCode: 'old-safe',
            newCode: 'new-safe',
            executor,
            logChannelId: 'log-safe',
        });
        await GuardLogs.create({ guildID: 'guild-safe', vanityLog: 'log-safe' });

        await processChange(guild, 'old-safe', 'new-safe', guild.client, 'event');

        assert.deepStrictEqual(patches, []);
        assert.strictEqual(bans.length, 0);
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /Güvenli kullanıcı/);

        const state = await VanityState.findOne({ guildID: 'guild-safe' }).lean();
        assert.strictEqual(state.code, 'new-safe');
    });

    await test('processChange: guard hesabının manuel değişikliğini geri alır', async () => {
        const executor = {
            id: 'guard-self',
            tag: 'guard#0001',
            username: 'guard',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-self-manual',
            oldCode: 'old-self',
            newCode: 'new-self',
            executor,
            logChannelId: 'log-self-manual',
        });
        await GuardLogs.create({ guildID: 'guild-self-manual', vanityLog: 'log-self-manual' });

        await processChange(guild, 'old-self', 'new-self', guild.client, 'event');

        assert.deepStrictEqual(patches, ['old-self']);
        assert.strictEqual(bans.length, 0);
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /URL geri alındı/);

        const state = await VanityState.findOne({ guildID: 'guild-self-manual' }).lean();
        assert.strictEqual(state.code, 'old-self');
    });

    await test('processChange: kendi restore event\'ini yoksayar', async () => {
        const executor = {
            id: 'guard-self',
            tag: 'guard#0001',
            username: 'guard',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        markSelfRestore('guild-self-pending', 'restored-code');
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-self-pending',
            oldCode: 'bad-code',
            newCode: 'restored-code',
            executor,
            logChannelId: 'log-self-pending',
        });
        await GuardLogs.create({ guildID: 'guild-self-pending', vanityLog: 'log-self-pending' });

        await processChange(guild, 'bad-code', 'restored-code', guild.client, 'event');

        assert.deepStrictEqual(patches, []);
        assert.strictEqual(bans.length, 0);
        assert.strictEqual(sent.length, 0);

        const state = await VanityState.findOne({ guildID: 'guild-self-pending' }).lean();
        assert.strictEqual(state.code, 'restored-code');
    });

    await test('initialize: çevrimdışı değişikliği yakalar ve geri alır', async () => {
        const executor = {
            id: 'offline-user',
            tag: 'offline#0001',
            username: 'offline',
            displayAvatarURL: () => 'https://example.com/avatar.png',
        };
        const { guild, sent, patches, bans } = makeGuild({
            id: 'guild-startup',
            oldCode: 'old-startup',
            newCode: 'new-startup',
            executor,
            logChannelId: 'log-startup',
        });
        await GuardLogs.create({ guildID: 'guild-startup', vanityLog: 'log-startup' });
        await VanityState.create({ guildID: 'guild-startup', code: 'old-startup' });

        const result = await initialize(guild, guild.client);

        assert.deepStrictEqual(result, { known: 'old-startup', current: 'new-startup' });
        assert.deepStrictEqual(patches, ['old-startup']);
        assert.strictEqual(bans.length, 1);
        assert.strictEqual(sent.length, 1);
        assert.match(embedOf(sent).description, /Kaynak: startup/);

        const state = await VanityState.findOne({ guildID: 'guild-startup' }).lean();
        assert.strictEqual(state.code, 'old-startup');
    });

    const failed = results.filter(result => !result.ok);
    console.log('');
    console.log(
        `Toplam: ${results.length}, Başarılı: ${results.length - failed.length}, Başarısız: ${failed.length}`,
    );

    if (failed.length > 0) process.exitCode = 1;
}

main()
    .catch(error => {
        console.error(`\nHATA: ${error.message}`);
        process.exitCode = 1;
    })
    .finally(async () => {
        try {
            await mongoose.connection.db?.dropDatabase();
        } catch {
            // yoksay
        }
        await mongoose.disconnect().catch(() => {});
    });
