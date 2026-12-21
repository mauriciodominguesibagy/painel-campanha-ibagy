import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  claimOutbox,
  createCampaign,
  markOutboxPublished,
  getCampaignRecipients,
  getDispatchStatusSummary,
  getDispatchRecipients,
  getDeadLetterEvents
} from '../src/infrastructure/database/campaign-repository.js';
import { splitRecipients } from '../src/domain/campaign.js';

test('splits recipient lists into batches no larger than the SMTP relay limit', () => {
  const recipients = Array.from({ length: 205 }, (_, index) => `user${index}@example.com`);
  const batches = splitRecipients(recipients, 100);

  assert.deepEqual(batches.map((batch) => batch.length), [100, 100, 5]);
  assert.deepEqual(batches.flat(), recipients);
});

test('returns no batches for an empty recipient list', () => {
  assert.deepEqual(splitRecipients([], 100), []);
});

test('paginates campaign recipients with a status filter and stable cursor', async () => {
  let query;
  let parameters;
  const pool = {
    async query(sql, values) {
      query = sql;
      parameters = values;
      return {
        rows: [
          { cursor: '31', email: 'one@example.com', status: 'processing', batch_number: 1 },
          { cursor: '32', email: 'two@example.com', status: 'processing', batch_number: 1 },
          { cursor: '33', email: 'three@example.com', status: 'processing', batch_number: 2 }
        ]
      };
    }
  };

  const result = await getCampaignRecipients(pool, 'campaign-id', {
    status: 'processing',
    cursor: '30',
    limit: 2
  });

  test('summarizes global recipient statuses from persisted campaign results', async () => {
    let query;
    const pool = {
      async query(sql) {
        query = sql;
        return {
          rows: [{ queued: 2, processing: 1, accepted: 30, rejected: 4 }]
        };
      }
    };

    const summary = await getDispatchStatusSummary(pool);

    assert.match(query, /accepted_by_relay/);
    assert.match(query, /b\.status = 'sending'/);
    assert.deepEqual(summary, { queued: 2, processing: 1, accepted: 30, rejected: 4 });
  });

  test('paginates global dispatch recipients and dead-letter audit events', async () => {
    const queries = [];
    const pool = {
      async query(sql, parameters) {
        queries.push({ sql, parameters });
        if (sql.includes('dead_letter_events')) {
          return {
            rows: [
              { cursor: '8', failure_code: 'INVALID_JOB' },
              { cursor: '9', failure_code: 'INVALID_JOB' }
            ]
          };
        }
        return {
          rows: [
            { cursor: '21', email: 'accepted@example.com', status: 'accepted' },
            { cursor: '22', email: 'rejected@example.com', status: 'rejected' }
          ]
        };
      }
    };

    const recipients = await getDispatchRecipients(pool, {
      status: 'all',
      cursor: '20',
      limit: 1
    });
    const deadLetters = await getDeadLetterEvents(pool, { cursor: '7', limit: 1 });

    assert.deepEqual(queries.map(({ parameters }) => parameters), [
      ['all', '20', 2],
      ['7', 2]
    ]);
    assert.deepEqual(recipients, {
      recipients: [{ cursor: '21', email: 'accepted@example.com', status: 'accepted' }],
      hasMore: true,
      nextCursor: '21'
    });
    assert.deepEqual(deadLetters, {
      events: [{ cursor: '8', failure_code: 'INVALID_JOB' }],
      hasMore: true,
      nextCursor: '8'
    });
  });

  assert.match(query, /ORDER BY id\s+LIMIT \$4/);
  assert.deepEqual(parameters, ['campaign-id', 'processing', '30', 3]);
  assert.deepEqual(result, {
    recipients: [
      { cursor: '31', email: 'one@example.com', status: 'processing', batch_number: 1 },
      { cursor: '32', email: 'two@example.com', status: 'processing', batch_number: 1 }
    ],
    hasMore: true,
    nextCursor: '32'
  });
});

