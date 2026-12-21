/** Orquestra o processamento de lotes por meio de portas injetadas. */
import { randomUUID } from 'node:crypto';
import {
  appendGmailSignature,
  classifyDeliveryResults,
  isTransientSmtpError
} from '../domain/delivery.js';

/**
 * Cria os casos de uso do worker. As dependências são contratos fornecidos
 * pela composição da aplicação, não implementações de infraestrutura.
 */
export function createCampaignBatchProcessor({
  config,
  campaigns,
  workerRepository,
  getGmailSignature,
  transport,
  sendEmail,
  messaging,
  logger,
  acquireSenderSlot,
  releaseSenderSlot,
  reserveDatabaseQuota
}) {
  const inFlight = new Set();
  const withConcurrencyLimit = createConcurrencyLimiter(config.workerConcurrency);
  /** Agenda mensagem nova sob limite de concorrência e recupera falhas não tratadas. */
  function consumeMessage(message, legacyQueue = false) {
    if (!message) {
      return;
    }
    let task;
    task = withConcurrencyLimit(() =>
      legacyQueue ? forwardLegacyMessage(message) : processMessage(message)
    )
      .catch(async (error) => {
        logger.error(JSON.stringify({
          level: 'error',
          event: 'campaign_batch_unhandled_error',
          code: error.code || 'WORKER_ERROR'
        }));
        try {
          if (typeof message.batchId === 'string') {
            const campaignId = await workerRepository.resetProcessingBatch(message.batchId);
            if (campaignId) {
              await campaigns.refreshCampaignStatus(campaignId);
            }
          }
        } catch {
          // O broker manterá a mensagem se não for possível reagendá-la com segurança.
        }
        try {
          message.nack();
        } catch {
          // O broker recoloca na fila as mensagens não confirmadas quando o canal é fechado.
        }
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  }

  /** Limita tarefas simultâneas e transfere cada vaga para o próximo trabalho em espera. */
  function createConcurrencyLimiter(limit) {
    let active = 0;
    const waiting = [];
    return async function run(task) {
      if (active >= limit) {
        await new Promise((resolve) => waiting.push(resolve));
      } else {
        active += 1;
      }
      try {
        return await task();
      } finally {
        const resume = waiting.shift();
        if (resume) {
          resume();
        } else {
          active -= 1;
        }
      }
    };
  }

  /** Migra mensagens da fila antiga para a fila específica do remetente autorizado. */
  async function forwardLegacyMessage(message) {
    if (typeof message.batchId !== 'string') {
      await moveToDeadLetter(message, 'INVALID_JOB');
      return;
    }

    const senderEmail = await workerRepository.getBatchSenderEmail(message.batchId);
    if (!senderEmail || !config.authorizedSenders.includes(senderEmail)) {
      await failUnauthorizedBatch(message.batchId);
      await moveToDeadLetter(message, 'SENDER_NO_LONGER_AUTHORIZED');
      return;
    }
    await message.forwardToSender(senderEmail);
    message.ack();
  }

  /** Marca como falha os lotes de remetentes que foram removidos da allowlist. */
  async function failUnauthorizedBatch(batchId) {
    const campaignId = await workerRepository.failUnauthorizedBatch(batchId);
    if (campaignId) {
      await campaigns.refreshCampaignStatus(campaignId);
    }
  }

  /** Reivindica um lote, verifica assinatura/cotas e envia apenas destinatários pendentes. */
  async function processMessage(message) {
    if (typeof message.batchId !== 'string') {
      await moveToDeadLetter(message, 'INVALID_JOB');
      return;
    }

    const batch = await workerRepository.claimBatch(message.batchId);
    if (!batch) {
      message.ack();
      return;
    }
    if (batch.busy) {
      await scheduleRetry(message, config.retryDelayMs, batch.sender_email);
      return;
    }
    if (batch.terminal) {
      message.ack();
      return;
    }
    await campaigns.refreshCampaignStatus(batch.campaign_id);

    const recipients = await workerRepository.getPendingRecipients(batch.id);
    if (recipients.length === 0) {
      await workerRepository.setBatchStatus(batch.id, 'accepted');
      await campaigns.refreshCampaignStatus(batch.campaign_id);
      message.ack();
      return;
    }

    const attemptId = randomUUID();
    const senderSlot = await acquireSenderSlot(
      batch.sender_email,
      attemptId,
      config
    );
    if (!senderSlot.acquired) {
      await workerRepository.setBatchStatus(batch.id, 'queued');
      await campaigns.refreshCampaignStatus(batch.campaign_id);
      await scheduleRetry(
        message,
        senderSlot.retryAfterSeconds * 1000,
        batch.sender_email
      );
      return;
    }

    try {
      let signatureHtml;
      try {
        signatureHtml = await getGmailSignature(batch.sender_email);
      } catch (error) {
        await handleGmailSignatureFailure(batch, message, error);
        return;
      }

      const quota = await reserveDatabaseQuota({
        attemptId,
        senderEmail: batch.sender_email,
        recipientCount: recipients.length,
        config
      });
      if (!quota.allowed) {
        await workerRepository.setBatchStatus(batch.id, 'queued');
        await campaigns.refreshCampaignStatus(batch.campaign_id);
        await scheduleRetry(message, quota.retryAfterSeconds * 1000, batch.sender_email);
        return;
      }
      const attempt = await workerRepository.incrementBatchAttempt(batch.id);

      const storedAttachments = await campaigns.getCampaignAttachments(batch.campaign_id);
      const attachments = storedAttachments.map((attachment) => ({
        fileName: attachment.file_name,
        contentType: attachment.content_type,
        content: attachment.content,
        contentId: attachment.content_id || undefined
      }));
      let info;
      try {
        info = await sendEmail(transport, {
          senderEmail: batch.sender_email,
          recipients,
          subject: batch.subject,
          text: batch.text_body,
          html: appendGmailSignature(batch.html_body, signatureHtml),
          attachments
        });
      } catch (error) {
        await handleSmtpFailure(batch, message, recipients, error, attempt);
        return;
      }
      const result = await recordSendResult(batch, recipients, info, attempt);
      if (result.retryRecipients.length > 0) {
        await scheduleRetry(message, config.retryDelayMs, batch.sender_email);
      } else {
        message.ack();
      }
    } finally {
      await releaseSenderSlot(batch.sender_email, attemptId);
    }
  }

  /** Registra retries transitórios ou falha terminal quando a assinatura Gmail não é legível. */
  async function handleGmailSignatureFailure(batch, message, error) {
    const knownCode = /^GMAIL_(SEND_AS_ALIAS_NOT_FOUND|SIGNATURE_NOT_CONFIGURED|API_\d+)$/
      .test(error.code || '');
    const errorCode = knownCode ? error.code : 'GMAIL_SIGNATURE_UNAVAILABLE';
    const attempts = await workerRepository.recordSignatureFailure(batch.id, errorCode)
      || config.maxAttempts;
    if (error.retryable && attempts < config.maxAttempts) {
      await campaigns.refreshCampaignStatus(batch.campaign_id);
      await scheduleRetry(message, config.retryDelayMs, batch.sender_email);
      logger.warn(JSON.stringify({
        level: 'warn',
        event: 'gmail_signature_retry_scheduled',
        campaignId: batch.campaign_id,
        batchId: batch.id,
        attempt: attempts,
        code: errorCode
      }));
      return;
    }

    await workerRepository.rejectQueuedRecipients(batch.id, errorCode);
    await workerRepository.setBatchStatusWithError(batch.id, 'failed', errorCode);
    await campaigns.refreshCampaignStatus(batch.campaign_id);
    logger.error(JSON.stringify({
      level: 'error',
      event: 'gmail_signature_lookup_failed',
      campaignId: batch.campaign_id,
      batchId: batch.id,
      code: errorCode
    }));
    message.ack();
  }

  /** Persiste resultados SMTP por destinatário e recalcula o estado da campanha. */
  async function recordSendResult(batch, recipients, info, attempt) {
    const {
      acceptedRecipients,
      retryRecipients,
      rejectedRecipients
    } = classifyDeliveryResults(recipients, info, attempt, config.maxAttempts);
    const batchStatus = retryRecipients.length > 0
      ? 'queued'
      : rejectedRecipients.length === 0
        ? 'accepted'
        : acceptedRecipients.length > 0 ? 'partial' : 'failed';

    await workerRepository.recordDeliveryResults({
      batchId: batch.id,
      batchStatus,
      acceptedRecipients,
      rejectedRecipients,
      errorCode: retryRecipients.length || rejectedRecipients.length
        ? 'SMTP_RECIPIENT_REJECTED'
        : null
    });

    await campaigns.refreshCampaignStatus(batch.campaign_id);
    logger.info(JSON.stringify({
      level: rejectedRecipients.length || retryRecipients.length ? 'warn' : 'info',
      event: 'campaign_batch_processed',
      campaignId: batch.campaign_id,
      batchId: batch.id,
      acceptedRecipients: acceptedRecipients.length,
      rejectedRecipients: rejectedRecipients.length,
      retryRecipients: retryRecipients.length
    }));
    return { retryRecipients };
  }

  /** Reenfileira erro SMTP transitório ou registra falha após esgotar as tentativas. */
  async function handleSmtpFailure(batch, message, recipients, error, attempt) {
    const errorCode = String(error.code || 'SMTP_SEND_FAILED').slice(0, 100);
    if (isTransientSmtpError(error) && attempt < config.maxAttempts) {
      await workerRepository.setBatchStatusWithError(batch.id, 'queued', errorCode);
      await campaigns.refreshCampaignStatus(batch.campaign_id);
      await scheduleRetry(message, config.retryDelayMs, batch.sender_email);
      logger.warn(JSON.stringify({
        level: 'warn',
        event: 'campaign_batch_retry_scheduled',
        campaignId: batch.campaign_id,
        batchId: batch.id,
        attempt,
        code: errorCode
      }));
      return;
    }

    await workerRepository.rejectQueuedRecipients(batch.id, errorCode);
    await workerRepository.setBatchStatusWithError(batch.id, 'failed', errorCode);
    await campaigns.refreshCampaignStatus(batch.campaign_id);
    message.ack();
    logger.error(JSON.stringify({
      level: 'error',
      event: 'campaign_batch_failed',
      campaignId: batch.campaign_id,
      batchId: batch.id,
      attempt,
      recipients: recipients.length,
      code: errorCode
    }));
  }

  /** Publica em fila TTL do remetente e confirma a mensagem original após confirmação. */
  async function scheduleRetry(message, delayMs, senderEmail) {
    try {
      await message.scheduleRetry(delayMs, senderEmail);
      message.ack();
    } catch (error) {
      logger.error(JSON.stringify({
        level: 'error',
        event: 'campaign_retry_publish_failed',
        code: error.code || 'RABBITMQ_ERROR'
      }));
      message.nack();
    }
  }

  /** Encaminha mensagem inválida/não autorizada à dead-letter antes de confirmar origem. */
  async function moveToDeadLetter(message, errorCode) {
    try {
      await message.moveToDeadLetter(errorCode);
      message.ack();
    } catch (error) {
      logger.error(JSON.stringify({
        level: 'error',
        event: 'campaign_dead_letter_publish_failed',
        code: error.code || 'RABBITMQ_ERROR'
      }));
      message.nack();
    }
  }

  return {
    consumeMessage,
    waitForIdle: () => Promise.allSettled(inFlight)
  };
}
