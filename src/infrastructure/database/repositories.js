/** Monta repositórios PostgreSQL vinculados ao pool da aplicação. */
import * as campaignOperations from './campaign-repository.js';
import * as databaseOperations from './postgres.js';
import { createPostgresWorkerRepository } from './worker-repository.js';

/** Adapta as operações SQL às portas usadas pelos casos de uso. */
export function createPostgresRepositories(pool) {
  return {
    campaigns: {
      createCampaign: (...args) => campaignOperations.createCampaign(pool, ...args),
      claimOutbox: (...args) => campaignOperations.claimOutbox(pool, ...args),
      markOutboxPublished: (...args) =>
        campaignOperations.markOutboxPublished(pool, ...args),
      releaseOutboxClaim: (...args) =>
        campaignOperations.releaseOutboxClaim(pool, ...args),
      getCampaigns: (...args) => campaignOperations.getCampaigns(pool, ...args),
      getCampaign: (...args) => campaignOperations.getCampaign(pool, ...args),
      refreshCampaignStatus: (...args) =>
        campaignOperations.refreshCampaignStatus(pool, ...args),
      reconcileFinishedCampaignStatuses: (...args) =>
        campaignOperations.reconcileFinishedCampaignStatuses(pool, ...args),
      getCampaignBatchDetails: (...args) =>
        campaignOperations.getCampaignBatchDetails(pool, ...args),
      getCampaignRecipients: (...args) =>
        campaignOperations.getCampaignRecipients(pool, ...args),
      getDispatchStatusSummary: (...args) =>
        campaignOperations.getDispatchStatusSummary(pool, ...args),
      getDispatchRecipients: (...args) =>
        campaignOperations.getDispatchRecipients(pool, ...args),
      resendRejectedDispatchRecipient: (...args) =>
        campaignOperations.resendRejectedDispatchRecipient(pool, ...args),
      getDeadLetterEvents: (...args) =>
        campaignOperations.getDeadLetterEvents(pool, ...args),
      getCampaignAttachments: (...args) =>
        campaignOperations.getCampaignAttachments(pool, ...args),
      getCampaignAttachmentDetails: (...args) =>
        campaignOperations.getCampaignAttachmentDetails(pool, ...args)
    },
    quotas: {
      getRelayQuotaUsage: (config) => databaseOperations.getRelayQuotaUsage(pool, config),
      getSenderThrottleStatuses: (senderEmails) =>
        databaseOperations.getSenderThrottleStatuses(pool, senderEmails),
      reserveDatabaseQuota: (request) =>
        databaseOperations.reserveDatabaseQuota(pool, request)
    },
    senderSchedules: {
      acquireSenderSlot: (...args) => databaseOperations.acquireSenderSlot(pool, ...args),
      releaseSenderSlot: (...args) => databaseOperations.releaseSenderSlot(pool, ...args)
    },
    worker: createPostgresWorkerRepository(pool)
  };
}
