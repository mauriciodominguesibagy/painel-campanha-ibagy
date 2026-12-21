import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireSenderSlot,
  getRelayQuotaUsage,
  getSenderThrottleStatuses,
  releaseSenderSlot,
  reserveDatabaseQuota
} from '../src/infrastructure/database/postgres.js';

function createQuotaDatabase(usage, oldest = new Date(Date.now() - 9 * 60 * 1000)) {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes('AS org_10m')) {
        return { rows: [usage] };
      }
      if (sql.includes('AS oldest')) {
        return { rows: [{ oldest }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  return {
    statements,
    async connect() {
      return client;
    }
  };
}

const config = {
  orgRecipients10mLimit: 100,
  orgRecipients24hLimit: 1000,
  senderRecipients24hLimit: 100
};

test('reserves an SMTP attempt transactionally when all windows have capacity', async () => {
  const database = createQuotaDatabase({
    org_10m: 20,
    org_24h: 50,
    sender_24h: 10
  });
  const result = await reserveDatabaseQuota(database, {
    attemptId: 'attempt-1',
    senderEmail: 'sender@example.com',
    recipientCount: 40,
    config
  });

  assert.equal(result.allowed, true);
  assert.equal(result.usage.org_10m, 60);
  assert.equal(result.usage.sender_24h, 50);
  assert.equal(database.statements.some((sql) => sql.includes('pg_advisory_xact_lock')), true);
  assert.equal(database.statements.some((sql) => sql.includes('INSERT INTO relay_quota_events')), true);
});

test('delays an attempt when the organization sliding-window cap is reached', async () => {
  const database = createQuotaDatabase({
    org_10m: 90,
    org_24h: 200,
    sender_24h: 20
  });
  const result = await reserveDatabaseQuota(database, {
    attemptId: 'attempt-2',
    senderEmail: 'sender@example.com',
    recipientCount: 20,
    config
  });

  assert.equal(result.allowed, false);
  assert.ok(result.retryAfterSeconds > 0);
  assert.equal(database.statements.some((sql) => sql.includes('INSERT INTO relay_quota_events')), false);
});

test('enforces a sender daily cap even when organization limits have room', async () => {
  const database = createQuotaDatabase({
    org_10m: 20,
    org_24h: 200,
    sender_24h: 90
  });
  const result = await reserveDatabaseQuota(database, {
    attemptId: 'attempt-3',
    senderEmail: 'sender@example.com',
    recipientCount: 20,
    config
  });

  assert.equal(result.allowed, false);
  assert.ok(result.retryAfterSeconds > 0);
  assert.equal(database.statements.some((sql) => sql.includes('INSERT INTO relay_quota_events')), false);
});

test('returns quota, rolling-window expiry, campaign status, and recipient status for every sender', async () => {
  const nextQuotaReleaseAt = new Date('2026-12-18T16:00:00.000Z');
  const database = {
    async query(sql) {
      if (sql.includes('FROM relay_quota_events') && sql.includes('GROUP BY sender_email')) {
        return {
          rows: [{
            sender_email: 'news@example.com',
            recipients_24h: 350,
            smtp_transactions_24h: 7,
            next_quota_release_at: nextQuotaReleaseAt
          }]
        };
      }
      if (sql.includes('FROM campaigns c')) {
        return {
          rows: [{
            sender_email: 'news@example.com',
            total_campaigns: 3,
            queued_campaigns: 1,
            processing_campaigns: 1,
            completed_campaigns: 1,
            partial_campaigns: 0,
            failed_campaigns: 0,
            accepted_recipients: 120,
            rejected_recipients: 2,
            pending_recipients: 30
          }]
        };
      }
      return {
        rows: [{
          recipients_10m: 80,
          recipients_24h: 350
        }]
      };
    }
  };
  const result = await getRelayQuotaUsage(database, {
    authorizedSenders: ['news@example.com', 'alerts@example.com'],
    senderRecipients24hLimit: 1000,
    orgRecipients10mLimit: 500,
    orgRecipients24hLimit: 2000
  });

  assert.equal(result.organization.recipients10mUsed, 80);
  assert.deepEqual(result.senders[0], {
    email: 'news@example.com',
    recipients24hUsed: 350,
    recipients24hLimit: 1000,
    recipients24hRemaining: 650,
    smtpTransactions24h: 7,
    nextQuotaReleaseAt,
    campaigns24h: {
      total: 3,
      queued: 1,
      processing: 1,
      completed: 1,
      partial: 0,
      failed: 0
    },
    recipients24h: {
      accepted: 120,
      rejected: 2,
      pending: 30
    }
  });
  assert.equal(result.senders[1].recipients24hUsed, 0);
  assert.equal(result.senders[1].recipients24hRemaining, 1000);
  assert.equal(result.senders[1].nextQuotaReleaseAt, null);
  assert.equal(result.senders[1].campaigns24h.total, 0);
});

test('acquires a sender lease once and keeps the configured cooldown after release', async () => {
  let now = Date.now();
  const schedule = {
    lock_token: null,
    lock_expires_at: null,
    next_allowed_at: new Date(now - 1000)
  };
  const client = {
    async query(sql, values = []) {
      if (sql.includes('SELECT lock_token')) {
        return {
          rows: [{
            ...schedule,
            database_now: new Date(now)
          }]
        };
      }
      if (sql.includes('UPDATE sender_schedules')) {
        schedule.lock_token = values[1];
        schedule.lock_expires_at = new Date(now + values[2]);
        schedule.next_allowed_at = new Date(now + values[3]);
      }
      return { rows: [] };
    },
    release() {}
  };
  const database = {
    async connect() {
      return client;
    },
    async query(sql, values) {
      assert.match(sql, /WHERE sender_email = \$1 AND lock_token = \$2/);
      assert.equal(values[0], 'news@example.com');
      schedule.lock_token = null;
      schedule.lock_expires_at = null;
      return { rows: [] };
    }
  };
  const senderConfig = {
    senderBatchDelayMs: 5000,
    smtpTimeoutMs: 30000
  };
  const first = await acquireSenderSlot(
    database,
    'news@example.com',
    '11111111-1111-4111-8111-111111111111',
    senderConfig
  );
  assert.deepEqual(first, { acquired: true, retryAfterSeconds: 0 });

  await releaseSenderSlot(
    database,
    'news@example.com',
    '11111111-1111-4111-8111-111111111111'
  );
  const blocked = await acquireSenderSlot(
    database,
    'news@example.com',
    '22222222-2222-4222-8222-222222222222',
    senderConfig
  );
  assert.equal(blocked.acquired, false);
  assert.ok(blocked.retryAfterSeconds > 0);

  now += 5001;
  const next = await acquireSenderSlot(
    database,
    'news@example.com',
    '33333333-3333-4333-8333-333333333333',
    senderConfig
  );
  assert.deepEqual(next, { acquired: true, retryAfterSeconds: 0 });
});

test('returns sender scheduling state for configured senders', async () => {
  const database = {
    async query(sql, values) {
      assert.match(sql, /UNNEST\(\$1::TEXT\[\]\)/);
      assert.deepEqual(values, [['news@example.com', 'alerts@example.com']]);
      return {
        rows: [{
          email: 'news@example.com',
          is_sending: true,
          delay_remaining_seconds: 4
        }]
      };
    }
  };
  const result = await getSenderThrottleStatuses(
    database,
    ['news@example.com', 'alerts@example.com']
  );

  assert.deepEqual(result, [
    ['news@example.com', { isSending: true, delayRemainingSeconds: 4 }],
    ['alerts@example.com', { isSending: false, delayRemainingSeconds: 0 }]
  ]);
});
// Testa cotas, reservas de envio e coordenação de leases por remetente.
