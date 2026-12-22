/** Monta rotas HTTP, validações, autenticação e serving dos arquivos do dashboard. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import {
  allowedAttachmentExtensions,
  createAttachmentUploadMiddleware,
  normalizeCampaignAttachments
} from './attachments.js';
import { validateCampaignPayload } from './validation.js';
import { sanitizeCampaignHtml } from './email-content.js';

const publicDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'public'
);

/** Cria o adaptador HTTP recebendo serviços e autenticação já configurados. */
export function createEmailApp({
  config,
  campaignService,
  googleAuth,
  rateLimitMiddleware,
  checkReadiness,
  getDeadLetterQueueStats
}) {
  const app = express();
  const campaignUpload = createAttachmentUploadMiddleware(config);

  app.disable('x-powered-by');
  app.use(helmet({
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://accounts.google.com'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:', 'https://*.googleusercontent.com'],
        frameSrc: ['https://accounts.google.com'],
        connectSrc: ["'self'", 'https://accounts.google.com'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"]
      }
    }
  }));
  app.use(express.json({ limit: '6mb', strict: true }));

  // Liveness não depende dos serviços externos; indica apenas que o processo responde.
  app.get('/health/live', (req, res) => res.status(200).json({ status: 'ok' }));

  // Readiness só passa quando PostgreSQL e conexão/publicador RabbitMQ estão disponíveis.
  app.get('/health/ready', async (req, res) => {
    try {
      if (!await checkReadiness()) {
        return res.status(503).json({ status: 'unavailable' });
      }
      return res.status(200).json({ status: 'ready' });
    } catch {
      return res.status(503).json({ status: 'unavailable' });
    }
  });

  // Publica apenas valores não secretos necessários para o cliente configurar a interface.
  app.get('/api/config', (req, res) => res.json({
    googleClientId: config.googleOAuthClientId,
    workspaceDomain: config.googleWorkspaceDomain,
    batchSize: config.batchSize,
    maxRecipients: config.campaignMaxRecipients,
    attachmentMaxFiles: config.attachmentMaxFiles,
    attachmentMaxTotalMb: config.attachmentMaxTotalMb,
    attachmentExtensions: allowedAttachmentExtensions,
    gmailSignaturesEnabled: config.gmailSignaturesEnabled
  }));

  // Recebe o token GIS, aplica rate limit e devolve identidade apenas após validação Google.
  app.post(
    '/api/auth/google',
    rateLimitMiddleware,
    async (req, res) => {
      if (typeof req.body?.credential !== 'string' || req.body.credential.length > 10000) {
        return res.status(400).json({ error: 'invalid_google_credential' });
      }
      try {
        const user = await googleAuth.verifyCredential(req.body.credential);
        return res.json({ user });
      } catch {
        return res.status(401).json({ error: 'invalid_workspace_credential' });
      }
    }
  );

  const requireWorkspaceUser = googleAuth.requireWorkspaceUser;
  const requireCampaignSubmitter =
    googleAuth.requireCampaignSubmitter || requireWorkspaceUser;
  // Endpoint simples para validar que o bearer ainda identifica um operador autorizado.
  app.get('/api/me', requireWorkspaceUser, (req, res) => res.json({ user: req.user }));

  // Exibe somente os remetentes explicitamente autorizados na configuração.
  app.get('/api/senders', requireWorkspaceUser, (req, res) => {
    res.json({ senders: config.authorizedSenders });
  });

  // Combina cotas, estado de throttling e métricas das campanhas por remetente.
  app.get('/api/quotas', requireWorkspaceUser, async (req, res) => {
    try {
      return res.json(await campaignService.getDashboardQuotas(config));
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'quota_dashboard_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'quota_data_unavailable' });
    }
  });

  app.get('/api/audit/dispatches', requireWorkspaceUser, async (req, res) => {
    const status = req.query.status === undefined ? 'all' : req.query.status;
    const allowedStatuses = ['all', 'queued', 'processing', 'accepted', 'rejected'];
    if (typeof status !== 'string' || !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'invalid_recipient_status' });
    }

    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: 'invalid_page_limit' });
    }
    const recipientCursor = req.query.recipientCursor === undefined
      ? null
      : req.query.recipientCursor;
    const deadLetterCursor = req.query.deadLetterCursor === undefined
      ? null
      : req.query.deadLetterCursor;
    for (const cursor of [recipientCursor, deadLetterCursor]) {
      if (
        cursor !== null &&
        (
          typeof cursor !== 'string' ||
          !/^[1-9]\d{0,18}$/.test(cursor) ||
          BigInt(cursor) > 9223372036854775807n
        )
      ) {
        return res.status(400).json({ error: 'invalid_audit_cursor' });
      }
    }

    try {
      const [summary, recipients, deadLetters, deadLetterQueue] = await Promise.all([
        campaignService.getDispatchStatusSummary(),
        campaignService.getDispatchRecipients({
          status,
          cursor: recipientCursor,
          limit
        }),
        campaignService.getDeadLetterEvents({
          cursor: deadLetterCursor,
          limit
        }),
        getDeadLetterQueueStats()
      ]);
      return res.json({
        summary,
        recipients,
        deadLetters,
        deadLetterQueue
      });
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'dispatch_audit_read_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'dispatch_audit_unavailable' });
    }
  });

  app.post('/api/audit/dispatches/:recipientId/resend', requireWorkspaceUser, async (req, res) => {
    const { recipientId } = req.params;
    if (
      !/^[1-9]\d{0,18}$/.test(recipientId) ||
      BigInt(recipientId) > 9223372036854775807n
    ) {
      return res.status(400).json({ error: 'invalid_recipient_id' });
    }

    try {
      const result = await campaignService.resendRejectedDispatchRecipient(recipientId);
      if (result.status === 'not_found') {
        return res.status(404).json({ error: 'recipient_not_found' });
      }
      if (result.status === 'not_resendable') {
        return res.status(409).json({ error: 'recipient_not_resendable' });
      }
      if (result.status === 'publishing') {
        return res.status(409).json({ error: 'recipient_resend_in_progress' });
      }
      return res.status(202).json({
        recipientId: result.recipientId,
        campaignId: result.campaignId,
        status: 'queued'
      });
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'dispatch_recipient_resend_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'recipient_resend_unavailable' });
    }
  });

  // Lista campanhas recentes após reconciliar estados que possam ter ficado desatualizados.
  app.get('/api/campaigns', requireWorkspaceUser, async (req, res) => {
    try {
      await campaignService.reconcileFinishedCampaignStatuses();
      return res.json({ campaigns: await campaignService.getCampaigns(100) });
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'campaign_list_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'campaign_data_unavailable' });
    }
  });

  // Retorna campanha, lotes e metadados de anexos, sem devolver o conteúdo binário.
  app.get('/api/campaigns/:id', requireWorkspaceUser, async (req, res) => {
    try {
      await campaignService.reconcileFinishedCampaignStatuses();
      const campaign = await campaignService.getCampaign(req.params.id);
      if (!campaign) {
        return res.status(404).json({ error: 'campaign_not_found' });
      }
      const [batches, attachments] = await Promise.all([
        campaignService.getCampaignBatchDetails(campaign.id),
        campaignService.getCampaignAttachmentDetails(campaign.id)
      ]);
      return res.json({ campaign, batches, attachments });
    } catch (error) {
      if (error.code === '22P02') {
        return res.status(404).json({ error: 'campaign_not_found' });
      }
      console.error(JSON.stringify({
        level: 'error',
        event: 'campaign_read_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'campaign_data_unavailable' });
    }
  });

  // Expõe uma página de destinatários e estados somente a operadores autenticados.
  app.get('/api/campaigns/:id/recipients', requireWorkspaceUser, async (req, res) => {
    const status = req.query.status === undefined ? 'all' : req.query.status;
    const allowedStatuses = ['all', 'queued', 'processing', 'accepted', 'rejected'];
    if (typeof status !== 'string' || !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'invalid_recipient_status' });
    }

    const cursor = req.query.cursor === undefined ? null : req.query.cursor;
    if (
      cursor !== null &&
      (
        typeof cursor !== 'string' ||
        !/^[1-9]\d{0,18}$/.test(cursor) ||
        BigInt(cursor) > 9223372036854775807n
      )
    ) {
      return res.status(400).json({ error: 'invalid_recipient_cursor' });
    }

    try {
      const campaign = await campaignService.getCampaign(req.params.id);
      if (!campaign) {
        return res.status(404).json({ error: 'campaign_not_found' });
      }
      const page = await campaignService.getCampaignRecipients(campaign.id, {
        status,
        cursor,
        limit: 100
      });
      return res.json(page);
    } catch (error) {
      if (error.code === '22P02') {
        return res.status(404).json({ error: 'campaign_not_found' });
      }
      console.error(JSON.stringify({
        level: 'error',
        event: 'campaign_recipients_read_failed',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'campaign_data_unavailable' });
    }
  });

  // Autentica, limita, analisa multipart, valida e grava campanha antes de responder 202.
  app.post(
    '/api/campaigns',
    requireCampaignSubmitter,
    rateLimitMiddleware,
    campaignUpload,
    async (req, res) => {
      const requestKey = req.get('idempotency-key');
      if (!requestKey || !/^[A-Za-z0-9._:-]{8,128}$/.test(requestKey)) {
        return res.status(400).json({ error: 'valid_idempotency_key_required' });
      }
      const parsed = validateCampaignPayload(
        normalizeCampaignPayload(req.body),
        config.campaignMaxRecipients
      );
      if (!parsed.success) {
        return res.status(400).json({
          error: 'invalid_campaign',
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message
          }))
        });
      }

      const inlineImageCids = parsed.data.inlineImageCids || [];
      const parsedAttachments = normalizeCampaignAttachments(req.files, config, inlineImageCids);
      if (!parsedAttachments.success) {
        return res.status(400).json({ error: parsedAttachments.error });
      }

      const senderEmail = parsed.data.senderEmail.toLowerCase();
      if (!config.authorizedSenders.includes(senderEmail)) {
        return res.status(403).json({ error: 'sender_not_authorized' });
      }

      const recipients = [...new Set(
        parsed.data.recipients.map((email) => email.trim().toLowerCase())
      )];
      if (recipients.length > config.campaignMaxRecipients) {
        return res.status(400).json({ error: 'too_many_unique_recipients' });
      }

      try {
        const campaign = await campaignService.createCampaign({
          senderEmail,
          recipients,
          subject: parsed.data.subject,
          urgency: parsed.data.urgency,
          text: parsed.data.text || '',
          html: sanitizeCampaignHtml(parsed.data.html, inlineImageCids),
          createdBy: req.user.email,
          attachments: parsedAttachments.data
        }, config.batchSize, requestKey);
        return res.status(202).json({
          ...campaign,
          urgency: parsed.data.urgency,
          status: 'queued',
          recipients: recipients.length,
          attachments: parsedAttachments.data.filter((attachment) => !attachment.contentId).length,
          inlineImages: inlineImageCids.length,
          duplicatesRemoved: parsed.data.recipients.length - recipients.length
        });
      } catch (error) {
        if (error.code === 'IDEMPOTENCY_CONFLICT') {
          return res.status(409).json({ error: 'idempotency_key_reused' });
        }
        console.error(JSON.stringify({
          level: 'error',
          event: 'campaign_create_failed',
          code: error.code || 'DATABASE_ERROR'
        }));
        return res.status(503).json({ error: 'campaign_create_failed' });
      }
    }
  );

  // Serve a interface estática após as rotas explícitas da API.
  app.use(express.static(publicDirectory, { index: 'index.html', maxAge: '1h' }));

  // Converte erros conhecidos em respostas HTTP sem expor stack traces ao cliente.
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }
    if (error instanceof SyntaxError && 'body' in error) {
      return res.status(400).json({ error: 'invalid_json' });
    }
    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large' });
    }
    console.error(JSON.stringify({
      level: 'error',
      event: 'http_request_failed',
      code: error.code || 'INTERNAL_ERROR'
    }));
    return res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

/** Converte campos multipart em tipos esperados pelo schema JSON da campanha. */
function normalizeCampaignPayload(body) {
  let recipients = body?.recipients;
  if (typeof recipients === 'string') {
    try {
      const parsedRecipients = JSON.parse(recipients);
      if (Array.isArray(parsedRecipients)) {
        recipients = parsedRecipients;
      }
    } catch {
      // A validação abaixo informa dados de destinatários malformados com resposta 400.
    }
  }
  const consentConfirmed = body?.consentConfirmed === 'true' || body?.consentConfirmed === 'on'
    ? true
    : body?.consentConfirmed === 'false'
      ? false
      : body?.consentConfirmed;
  let inlineImageCids = body?.inlineImageCids;
  if (typeof inlineImageCids === 'string') {
    try {
      inlineImageCids = JSON.parse(inlineImageCids);
    } catch {
      inlineImageCids = inlineImageCids ? [inlineImageCids] : [];
    }
  }
  return { ...body, recipients, inlineImageCids, consentConfirmed };
}