test('replays the same campaign idempotently and rejects a key reused for different content', async () => {
  const campaigns = new Map();
  let insertedUrgency;
  const findCampaignById = (id) => [...campaigns.values()].find((item) => item.id === id);
  const pool = {
    async connect() {
      return {
        async query(sql, parameters = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO campaigns')) {
            const [id, , , , , , , , requestKey, requestHash] = parameters;
            insertedUrgency = parameters[7];
            if (campaigns.has(requestKey)) {
              return { rowCount: 0, rows: [] };
            }
            campaigns.set(requestKey, { id, requestHash, batchIds: [] });
            return { rowCount: 1, rows: [{ id }] };
          }
          if (sql.includes('SELECT id, request_hash')) {
            const campaign = campaigns.get(parameters[0]);
            return {
              rowCount: campaign ? 1 : 0,
              rows: campaign ? [{ id: campaign.id, request_hash: campaign.requestHash }] : []
            };
          }
          if (sql.includes('SELECT COUNT(*)::INTEGER AS count')) {
            return {
              rowCount: 1,
              rows: [{ count: findCampaignById(parameters[0]).batchIds.length }]
            };
          }
          if (sql.includes('INSERT INTO campaign_batches')) {
            const [ids, campaignIds] = parameters;
            ids.forEach((id, index) => {
              const campaign = findCampaignById(campaignIds[index]);
              campaign.batchIds.push(id);
            });
            return { rowCount: ids.length, rows: [] };
          }
          if (sql.includes('INSERT INTO campaign_outbox')) {
            return { rowCount: parameters[0].length, rows: [] };
          }
          return { rowCount: Math.floor(parameters.length / 3), rows: [] };
        },
        release() {}
      };
    }
  };
  const campaign = {
    senderEmail: 'sender@example.com',
    recipients: ['one@example.com', 'two@example.com', 'three@example.com'],
    subject: 'Subject',
    text: 'Body',
    createdBy: 'operator@example.com',
    urgency: 'urgent'
  };

  const first = await createCampaign(pool, campaign, 2, 'request-key-0001');
  const retry = await createCampaign(pool, campaign, 2, 'request-key-0001');
  assert.equal(first.id, retry.id);
  assert.equal(first.batchCount, 2);
  assert.equal(retry.duplicateRequest, true);
  assert.equal(insertedUrgency, 'urgent');

  await assert.rejects(
    createCampaign(pool, { ...campaign, subject: 'Changed' }, 2, 'request-key-0001'),
    { code: 'IDEMPOTENCY_CONFLICT' }
  );
  await assert.rejects(
    createCampaign(pool, { ...campaign, urgency: 'low' }, 2, 'request-key-0001'),
    { code: 'IDEMPOTENCY_CONFLICT' }
  );
});

test('preserves idempotent retries created before urgency was introduced', async () => {
  const campaign = {
    senderEmail: 'sender@example.com',
    recipients: ['one@example.com'],
    subject: 'Subject',
    text: 'Body',
    createdBy: 'operator@example.com'
  };
  const legacyHash = createHash('sha256')
    .update(JSON.stringify({
      senderEmail: campaign.senderEmail,
      recipients: campaign.recipients,
      subject: campaign.subject,
      text: campaign.text,
      html: '',
      createdBy: campaign.createdBy
    }))
    .digest('hex');
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO campaigns')) {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('SELECT id, request_hash')) {
            return {
              rowCount: 1,
              rows: [{ id: 'existing-campaign', request_hash: legacyHash }]
            };
          }
          if (sql.includes('SELECT COUNT(*)::INTEGER AS count')) {
            return { rowCount: 1, rows: [{ count: 1 }] };
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
        release() {}
      };
    }
  };

  const result = await createCampaign(pool, campaign, 100, 'legacy-key-0001');
  assert.equal(result.id, 'existing-campaign');
  assert.equal(result.duplicateRequest, true);
});

