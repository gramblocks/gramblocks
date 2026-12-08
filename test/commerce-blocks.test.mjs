import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import module from 'node:module';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { statementReturnsRows } from './helpers/data-sqlite.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');

const EXPECTED_BLOCK_IDS = [
  'booking-slots',
  'editorial-queue',
  'game-leaderboard',
  'lead-intake',
  'referral-attribution',
  'subscriber-preferences',
];

/**
 * Minimal Drizzle-compatible SQLite schema compiler + sdk/db + sdk adapter
 * backed by real node:sqlite DatabaseSync (with PRAGMA foreign_keys = OFF,
 * matching Telegram Serverless runtime semantics).
 */
function createSdkHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF;');

  const apiCalls = [];
  let nextMessageId = 1000;
  let nextSendBehavior = null;

  class EndpointError extends Error {
    constructor(message, parameters = {}) {
      super(message);
      this.name = 'EndpointError';
      this.type = 'ENDPOINT_ERROR';
      this.parameters = parameters;
    }
  }

  class BotApiError extends Error {
    constructor(message, errorCode = 400) {
      super(message);
      this.name = 'BotApiError';
      this.error_code = errorCode;
    }
  }

  const SQL_SYMBOL = Symbol('gramblocks.sql');

  function flattenSqlArg(arg, chunks, params) {
    if (arg && typeof arg === 'object' && arg[SQL_SYMBOL]) {
      for (let i = 0; i < arg.strings.length; i += 1) {
        chunks.push(arg.strings[i]);
        if (i < arg.values.length) {
          flattenSqlArg(arg.values[i], chunks, params);
        }
      }
      return;
    }
    chunks.push('?');
    params.push(arg === undefined ? null : arg);
  }

  function sql(strings, ...values) {
    return {
      [SQL_SYMBOL]: true,
      strings,
      values,
      compile() {
        const chunks = [];
        const params = [];
        for (let i = 0; i < strings.length; i += 1) {
          chunks.push(strings[i]);
          if (i < values.length) {
            flattenSqlArg(values[i], chunks, params);
          }
        }
        return { text: chunks.join(''), params };
      },
    };
  }

  function colBuilder(colName, sqlType) {
    const def = {
      name: colName,
      sqlType,
      isPrimaryKey: false,
      autoIncrement: false,
      isNotNull: false,
      isUnique: false,
      hasDefault: false,
      defaultExpr: null,
    };
    const api = {
      _def: def,
      primaryKey(opts = {}) {
        def.isPrimaryKey = true;
        def.autoIncrement = Boolean(opts?.autoIncrement);
        return api;
      },
      notNull() {
        def.isNotNull = true;
        return api;
      },
      unique() {
        def.isUnique = true;
        return api;
      },
      default(val) {
        def.hasDefault = true;
        if (typeof val === 'string') {
          def.defaultExpr = `'${val.replaceAll("'", "''")}'`;
        } else if (typeof val === 'number') {
          def.defaultExpr = String(val);
        } else if (typeof val === 'boolean') {
          def.defaultExpr = val ? '1' : '0';
        } else if (val && typeof val === 'object' && val[SQL_SYMBOL]) {
          def.defaultExpr = val.compile().text;
        }
        return api;
      },
    };
    return api;
  }

  function makeIndexBuilder(indexName, unique) {
    return {
      on(...cols) {
        return {
          indexName,
          unique,
          colNames: cols.map((c) => c._def.name),
        };
      },
    };
  }

  function table(tableName, columns, extraConfig) {
    const colRefs = {};
    for (const [prop, builder] of Object.entries(columns)) {
      colRefs[prop] = builder;
    }
    const extrasRaw = typeof extraConfig === 'function' ? extraConfig(colRefs) : [];
    const extras = Array.isArray(extrasRaw) ? extrasRaw : Object.values(extrasRaw || {});
    return {
      _isTable: true,
      tableName,
      columns,
      indexes: extras,
    };
  }

  function installSchema(schemaModule) {
    for (const exported of Object.values(schemaModule)) {
      if (!exported || !exported._isTable) continue;
      const colDefs = Object.values(exported.columns).map((builder) => {
        const d = builder._def;
        const parts = [`"${d.name}"`, d.sqlType];
        if (d.isPrimaryKey) {
          parts.push('PRIMARY KEY');
          if (d.autoIncrement) parts.push('AUTOINCREMENT');
        }
        if (d.isNotNull && !d.isPrimaryKey) parts.push('NOT NULL');
        if (d.isUnique && !d.isPrimaryKey) parts.push('UNIQUE');
        if (d.hasDefault && d.defaultExpr !== null) parts.push(`DEFAULT ${d.defaultExpr}`);
        return parts.join(' ');
      });
      sqlite.exec(`CREATE TABLE IF NOT EXISTS "${exported.tableName}" (${colDefs.join(', ')});`);
      for (const idx of exported.indexes || []) {
        const uniqueKw = idx.unique ? 'UNIQUE ' : '';
        const colsSql = idx.colNames.map((c) => `"${c}"`).join(', ');
        sqlite.exec(
          `CREATE ${uniqueKw}INDEX IF NOT EXISTS "${idx.indexName}" ON "${exported.tableName}" (${colsSql});`
        );
      }
    }
  }

  function normalizeRow(row) {
    if (!row) return undefined;
    return { ...row };
  }

  function compileQuery(query) {
    if (!query || !query[SQL_SYMBOL]) {
      throw new TypeError('Expected sql`...` tagged template query');
    }
    return query.compile();
  }

  const db = {
    async all(query) {
      const { text, params } = compileQuery(query);
      return sqlite.prepare(text).all(...params).map(normalizeRow);
    },
    async get(query) {
      const { text, params } = compileQuery(query);
      return normalizeRow(sqlite.prepare(text).get(...params));
    },
    async values(query) {
      const { text, params } = compileQuery(query);
      const rows = sqlite.prepare(text).all(...params);
      return rows.map((r) => Object.values(r));
    },
    async run(query) {
      const { text, params } = compileQuery(query);
      const stmt = sqlite.prepare(text);
      if (statementReturnsRows(stmt, text)) {
        const rows = stmt.all(...params).map(normalizeRow);
        return {
          rowsAffected: rows.length,
          lastInsertRowid: rows.length > 0 && rows[0].id !== undefined ? Number(rows[0].id) : 0,
          rows,
        };
      }
      const info = stmt.run(...params);
      return {
        rowsAffected: Number(info.changes),
        lastInsertRowid: Number(info.lastInsertRowid),
        rows: [],
      };
    },
  };

  const api = {
    async sendMessage(params) {
      apiCalls.push({ method: 'sendMessage', params: structuredClone(params) });
      if (nextSendBehavior) {
        const fn = nextSendBehavior;
        nextSendBehavior = null;
        return await fn(params);
      }
      nextMessageId += 1;
      return {
        message_id: nextMessageId,
        chat: { id: params.chat_id },
        text: params.text,
      };
    },
  };

  const sdkExports = { db, api, EndpointError, BotApiError };
  const sdkDbExports = {
    table,
    integer: (name) => colBuilder(name, 'INTEGER'),
    text: (name) => colBuilder(name, 'TEXT'),
    real: (name) => colBuilder(name, 'REAL'),
    boolean: (name) => colBuilder(name, 'INTEGER'),
    json: (name) => colBuilder(name, 'TEXT'),
    blob: (name) => colBuilder(name, 'BLOB'),
    index: (name) => makeIndexBuilder(name, false),
    uniqueIndex: (name) => makeIndexBuilder(name, true),
    sql,
  };

  return {
    sqlite,
    db,
    api,
    EndpointError,
    BotApiError,
    sdkExports,
    sdkDbExports,
    installSchema,
    getApiCalls: () => apiCalls.slice(),
    clearApiCalls: () => {
      apiCalls.length = 0;
    },
    failNextSendWith(err) {
      nextSendBehavior = async () => {
        throw err;
      };
    },
    delayNextSend(ms) {
      nextSendBehavior = async (params) => {
        await new Promise((r) => setTimeout(r, ms));
        nextMessageId += 1;
        return { message_id: nextMessageId, chat: { id: params.chat_id }, text: params.text };
      };
    },
    close() {
      sqlite.close();
    },
  };
}

