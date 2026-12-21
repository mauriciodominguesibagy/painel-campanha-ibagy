import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresWorkerRepository } from '../src/infrastructure/database/worker-repository.js';

test('records dead-letter events idempotently and marks broker publication', async () => {
  const queries = [];
  const pool = {
    async query(sql, parameters) {
      queries.push({ sql, parameters });
      return { rows: [] };
    }
  };
  const repository = createPostgresWorkerRepository(pool);
  await repository.recordDeadLetterEvent({
    eventKey: 'fingerprint',
    messageId: 'batch-message',
    batchId: '00000000-0000-4000-8000-000000000001',
    failureCode: 'INVALID_JOB'
  });
  await repository.markDeadLetterPublished('fingerprint');

  assert.match(queries[0].sql, /ON CONFLICT \(event_key\) DO NOTHING/);
  assert.deepEqual(queries[0].parameters, [
    'fingerprint',
    'batch-message',
    '00000000-0000-4000-8000-000000000001',
    'INVALID_JOB'
  ]);
  assert.match(queries[1].sql, /queue_status = 'published'/);
  assert.deepEqual(queries[1].parameters, ['fingerprint']);
});

test('resets campaign aging when a queued batch starts processing', async () => {
  const statements = [];
  const batch = {
    id: 'batch-id',
    campaign_id: 'campaign-id',
    status: 'queued',
    attempts: 0,
    updated_at: new Date().toISOString(),
    sender_email: 'sender@example.com',
    subject: 'Subject',
    text_body: 'Body',
    html_body: null
  };
  const pool = {
    async connect() {
      return {
        async query(sql) {
          statements.push(sql);
          if (sql.includes('SELECT b.id, b.campaign_id')) {
            return { rows: [batch] };
          }
          return { rows: [], rowCount: 1 };
        },
        release() {}
      };
    }
  };

  const result = await createPostgresWorkerRepository(pool).claimBatch('batch-id');

  assert.equal(result.id, 'batch-id');
  const campaignUpdate = statements.findIndex((sql) =>
    sql.includes('SET last_batch_served_at = NOW()')
  );
  const commit = statements.indexOf('COMMIT');
  assert.ok(campaignUpdate > -1);
  assert.ok(campaignUpdate < commit);
});
