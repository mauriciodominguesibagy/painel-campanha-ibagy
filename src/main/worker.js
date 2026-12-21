/** Ponto de composição: conecta os adaptadores ao caso de uso do worker. */
import { createCampaignBatchProcessor } from '../application/worker-service.js';
import { registerWorkerConsumers } from '../interfaces/worker/consumer.js';
import { loadConfig } from '../infrastructure/config.js';
import {
  createDatabasePool,
  initializeDatabase
} from '../infrastructure/database/postgres.js';
import { createPostgresRepositories } from '../infrastructure/database/repositories.js';
import {
  createEmailTransport,
  sendEmail
} from '../infrastructure/email/google-smtp.js';
import { createGmailSignatureProvider } from '../infrastructure/google/gmail-signatures.js';
import {
  createWorkerChannel,
  publishConfirmed,
  senderQueueName,
  senderRetryQueueName
} from '../infrastructure/messaging/rabbitmq.js';

const config = loadConfig();
const database = createDatabasePool(config.databaseUrl);
await initializeDatabase(database);
const repositories = createPostgresRepositories(database);
const transport = createEmailTransport(config);
const signatureProvider = createGmailSignatureProvider(config);
const { channel, close } = await createWorkerChannel(config, () => {
  console.error(JSON.stringify({ level: 'error', event: 'rabbitmq_connection_lost' }));
  process.exit(1);
});

await transport.verify();
console.log(JSON.stringify({
  level: 'info',
  event: 'campaign_worker_started',
  concurrency: config.workerConcurrency
}));

const messaging = {
  forwardToSender(message, senderEmail) {
    return publishConfirmed(
      channel,
      senderQueueName(senderEmail, config),
      message.content,
      { messageId: message.properties.messageId }
    );
  },
  scheduleRetry(message, delayMs, senderEmail) {
    return publishConfirmed(
      channel,
      senderRetryQueueName(senderEmail, config),
      message.content,
      {
        messageId: message.properties.messageId,
        expiration: String(Math.max(delayMs, 1000))
      }
    );
  },
  moveToDeadLetter(message, errorCode) {
    return publishConfirmed(channel, config.deadQueue, message.content, {
      messageId: message.properties.messageId,
      headers: { 'x-failure-code': errorCode }
    });
  }
};

const processor = createCampaignBatchProcessor({
  config,
  campaigns: repositories.campaigns,
  workerRepository: repositories.worker,
  getGmailSignature: (senderEmail) => signatureProvider(senderEmail),
  transport,
  sendEmail,
  messaging,
  logger: console,
  acquireSenderSlot: repositories.senderSchedules.acquireSenderSlot,
  releaseSenderSlot: repositories.senderSchedules.releaseSenderSlot,
  reserveDatabaseQuota: repositories.quotas.reserveDatabaseQuota
});
const consumerTags = await registerWorkerConsumers({
  channel,
  config,
  processor,
  senderQueueName,
  messaging
});

/** Para os consumidores e fecha as conexões após concluir os trabalhos ativos. */
async function shutdown(signal) {
  console.log(JSON.stringify({ level: 'info', event: 'worker_shutdown', signal }));
  await Promise.allSettled(consumerTags.map((consumerTag) => channel.cancel(consumerTag)));
  await processor.waitForIdle();
  await Promise.allSettled([close(), database.end(), transport.close()]);
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