test('stores campaign attachments and includes their contents in idempotency checks', async () => {
  const campaigns = new Map();
  const savedAttachments = [];
  const pool = {
    async connect() {
      return {
        async query(sql, parameters = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('INSERT INTO campaigns')) {
            const [id, , , , , , , , requestKey, requestHash] = parameters;
            if (campaigns.has(requestKey)) {
              return { rowCount: 0, rows: [] };
            }
            campaigns.set(requestKey, { id, requestHash });
            return { rowCount: 1, rows: [{ id }] };
          }
          if (sql.includes('SELECT id, request_hash')) {
            const campaign = campaigns.get(parameters[0]);
            return {
              rowCount: 1,
              rows: [{ id: campaign.id, request_hash: campaign.requestHash }]
            };
          }
          if (sql.includes('SELECT COUNT(*)::INTEGER AS count')) {
            return { rowCount: 1, rows: [{ count: 1 }] };
          }
          if (sql.includes('INSERT INTO campaign_attachments')) {
            savedAttachments.push(parameters);
          }
          return { rowCount: 1, rows: [] };
        },
        release() {}
      };
    }
  };
  const attachment = {
    fileName: 'notice.txt',
    contentType: 'text/plain',
    content: Buffer.from('campaign attachment'),
    size: 19
  };
  const campaign = {
    senderEmail: 'sender@example.com',
    recipients: ['one@example.com'],
    subject: 'Subject',
    text: 'Body',
    createdBy: 'operator@example.com',
    attachments: [attachment]
  };

  const first = await createCampaign(pool, campaign, 100, 'attachment-key-001');
  const retry = await createCampaign(pool, campaign, 100, 'attachment-key-001');

  assert.equal(first.duplicateRequest, false);
  assert.equal(retry.duplicateRequest, true);
  assert.equal(savedAttachments.length, 1);
  assert.equal(savedAttachments[0][5], attachment.content);
  await assert.rejects(
    createCampaign(pool, {
      ...campaign,
      attachments: [{ ...attachment, content: Buffer.from('different attachment'), size: 21 }]
    }, 100, 'attachment-key-001'),
    { code: 'IDEMPOTENCY_CONFLICT' }
  );
});

test('claims at most one waiting batch per sender with urgency aging and in-flight blocking', async () => {
  let claimQuery;
  const record = {
    id: 'outbox-id',
    batch_id: 'batch-id',
    sender_email: 'sender@example.com'
  };
  const pool = {
    async connect() {
      return {
        async query(sql, parameters = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes('pg_advisory_xact_lock')) {
            return { rowCount: 1, rows: [] };
          }
          claimQuery = sql;
          assert.deepEqual(parameters, [25]);
          return { rowCount: 1, rows: [record] };
        },
        release() {}
      };
    }
  };

  assert.deepEqual(await claimOutbox(pool), [record]);
  assert.match(claimQuery, /FLOOR\(EXTRACT\(EPOCH FROM/);
  assert.match(claimQuery, /last_batch_served_at/);
  assert.match(claimQuery, /active_outbox\.locked_until > NOW\(\)/);
  assert.match(claimQuery, /active_batch\.status IN \('queued', 'sending'\)/);
  assert.match(claimQuery, /FOR UPDATE OF outbox SKIP LOCKED/);
  assert.match(claimQuery, /earlier\.sender_email = pending\.sender_email/);
});

test('marks publication and updates the campaign scheduling timestamp atomically', async () => {
  let query;
  const pool = {
    async query(sql, parameters) {
      query = sql;
      assert.deepEqual(parameters, ['outbox-id']);
    }
  };

  await markOutboxPublished(pool, 'outbox-id');
  assert.match(query, /WITH published AS/);
  assert.match(query, /SET last_batch_served_at = NOW\(\)/);
});
// Testa divisão de lotes, paginação, idempotência e persistência de campanhas.
