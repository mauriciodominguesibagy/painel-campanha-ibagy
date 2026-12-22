/** Casos de uso de campanhas: combina portas de persistência e consultas de cotas. */

/** Cria os casos de uso com repositórios fornecidos pela composição da aplicação. */
export function createCampaignService({ campaignRepository, quotaRepository }) {
  return {
    createCampaign: (...args) => campaignRepository.createCampaign(...args),
    getCampaign: (...args) => campaignRepository.getCampaign(...args),
    getCampaigns: (...args) => campaignRepository.getCampaigns(...args),
    getCampaignBatchDetails: (...args) =>
      campaignRepository.getCampaignBatchDetails(...args),
    getCampaignRecipients: (...args) =>
      campaignRepository.getCampaignRecipients(...args),
    getDispatchStatusSummary: (...args) =>
      campaignRepository.getDispatchStatusSummary(...args),
    getDispatchRecipients: (...args) =>
      campaignRepository.getDispatchRecipients(...args),
    resendRejectedDispatchRecipient: (...args) =>
      campaignRepository.resendRejectedDispatchRecipient(...args),
    getDeadLetterEvents: (...args) =>
      campaignRepository.getDeadLetterEvents(...args),
    getCampaignAttachments: (...args) =>
      campaignRepository.getCampaignAttachments(...args),
    getCampaignAttachmentDetails: (...args) =>
      campaignRepository.getCampaignAttachmentDetails(...args),
    refreshCampaignStatus: (...args) =>
      campaignRepository.refreshCampaignStatus(...args),
    reconcileFinishedCampaignStatuses: (...args) =>
      campaignRepository.reconcileFinishedCampaignStatuses(...args),
    claimOutbox: (...args) => campaignRepository.claimOutbox(...args),
    markOutboxPublished: (...args) => campaignRepository.markOutboxPublished(...args),
    releaseOutboxClaim: (...args) => campaignRepository.releaseOutboxClaim(...args),
    async getDashboardQuotas(config) {
      const [quotaUsage, throttleStatuses] = await Promise.all([
        quotaRepository.getRelayQuotaUsage(config),
        quotaRepository.getSenderThrottleStatuses(config.authorizedSenders)
      ]);
      const throttleBySender = new Map(throttleStatuses);
      return {
        ...quotaUsage,
        senderBatchDelayMs: config.senderBatchDelayMs,
        senders: quotaUsage.senders.map((sender) => ({
          ...sender,
          ...throttleBySender.get(sender.email)
        }))
      };
    }
  };
}