let activeHarness = null;
const hook = module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'sdk') {
      return { shortCircuit: true, url: 'gramblocks-sdk://sdk' };
    }
    if (specifier === 'sdk/db') {
      return { shortCircuit: true, url: 'gramblocks-sdk://sdk/db' };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'gramblocks-sdk://sdk') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          const h = globalThis.__GRAMBLOCKS_SDK_HARNESS__;
          export const db = h.sdkExports.db;
          export const api = h.sdkExports.api;
          export const EndpointError = h.sdkExports.EndpointError;
          export const BotApiError = h.sdkExports.BotApiError;
        `,
      };
    }
    if (url === 'gramblocks-sdk://sdk/db') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          const h = globalThis.__GRAMBLOCKS_SDK_HARNESS__;
          export const {
            table, integer, text, real, boolean, json, blob, index, uniqueIndex, sql
          } = h.sdkDbExports;
        `,
      };
    }
    return nextLoad(url, context);
  },
});

function walkFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
  return results.sort();
}

function assembleBlocksToTempProject(blockIds) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gramblocks-commerce-'));
  const schemaExports = [];
  const ownedDestinations = new Map();

  for (const id of blockIds) {
    const filesRoot = path.join(REGISTRY_DIR, id, 'files');
    for (const rel of walkFiles(filesRoot)) {
      if (ownedDestinations.has(rel)) {
        throw new Error(`Duplicate destination path ${rel} owned by ${ownedDestinations.get(rel)} and ${id}`);
      }
      ownedDestinations.set(rel, id);
      const src = path.join(filesRoot, rel);
      const dst = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (rel.endsWith('.schema.js')) {
        const importRel = './' + path.posix.relative('tgcloud', rel);
        schemaExports.push(`export * from ${JSON.stringify(importRel)};`);
      }
    }
  }

  fs.writeFileSync(path.join(tmpRoot, 'tgcloud', 'schema.js'), schemaExports.join('\n') + '\n', 'utf8');
  return tmpRoot;
}

