// Testa os casos de uso usando adaptadores falsos, sem subir serviços externos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCampaignService } from '../src/application/campaign-service.js';
import { createCampaignBatchProcessor } from '../src/application/worker-service.js';

test('combines quota usage with per-sender scheduling in the dashboard use case', async () => {
  const service = createCampaignService({
    campaignRepository: {},
    quotaRepository: {
      async getRelayQuotaUsage() {
        return {
          organization: { recipients10mUsed: 20 },
          senders: [{ email: 'team@example.com', recipients24hUsed: 4 }]
        };
      },
      async getSenderThrottleStatuses() {
        return [['team@example.com', { isSending: true, delayRemainingSeconds: 2 }]];
      }
    }
  });

  const result = await service.getDashboardQuotas({
    authorizedSenders: ['team@example.com'],
    senderBatchDelayMs: 5000
  });

  assert.equal(result.senderBatchDelayMs, 5000);
  assert.deepEqual(result.senders[0], {
    email: 'team@example.com',
    recipients24hUsed: 4,
    isSending: true,
    delayRemainingSeconds: 2
  });
});

test('routes invalid batch jobs through the injected dead-letter port', async () => {
  const actions = [];
  const processor = createCampaignBatchProcessor({
    config: { workerConcurrency: 1 },
    campaigns: {},
    workerRepository: {},
    getGmailSignature: async () => null,
    transport: {},
    sendEmail: async () => {},
    messaging: {},
    logger: { error() {}, warn() {}, info() {} },
    acquireSenderSlot: async () => {},
    releaseSenderSlot: async () => {},
    reserveDatabaseQuota: async () => {}
  });

  processor.consumeMessage({
    batchId: null,
    async moveToDeadLetter(code) {
      actions.push(`dead-letter:${code}`);
    },
    ack() {
      actions.push('ack');
    },
    nack() {
      actions.push('nack');
    }
  });
  await processor.waitForIdle();

  assert.deepEqual(actions, ['dead-letter:INVALID_JOB', 'ack']);
});
