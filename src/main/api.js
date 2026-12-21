/** Inicializa API, PostgreSQL, RabbitMQ e tarefas periódicas de publicação/limpeza. */
import { createServer } from 'node:http';
import { createCampaignService } from '../application/campaign-service.js';
import { createEmailApp } from '../interfaces/http/app.js';
import { loadConfig } from '../infrastructure/config.js';
import {
  createDatabasePool,
  initializeDatabase,
  pruneExpiredQuotaEvents,
  pruneExpiredRateLimits
} from '../infrastructure/database/postgres.js';
import { createPostgresRepositories } from '../infrastructure/database/repositories.js';
import { createGoogleAuth } from '../infrastructure/google/auth.js';
import { createRateLimitMiddleware } from '../infrastructure/http/rate-limit.js';
import {
  createQueuePublisher,
  senderQueueName
} from '../infrastructure/messaging/rabbitmq.js';

const config = loadConfig();
const database = createDatabasePool(config.databaseUrl);
await initializeDatabase(database);
await Promise.all([
  pruneExpiredQuotaEvents(database),
  pruneExpiredRateLimits(database)
]);

const publisher = await createQueuePublisher(config, () => {
  console.error(JSON.stringify({ level: 'error', event: 'rabbitmq_connection_lost' }));
  process.exit(1);
});
const repositories = createPostgresRepositories(database);
const campaignService = createCampaignService({
  campaignRepository: repositories.campaigns,
  quotaRepository: repositories.quotas
});
const app = createEmailApp({
  config,
  campaignService,
  googleAuth: createGoogleAuth(config),
  rateLimitMiddleware: createRateLimitMiddleware(database, config),
  getDeadLetterQueueStats: () => publisher.getQueueStats(config.deadQueue),
  checkReadiness: async () => {
    await database.query('SELECT 1');
    return publisher.isReady;
  }
});
const server = createServer(app);

let publishingOutbox = false;
// Publica itens já persistidos na outbox para que uma queda não perca campanhas.
const outboxTimer = setInterval(async () => {
  if (publishingOutbox || !publisher.isReady) {
    return;
  }
  publishingOutbox = true;
  try {
    const records = await campaignService.claimOutbox();
    for (const record of records) {
      try {
        const queueName = config.authorizedSenders.includes(record.sender_email)
          ? senderQueueName(record.sender_email, config)
          : config.emailQueue;
        await publisher.publish(queueName, {
          batchId: record.batch_id
        }, {
          messageId: record.batch_id
        });
        await campaignService.markOutboxPublished(record.id);
      } catch (error) {
        await campaignService.releaseOutboxClaim(record.id);
        console.error(JSON.stringify({
          level: 'error',
          event: 'campaign_batch_publish_failed',
          batchId: record.batch_id,
          code: error.code || 'RABBITMQ_ERROR'
        }));
      }
    }
  } catch (error) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'campaign_outbox_poll_failed',
      code: error.code || 'DATABASE_ERROR'
    }));
  } finally {
    publishingOutbox = false;
  }
}, 500);
outboxTimer.unref();
// Remove contadores temporários e eventos de quota fora das janelas consultadas.
const quotaCleanupTimer = setInterval(() => {
  Promise.all([
    pruneExpiredQuotaEvents(database),
    pruneExpiredRateLimits(database)
  ]).catch((error) => {
    console.error(JSON.stringify({
      level: 'error',
      event: 'database_cleanup_failed',
      code: error.code || 'DATABASE_ERROR'
    }));
  });
}, 60 * 60 * 1000);
quotaCleanupTimer.unref();

server.listen(config.port, () => {
  console.log(JSON.stringify({
    level: 'info',
    event: 'campaign_dashboard_listening',
    port: config.port,
    environment: config.environment
  }));
});

/** Fecha HTTP, broker e pool após parar os timers; encerra com erro se travar. */
async function shutdown(signal) {
  console.log(JSON.stringify({ level: 'info', event: 'api_shutdown', signal }));
  clearInterval(outboxTimer);
  clearInterval(quotaCleanupTimer);
  server.close(async () => {
    await Promise.allSettled([
      publisher.close(),
      database.end()
    ]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