test('contract and static safety audit across all commerce/community blocks', () => {
  const validCategories = new Set(['bot', 'mini-app', 'payments', 'data', 'community', 'operations']);
  const seenDestinations = new Set();

  for (const id of EXPECTED_BLOCK_IDS) {
    const blockDir = path.join(REGISTRY_DIR, id);
    const manifestPath = path.join(blockDir, 'block.json');
    assert.ok(fs.existsSync(manifestPath), `Missing manifest for ${id}`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(manifest.id, id);
    assert.match(manifest.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(validCategories.has(manifest.category), `Invalid category ${manifest.category}`);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.ok(Array.isArray(manifest.dependencies));
    assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 1);
    assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
    assert.ok(Array.isArray(manifest.verification) && manifest.verification.includes('local'));

    const filesDir = path.join(blockDir, 'files');
    const relFiles = walkFiles(filesDir);
    assert.ok(relFiles.length >= 2, `${id} should have schema and module files`);

    let hasSchema = false;
    for (const rel of relFiles) {
      assert.ok(!seenDestinations.has(rel), `Duplicate owned path: ${rel}`);
      seenDestinations.add(rel);
      assert.ok(
        rel.startsWith('tgcloud/lib/gramblocks/') || /^tgcloud\/endpoints\/gramblocks_[a-z0-9_]+\.js$/.test(rel),
        `Invalid install path ${rel}`
      );

      const content = fs.readFileSync(path.join(filesDir, rel), 'utf8');
      assert.doesNotMatch(content, /\bprocess\.env\b/, `${rel} must not use process.env`);
      assert.doesNotMatch(content, /\bfrom\s+['"]node:/, `${rel} must not import node:* modules`);
      assert.doesNotMatch(content, /\bcrypto\.(subtle|randomUUID|getRandomValues)\b/, `${rel} must not assume crypto globals`);
      assert.doesNotMatch(content, /\b(foreignKey|\.references)\s*\(/, `${rel} must not declare foreign keys`);

      if (rel.endsWith('.schema.js')) {
        hasSchema = true;
        const tableMatches = [...content.matchAll(/table\(\s*['"]([a-z0-9_]+)['"]/g)];
        assert.ok(tableMatches.length >= 1, `${rel} must declare at least one table`);
        for (const m of tableMatches) {
          assert.ok(m[1].startsWith('gb_'), `Table ${m[1]} in ${rel} must use gb_ prefix`);
        }
      }
    }
    assert.ok(hasSchema, `${id} must export a schema file`);
  }
});

test('assembled commerce & community workflows against real SQLite SDK adapter', async (t) => {
  const tmpProject = assembleBlocksToTempProject(EXPECTED_BLOCK_IDS);
  activeHarness = createSdkHarness();
  globalThis.__GRAMBLOCKS_SDK_HARNESS__ = activeHarness;

  t.after(() => {
    activeHarness?.close();
    delete globalThis.__GRAMBLOCKS_SDK_HARNESS__;
    fs.rmSync(tmpProject, { recursive: true, force: true });
    hook.deregister();
  });

  const schemaMod = await import(pathToFileURL(path.join(tmpProject, 'tgcloud', 'schema.js')).href);
  activeHarness.installSchema(schemaMod);

  const importBlock = (rel) => import(pathToFileURL(path.join(tmpProject, 'tgcloud', rel)).href);

  const booking = await importBlock('lib/gramblocks/booking-slots.js');
  const bookingEp = (await importBlock('endpoints/gramblocks_booking.js')).default;
  const leads = await importBlock('lib/gramblocks/lead-intake.js');
  const editorial = await importBlock('lib/gramblocks/editorial-queue.js');
  const prefs = await importBlock('lib/gramblocks/subscriber-preferences.js');
  const prefsEp = (await importBlock('endpoints/gramblocks_preferences.js')).default;
  const referrals = await importBlock('lib/gramblocks/referral-attribution.js');
  const leaderboard = await importBlock('lib/gramblocks/game-leaderboard.js');
  const leaderboardEp = (await importBlock('endpoints/gramblocks_leaderboard.js')).default;

  await t.test('booking-slots: UTC enforcement, capacity races, owner release, and Mini App auth', async () => {
    const nowUtc = '2026-12-10T10:00:00Z';
    const startUtc = '2026-12-10T14:00:00Z';
    const endUtc = '2026-12-10T15:00:00Z';

    await assert.rejects(
      booking.createSlot({
        slotKey: 'bad-tz',
        resourceKey: 'consult',
        startsAtUtc: '2026-12-10T14:00:00',
        endsAtUtc: endUtc,
        capacity: 1,
        createdBy: 'host-1',
        nowUtc,
      }),
      { code: 'INVALID_TIMESTAMP' }
    );

    await assert.rejects(
      booking.createSlot({
        slotKey: 'bad-offset',
        resourceKey: 'consult',
        startsAtUtc: '2026-12-10T14:00:00+05:30',
        endsAtUtc: endUtc,
        capacity: 1,
        createdBy: 'host-1',
        nowUtc,
      }),
      { code: 'INVALID_TIMESTAMP' }
    );

    await assert.rejects(
      booking.createSlot({
        slotKey: 'bad-feb',
        resourceKey: 'consult',
        startsAtUtc: '2026-02-30T14:00:00Z',
        endsAtUtc: endUtc,
        capacity: 1,
        createdBy: 'host-1',
        nowUtc,
      }),
      { code: 'INVALID_TIMESTAMP' }
    );

    const created = await booking.createSlot({
      slotKey: 'consult-1400',
      resourceKey: 'consult',
      startsAtUtc: startUtc,
      endsAtUtc: endUtc,
      capacity: 2,
      createdBy: 'host-1',
      nowUtc,
    });
    assert.equal(created.created, true);
    assert.equal(created.slot.capacity, 2);

    // Concurrent race: 6 distinct users attempt to reserve 2 seats simultaneously
    const raceResults = await Promise.allSettled(
      ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map((ownerId) =>
        booking.reserveSlot({ slotKey: 'consult-1400', ownerId, nowUtc })
      )
    );
    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const losers = raceResults.filter((r) => r.status === 'rejected');
    assert.equal(winners.length, 2);
    assert.equal(losers.length, 4);
    for (const loser of losers) {
      assert.equal(loser.reason.code, 'SLOT_FULL');
    }

    // Idempotent replay by an existing winner does not fail with SLOT_FULL
    const winnerId = winners[0].value.reservation.ownerId;
    const winnerResId = winners[0].value.reservation.id;
    const replay = await booking.reserveSlot({ slotKey: 'consult-1400', ownerId: winnerId, nowUtc });
    assert.equal(replay.reserved, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.reservation.id, winnerResId);

    // Non-owner cannot release another user's reservation
    await assert.rejects(
      booking.releaseReservation({ reservationId: winnerResId, ownerId: 'attacker-99', nowUtc }),
      { code: 'FORBIDDEN' }
    );

    // Owner releases reservation; capacity opens back up
    const released = await booking.releaseReservation({ reservationId: winnerResId, ownerId: winnerId, nowUtc });
    assert.equal(released.released, true);
    assert.equal(released.reservation.status, 'released');

    // Replay release returns alreadyReleased: true
    const releaseAgain = await booking.releaseReservation({ reservationId: winnerResId, ownerId: winnerId, nowUtc });
    assert.equal(releaseAgain.released, false);
    assert.equal(releaseAgain.alreadyReleased, true);

    // Original owner can re-book freed seat, and Mini App endpoint binds ownerId to ctx.initData.user.id
    const epBook = await bookingEp(
      { action: 'reserve', slotKey: 'consult-1400', ownerId: 'spoofed-other', note: 'VIP pickup' },
      { initData: { user: { id: 777 } } }
    );
    assert.equal(epBook.reserved, true);
    assert.equal(epBook.reservation.ownerId, '777');

    // listOpenSlots reports remainingCapacity accurately, and closeSlot is creator-only
    const openBeforeClose = await booking.listOpenSlots({ resourceKey: 'consult', fromUtc: nowUtc });
    assert.equal(openBeforeClose[0].remainingCapacity, 0);
    await assert.rejects(
      booking.closeSlot({ slotKey: 'consult-1400', actorId: 'attacker-99' }),
      { code: 'FORBIDDEN' }
    );
    const closedSlot = await booking.closeSlot({ slotKey: 'consult-1400', actorId: 'host-1' });
    assert.equal(closedSlot.status, 'closed');
    await assert.rejects(
      booking.reserveSlot({ slotKey: 'consult-1400', ownerId: 'u8', nowUtc }),
      { code: 'SLOT_CLOSED' }
    );

    // Past/expired slot cannot be reserved
    await booking.createSlot({
      slotKey: 'past-slot',
      resourceKey: 'consult',
      startsAtUtc: '2026-12-10T09:00:00Z',
      endsAtUtc: '2026-12-10T09:30:00Z',
      capacity: 1,
      createdBy: 'host-1',
      nowUtc: '2026-12-10T08:00:00Z',
    });
    await assert.rejects(
      booking.reserveSlot({ slotKey: 'past-slot', ownerId: 'u9', nowUtc }),
      { code: 'SLOT_EXPIRED' }
    );
  });

  await t.test('lead-intake: privacy scoping, consent gate, and idempotent event replay', async () => {
    await assert.rejects(
      leads.submitLead({
        campaignKey: 'private-drop',
        idempotencyKey: 'upd-1',
        actorId: 101,
        topic: 'vip_access',
        message: 'Interested in early drop',
        consentGiven: false,
      }),
      { code: 'CONSENT_REQUIRED' }
    );

    // Extra Telegram profile metadata is ignored and never stored
    const first = await leads.submitLead({
      campaignKey: 'private-drop',
      idempotencyKey: 5001,
      actorId: 101,
      topic: 'vip_access',
      message: '  Interested in size M  ',
      contactChannel: 'telegram_dm',
      consentGiven: true,
      first_name: 'Alice',
      username: 'alice_secret',
      phone_number: '+15550000',
      nowUtcMs: 1700000000000,
    });
    assert.equal(first.created, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.lead.message, 'Interested in size M');
    assert.equal('first_name' in first.lead, false);
    assert.equal('username' in first.lead, false);

    // Exact replay returns duplicate: true
    const replay = await leads.submitLead({
      campaignKey: 'private-drop',
      idempotencyKey: 5001,
      actorId: 101,
      topic: 'vip_access',
      message: 'Interested in size M',
      contactChannel: 'telegram_dm',
      consentGiven: true,
      nowUtcMs: 1700000001000,
    });
    assert.equal(replay.created, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.lead.id, first.lead.id);

    // Mismatched actor replay fails
    await assert.rejects(
      leads.submitLead({
        campaignKey: 'private-drop',
        idempotencyKey: 5001,
        actorId: 202,
        topic: 'vip_access',
        message: 'Interested in size M',
        contactChannel: 'telegram_dm',
        consentGiven: true,
      }),
      { code: 'IDENTITY_MISMATCH' }
    );

    // Same actor with mutated payload fails
    await assert.rejects(
      leads.submitLead({
        campaignKey: 'private-drop',
        idempotencyKey: 5001,
        actorId: 101,
        topic: 'vip_access',
        message: 'Actually size L',
        contactChannel: 'telegram_dm',
        consentGiven: true,
      }),
      { code: 'IDEMPOTENCY_CONFLICT' }
    );

    // Actor-scoped read & purge
    assert.equal(await leads.getLeadForActor({ leadId: first.lead.id, actorId: 202 }), null);
    assert.equal((await leads.getLeadForActor({ leadId: first.lead.id, actorId: 101 })).id, first.lead.id);
    assert.equal((await leads.purgeLeadsForActor({ actorId: 101 })).deletedCount, 1);
    assert.equal((await leads.listLeadsForActor({ actorId: 101 })).length, 0);
  });

  await t.test('editorial-queue: actor authorization, explicit publish boundary, race & failure recovery', async () => {
    activeHarness.clearApiCalls();

    await editorial.setActorRole({ actorId: 'writer-1', role: 'contributor', active: true });
    await editorial.setActorRole({ actorId: 'editor-1', role: 'editor', active: true });
    await editorial.setActorRole({ actorId: 'pub-1', role: 'publisher', active: true });
    await editorial.setActorRole({ actorId: 'pub-2', role: 'publisher', active: true });

    // Unknown actor cannot submit
    await assert.rejects(
      editorial.submitDraft({ channelKey: 'creator-news', authorId: 'stranger', title: 'Hi', body: 'Body' }),
      { code: 'UNAUTHORIZED_ACTOR' }
    );

    const draft = await editorial.submitDraft({
      channelKey: 'creator-news',
      authorId: 'writer-1',
      title: 'Friday Drop',
      body: 'Limited batch opens at 18:00 UTC.',
    });
    assert.equal(draft.status, 'pending_review');
    assert.equal(activeHarness.getApiCalls().length, 0);

    // Publisher cannot review; contributor cannot publish
    await assert.rejects(
      editorial.reviewItem({ itemId: draft.id, reviewerId: 'pub-1', decision: 'approved' }),
      { code: 'UNAUTHORIZED_ACTOR' }
    );

    // Self-approval blocked even for an editor
    await editorial.setActorRole({ actorId: 'ed-author', role: 'editor', active: true });
    const selfDraft = await editorial.submitDraft({
      channelKey: 'creator-news',
      authorId: 'ed-author',
      title: 'Self Post',
      body: 'Wait for peer review.',
    });
    await assert.rejects(
      editorial.reviewItem({ itemId: selfDraft.id, reviewerId: 'ed-author', decision: 'approved' }),
      { code: 'SELF_APPROVAL_FORBIDDEN' }
    );

    // Unapproved draft cannot be published
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: 'pub-1', targetChatId: '@creator_chan' }),
      { code: 'INVALID_STATE' }
    );

    // Approval does NOT auto-publish
    const approved = await editorial.reviewItem({
      itemId: draft.id,
      reviewerId: 'editor-1',
      decision: 'approved',
      note: 'Looks solid',
    });
    assert.equal(approved.status, 'approved');
    assert.equal(activeHarness.getApiCalls().length, 0);

    // Bot API failure rolls back claim from 'publishing' -> 'approved' so retry works
    activeHarness.failNextSendWith(new activeHarness.BotApiError('Too Many Requests: retry after 5', 429));
    await assert.rejects(
      editorial.publishItem({ itemId: draft.id, publisherId: 'pub-1', targetChatId: '@creator_chan' }),
      { error_code: 429 }
    );
    const afterFail = (await editorial.listQueue({ channelKey: 'creator-news', status: 'approved' }))[0];
    assert.equal(afterFail.id, draft.id);
    assert.match(afterFail.lastPublishError, /Too Many Requests/);

    // Concurrent double-publish race: only one Bot API sendMessage executes
    activeHarness.clearApiCalls();
    activeHarness.delayNextSend(25);
    const [p1, p2] = await Promise.allSettled([
      editorial.publishItem({ itemId: draft.id, publisherId: 'pub-1', targetChatId: '@creator_chan' }),
      editorial.publishItem({ itemId: draft.id, publisherId: 'pub-2', targetChatId: '@creator_chan' }),
    ]);
    assert.equal(activeHarness.getApiCalls().length, 1);
    assert.equal(p1.status, 'fulfilled');
    assert.equal(p1.value.published, true);
    assert.equal(p2.status, 'rejected');
    assert.equal(p2.reason.code, 'PUBLISH_IN_PROGRESS');

    // Replay after publish returns alreadyPublished: true without calling Bot API again
    const replayPub = await editorial.publishItem({
      itemId: draft.id,
      publisherId: 'pub-2',
      targetChatId: '@creator_chan',
    });
    assert.equal(replayPub.published, false);
    assert.equal(replayPub.alreadyPublished, true);
    assert.equal(activeHarness.getApiCalls().length, 1);

    // Deactivating an actor revokes their ability to submit or publish
    await editorial.setActorRole({ actorId: 'writer-1', role: 'contributor', active: false });
    await assert.rejects(
      editorial.submitDraft({ channelKey: 'creator-news', authorId: 'writer-1', title: 'Revoked', body: 'No' }),
      { code: 'UNAUTHORIZED_ACTOR' }
    );
  });

  await t.test('subscriber-preferences: explicit opt-in, bounded batches, immediate opt-out', async () => {
    for (let i = 1; i <= 5; i += 1) {
      await prefs.setPreference({ userId: 2000 + i, topic: 'drops', optedIn: true, nowUtcMs: 1000 + i });
    }
    await prefs.setPreference({ userId: 2003, topic: 'drops', optedIn: false, nowUtcMs: 2000 });

    // Unbounded batch rejected
    await assert.rejects(
      prefs.getOptedInBatch({ topic: 'drops', limit: prefs.MAX_BATCH_SIZE + 1 }),
      { code: 'BATCH_LIMIT_EXCEEDED' }
    );

    const page1 = await prefs.getOptedInBatch({ topic: 'drops', afterId: 0, limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(
      page1.items.map((x) => x.userId),
      ['2001', '2002']
    );

    const page2 = await prefs.getOptedInBatch({ topic: 'drops', afterId: page1.nextCursor, limit: 2 });
    assert.equal(page2.items.length, 2);
    assert.equal(page2.hasMore, false);
    assert.deepEqual(
      page2.items.map((x) => x.userId),
      ['2004', '2005']
    );

    // Mini App endpoint scopes mutations to authenticated user and rejects unauthenticated ctx
    await assert.rejects(
      prefsEp({ action: 'list' }, {}),
      { name: 'EndpointError', parameters: { code: 'UNAUTHORIZED' } }
    );
    await prefsEp({ action: 'set', topic: 'restock', optedIn: true }, { initData: { user: { id: 2001 } } });
    const withdrawn = await prefsEp({ action: 'withdraw_all' }, { initData: { user: { id: 2001 } } });
    assert.equal(withdrawn.updatedCount, 2);
    const listAfter = await prefsEp({ action: 'list' }, { initData: { user: { id: 2001 } } });
    assert.equal(listAfter.preferences.every((p) => p.optedIn === false), true);
  });

  await t.test('referral-attribution: immutable first touch, self-referral & concurrent race protection', async () => {
    await referrals.registerReferralCode({ code: 'alice10', ownerUserId: 'alice', campaignKey: 'launch' });
    await referrals.registerReferralCode({ code: 'bob20', ownerUserId: 'bob', campaignKey: 'launch' });

    // Code takeover rejected
    await assert.rejects(
      referrals.registerReferralCode({ code: 'alice10', ownerUserId: 'mallory', campaignKey: 'launch' }),
      { code: 'CODE_TAKEN' }
    );

    // Self-referral rejected
    await assert.rejects(
      referrals.attributeFirstTouch({ referredUserId: 'alice', code: 'alice10' }),
      { code: 'SELF_REFERRAL_FORBIDDEN' }
    );

    // Concurrent race between two different codes for the same referred user
    const [r1, r2] = await Promise.all([
      referrals.attributeFirstTouch({ referredUserId: 'newbie-1', code: 'alice10', nowUtcMs: 5000 }),
      referrals.attributeFirstTouch({ referredUserId: 'newbie-1', code: 'bob20', nowUtcMs: 5001 }),
    ]);
    assert.equal(Number(r1.attributed) + Number(r2.attributed), 1);
    assert.equal(r1.attribution.referrerUserId, r2.attribution.referrerUserId);
    assert.equal(r1.attribution.code, r2.attribution.code);

    // Subsequent attempt with another code never mutates first touch
    const later = await referrals.attributeFirstTouch({ referredUserId: 'newbie-1', code: 'bob20', nowUtcMs: 9000 });
    assert.equal(later.attributed, false);
    assert.equal(later.firstTouchImmutable, true);
    assert.equal(later.attribution.code, r1.attribution.code);

    // Deactivation only by owner
    await assert.rejects(
      referrals.deactivateReferralCode({ code: 'bob20', ownerUserId: 'alice' }),
      { code: 'FORBIDDEN' }
    );
    await referrals.deactivateReferralCode({ code: 'bob20', ownerUserId: 'bob' });
    await assert.rejects(
      referrals.attributeFirstTouch({ referredUserId: 'newbie-2', code: 'bob20' }),
      { code: 'CODE_INACTIVE' }
    );

    const winnerReferrer = r1.attribution.referrerUserId;
    const stats = await referrals.getReferrerStats({ referrerUserId: winnerReferrer });
    assert.equal(stats.totalAttributed, 1);
    assert.equal(stats.byCode[0].count, 1);
  });

  await t.test('game-leaderboard: authoritative ingestion boundary, replay, tie-break & read-only endpoint', async () => {
    // Browser/client authority sources are rejected
    for (const badAuth of ['client', 'browser', 'mini_app', 'webapp']) {
      await assert.rejects(
        leaderboard.recordVerifiedScore({
          boardKey: 'season-1',
          playerId: 11,
          displayLabel: 'Hacker',
          score: 999999,
          eventId: `cheat-${badAuth}`,
          authoritySource: badAuth,
        }),
        { code: 'UNTRUSTED_AUTHORITY' }
      );
    }

    // Trusted allowlist check
    await assert.rejects(
      leaderboard.recordVerifiedScore({
        boardKey: 'season-1',
        playerId: 11,
        displayLabel: 'Unofficial',
        score: 500,
        eventId: 'ev-bad-auth',
        authoritySource: 'custom_worker',
        trustedAuthorities: ['server_match_judge'],
      }),
      { code: 'UNTRUSTED_AUTHORITY' }
    );

    // Authoritative ingestion + replay + conflicting replay
    const first = await leaderboard.recordVerifiedScore({
      boardKey: 'season-1',
      playerId: 11,
      displayLabel: 'PlayerOne',
      score: 1200,
      eventId: 'match-1',
      authoritySource: 'server_match_judge',
      trustedAuthorities: ['server_match_judge'],
      nowUtcMs: 10000,
    });
    assert.equal(first.accepted, true);
    assert.equal(first.entry.bestScore, 1200);

    const replay = await leaderboard.recordVerifiedScore({
      boardKey: 'season-1',
      playerId: 11,
      displayLabel: 'PlayerOne',
      score: 1200,
      eventId: 'match-1',
      authoritySource: 'server_match_judge',
      nowUtcMs: 10005,
    });
    assert.equal(replay.accepted, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.entry.attempts, 1);

    await assert.rejects(
      leaderboard.recordVerifiedScore({
        boardKey: 'season-1',
        playerId: 11,
        displayLabel: 'PlayerOne',
        score: 9999,
        eventId: 'match-1',
        authoritySource: 'server_match_judge',
      }),
      { code: 'EVENT_REPLAY_CONFLICT' }
    );

    // Concurrent score updates for player 11 keep max bestScore and accurate attempts
    await Promise.all([
      leaderboard.recordVerifiedScore({
        boardKey: 'season-1',
        playerId: 11,
        displayLabel: 'PlayerOne',
        score: 800,
        eventId: 'match-2',
        authoritySource: 'server_match_judge',
        nowUtcMs: 11000,
      }),
      leaderboard.recordVerifiedScore({
        boardKey: 'season-1',
        playerId: 11,
        displayLabel: 'PlayerOne',
        score: 1500,
        eventId: 'match-3',
        authoritySource: 'server_match_judge',
        nowUtcMs: 12000,
      }),
    ]);

    // Player 22 ties bestScore 1500 at a later timestamp -> ranks below Player 11
    await leaderboard.recordVerifiedScore({
      boardKey: 'season-1',
      playerId: 22,
      displayLabel: 'PlayerTwo',
      score: 1500,
      eventId: 'match-4',
      authoritySource: 'server_match_judge',
      nowUtcMs: 13000,
    });

    const board = await leaderboardEp({ boardKey: 'season-1', limit: 10 }, { initData: { user: { id: 22 } } });
    assert.equal(board.standings.length, 2);
    assert.equal(board.standings[0].playerId, '11');
    assert.equal(board.standings[0].attempts, 3);
    assert.equal(board.standings[1].playerId, '22');
    assert.equal(board.viewer.rank, 2);

    // Mini App endpoint refuses write attempts
    await assert.rejects(
      leaderboardEp({ action: 'submit', boardKey: 'season-1', score: 99999 }, { initData: { user: { id: 22 } } }),
      { name: 'EndpointError', parameters: { code: 'AUTHORITY_REQUIRED' } }
    );
  });
});
