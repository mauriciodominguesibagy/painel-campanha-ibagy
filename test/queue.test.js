import test from 'node:test';
import assert from 'node:assert/strict';
import {
  senderQueueName,
  senderRetryQueueName
} from '../src/infrastructure/messaging/rabbitmq.js';

const config = {
  emailQueue: 'campaign.batch',
  retryQueue: 'campaign.retry'
};

test('routes each sender to stable, separate RabbitMQ queues without exposing addresses', () => {
  const first = senderQueueName('News@example.com', config);
  assert.equal(first, senderQueueName('news@example.com', config));
  assert.notEqual(first, senderQueueName('alerts@example.com', config));
  assert.equal(first.includes('news@example.com'), false);
});

test('uses a sender-specific retry queue', () => {
  assert.notEqual(
    senderRetryQueueName('news@example.com', config),
    senderRetryQueueName('alerts@example.com', config)
  );
});
// Testa o roteamento de lotes e retries para as filas RabbitMQ corretas.
