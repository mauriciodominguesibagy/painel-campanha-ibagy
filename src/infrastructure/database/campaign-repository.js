/** Persiste campanhas, destinatários, anexos e estado da outbox no PostgreSQL. */
import { createHash, randomUUID } from 'node:crypto';
import { splitRecipients } from '../../domain/campaign.js';

/** Grava campanha e lotes atomicamente; a chave de idempotência evita duplicatas. */
export async function createCampaign(pool, campaign, batchSize, requestKey) {
  const campaignId = randomUUID();
  const requestData = {
    senderEmail: campaign.senderEmail,
    recipients: campaign.recipients,
    subject: campaign.subject,
    text: campaign.text,
    html: campaign.html || '',
    createdBy: campaign.createdBy
  };
  const attachments = campaign.attachments || [];
  if (attachments.length > 0) {
    requestData.attachments = attachments.map((attachment) => ({
      fileName: attachment.fileName,
      contentType: attachment.contentType,
      contentId: attachment.contentId || null,
      contentHash: createHash('sha256').update(attachment.content).digest('hex')
    }));
  }
  const legacyRequestHash = createHash('sha256')
    .update(JSON.stringify(requestData))
    .digest('hex');
  requestData.urgency = campaign.urgency ?? 'normal';
  const requestHash = createHash('sha256').update(JSON.stringify(requestData)).digest('hex');
  const batches = splitRecipients(campaign.recipients, batchSize)
    .map((recipients, index) => ({
      id: randomUUID(),
      number: index + 1,
      recipients
    }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO campaigns
        (id, sender_email, subject, text_body, html_body, total_recipients, created_by,
         urgency, request_key, request_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (request_key) DO NOTHING
       RETURNING id`,
      [
        campaignId,
        campaign.senderEmail,
        campaign.subject,
        campaign.text,
        campaign.html || null,
        campaign.recipients.length,
        campaign.createdBy,
        campaign.urgency ?? 'normal',
        requestKey,
        requestHash
      ]
    );
    if (inserted.rowCount === 0) {
      const existing = await client.query(
        `SELECT id, request_hash
         FROM campaigns
         WHERE request_key = $1
         FOR UPDATE`,
        [requestKey]
      );
      if (
        existing.rows[0]?.request_hash !== requestHash &&
        !(
          requestData.urgency === 'normal' &&
          existing.rows[0]?.request_hash === legacyRequestHash
        )
      ) {
        const error = new Error('A chave de idempotência foi reutilizada com dados de outra campanha.');
        error.code = 'IDEMPOTENCY_CONFLICT';
        throw error;
      }
      const count = await client.query(
        'SELECT COUNT(*)::INTEGER AS count FROM campaign_batches WHERE campaign_id = $1',
        [existing.rows[0].id]
      );
      await client.query('COMMIT');
      return {
        id: existing.rows[0].id,
        batchCount: count.rows[0].count,
        duplicateRequest: true
      };
    }

    if (batches.length > 0) {
      await client.query(
        `INSERT INTO campaign_batches (id, campaign_id, batch_number)
         SELECT * FROM unnest($1::UUID[], $2::UUID[], $3::INTEGER[])`,
        [
          batches.map((batch) => batch.id),
          batches.map(() => campaignId),
          batches.map((batch) => batch.number)
        ]
      );
      await client.query(
        `INSERT INTO campaign_outbox (batch_id)
         SELECT unnest($1::UUID[])`,
        [batches.map((batch) => batch.id)]
      );
    }

    const recipientRows = batches.flatMap((batch) =>
      batch.recipients.map((email) => [campaignId, batch.id, email])
    );
    for (let offset = 0; offset < recipientRows.length; offset += 1000) {
      const slice = recipientRows.slice(offset, offset + 1000);
      const parameters = slice.flat();
      const values = slice.map((row, index) => {
        const parameter = index * 3;
        return `($${parameter + 1}, $${parameter + 2}, $${parameter + 3})`;
      });
      await client.query(
        `INSERT INTO campaign_recipients (campaign_id, batch_id, email)
         VALUES ${values.join(', ')}`,
        parameters
      );
    }

    for (const attachment of attachments) {
      await client.query(
        `INSERT INTO campaign_attachments
          (campaign_id, file_name, content_type, content_id, size_bytes, content)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          campaignId,
          attachment.fileName,
          attachment.contentType,
          attachment.contentId,
          attachment.content.length,
          attachment.content
        ]
      );
    }

    await client.query('COMMIT');
    return { id: campaignId, batchCount: batches.length, duplicateRequest: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Reserva linhas da outbox com SKIP LOCKED para publicar sem colisão entre APIs. */
export async function claimOutbox(pool, limit = 25) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(617301, 2)');
    const result = await client.query(
      `WITH pending AS MATERIALIZED (
         SELECT outbox.id,
                outbox.batch_id,
                outbox.created_at,
                campaigns.sender_email,
                GREATEST(
                  outbox.created_at,
                  COALESCE(campaigns.last_batch_served_at, outbox.created_at)
                ) AS eligible_at,
                CASE campaigns.urgency
                  WHEN 'urgent' THEN 2
                  WHEN 'normal' THEN 1
                  ELSE 0
                END + FLOOR(EXTRACT(EPOCH FROM (
                  NOW() - GREATEST(
                    outbox.created_at,
                    COALESCE(campaigns.last_batch_served_at, outbox.created_at)
                  )
                )) / 300) AS priority_score
         FROM campaign_outbox AS outbox
         JOIN campaign_batches AS batches ON batches.id = outbox.batch_id
         JOIN campaigns ON campaigns.id = batches.campaign_id
         WHERE outbox.published_at IS NULL
       ),
       candidates AS (
         SELECT outbox.id, outbox.batch_id, pending.sender_email
         FROM campaign_outbox AS outbox
         JOIN pending ON pending.id = outbox.id
         WHERE (outbox.locked_until IS NULL OR outbox.locked_until < NOW())
           AND NOT EXISTS (
             SELECT 1
             FROM campaign_outbox AS active_outbox
             JOIN campaign_batches AS active_batch
               ON active_batch.id = active_outbox.batch_id
             JOIN campaigns AS active_campaign
               ON active_campaign.id = active_batch.campaign_id
             WHERE active_campaign.sender_email = pending.sender_email
               AND (
                 active_outbox.locked_until > NOW()
                 OR (
                   active_outbox.published_at IS NOT NULL
                   AND active_batch.status IN ('queued', 'sending')
                 )
               )
           )
           AND NOT EXISTS (
             SELECT 1
             FROM pending AS earlier
             WHERE earlier.sender_email = pending.sender_email
               AND earlier.id <> pending.id
               AND (
                 earlier.priority_score > pending.priority_score
                 OR (
                   earlier.priority_score = pending.priority_score
                   AND (
                     earlier.eligible_at < pending.eligible_at
                     OR (
                       earlier.eligible_at = pending.eligible_at
                       AND (
                         earlier.created_at < pending.created_at
                         OR (
                           earlier.created_at = pending.created_at
                           AND earlier.id < pending.id
                         )
                       )
                     )
                   )
                 )
               )
           )
         ORDER BY pending.priority_score DESC,
                  pending.eligible_at,
                  pending.created_at,
                  pending.id
         LIMIT $1
         FOR UPDATE OF outbox SKIP LOCKED
       )
       UPDATE campaign_outbox AS outbox
       SET locked_until = NOW() + INTERVAL '5 minutes',
           publish_attempts = publish_attempts + 1
       FROM candidates
       WHERE outbox.id = candidates.id
       RETURNING outbox.id, outbox.batch_id, candidates.sender_email`,
      [limit]
    );
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Marca como publicado o item da outbox após confirmação do RabbitMQ. */
export async function markOutboxPublished(pool, outboxId) {
  await pool.query(
    `WITH published AS (
       UPDATE campaign_outbox
       SET published_at = NOW(), locked_until = NULL
       WHERE id = $1
       RETURNING batch_id
     )
     UPDATE campaigns
     SET last_batch_served_at = NOW()
     FROM campaign_batches, published
     WHERE campaign_batches.id = published.batch_id
       AND campaigns.id = campaign_batches.campaign_id`,
    [outboxId]
  );
}

/** Libera uma reserva da outbox para permitir nova tentativa de publicação. */
export async function releaseOutboxClaim(pool, outboxId) {
  await pool.query(
    `UPDATE campaign_outbox
     SET locked_until = NULL
     WHERE id = $1 AND published_at IS NULL`,
    [outboxId]
  );
}

/** Lista campanhas recentes com contagens agregadas por estado de destinatário. */
export async function getCampaigns(pool, limit = 100) {
  const result = await pool.query(
    `WITH recent_campaigns AS (
       SELECT id, sender_email, subject, status, total_recipients,
              created_by, urgency, created_at, updated_at
       FROM campaigns
       ORDER BY created_at DESC
       LIMIT $1
     )
     SELECT c.id, c.sender_email, c.subject, c.status, c.total_recipients,
            c.created_by, c.urgency, c.created_at, c.updated_at,
            COALESCE(r.accepted_recipients, 0)::INTEGER AS accepted_recipients,
            COALESCE(r.rejected_recipients, 0)::INTEGER AS rejected_recipients,
            COALESCE(r.pending_recipients, 0)::INTEGER AS pending_recipients,
            COALESCE(b.failed_batches, 0)::INTEGER AS failed_batches
     FROM recent_campaigns c
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE status = 'accepted_by_relay') AS accepted_recipients,
              COUNT(*) FILTER (WHERE status = 'rejected') AS rejected_recipients,
              COUNT(*) FILTER (WHERE status = 'queued') AS pending_recipients
       FROM campaign_recipients
       WHERE campaign_id = c.id
     ) r ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE status = 'failed') AS failed_batches
       FROM campaign_batches
       WHERE campaign_id = c.id
     ) b ON TRUE
     ORDER BY c.created_at DESC`,
    [limit]
  );
  return result.rows;
}

/** Busca resumo e contagens de uma campanha pelo identificador. */
export async function getCampaign(pool, id) {
  const result = await pool.query(
    `SELECT c.id, c.sender_email, c.subject, c.status, c.total_recipients,
            c.created_by, c.urgency, c.created_at, c.updated_at,
            COALESCE(r.accepted_recipients, 0)::INTEGER AS accepted_recipients,
            COALESCE(r.rejected_recipients, 0)::INTEGER AS rejected_recipients,
            COALESCE(r.pending_recipients, 0)::INTEGER AS pending_recipients,
            COALESCE(b.failed_batches, 0)::INTEGER AS failed_batches
     FROM campaigns c
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE status = 'accepted_by_relay') AS accepted_recipients,
              COUNT(*) FILTER (WHERE status = 'rejected') AS rejected_recipients,
              COUNT(*) FILTER (WHERE status = 'queued') AS pending_recipients
       FROM campaign_recipients
       WHERE campaign_id = c.id
     ) r ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE status = 'failed') AS failed_batches
       FROM campaign_batches
       WHERE campaign_id = c.id
     ) b ON TRUE
     WHERE c.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

/** Recalcula o estado geral a partir dos estados dos lotes e destinatários. */
export async function refreshCampaignStatus(pool, campaignId) {
  await pool.query(
    `UPDATE campaigns
     SET status = CASE
       WHEN EXISTS (
         SELECT 1 FROM campaign_batches
         WHERE campaign_id = $1 AND status IN ('queued', 'sending')
       ) THEN CASE
         WHEN EXISTS (
           SELECT 1 FROM campaign_batches
           WHERE campaign_id = $1 AND status = 'sending'
         ) THEN 'processing'
         ELSE 'queued'
       END
       WHEN EXISTS (
         SELECT 1 FROM campaign_batches
         WHERE campaign_id = $1 AND status IN ('failed', 'partial')
       ) THEN CASE
         WHEN EXISTS (
           SELECT 1 FROM campaign_recipients
           WHERE campaign_id = $1 AND status = 'accepted_by_relay'
         ) THEN 'partial'
         ELSE 'failed'
       END
       ELSE 'completed'
     END,
     updated_at = NOW()
     WHERE id = $1`,
    [campaignId]
  );
}

/** Corrige campanhas que ficaram em estado ativo após conclusão dos últimos lotes. */
export async function reconcileFinishedCampaignStatuses(pool) {
  await pool.query(
    `UPDATE campaigns AS c
     SET status = CASE
       WHEN EXISTS (
         SELECT 1 FROM campaign_batches
         WHERE campaign_id = c.id AND status IN ('failed', 'partial')
       ) THEN CASE
         WHEN EXISTS (
           SELECT 1 FROM campaign_recipients
           WHERE campaign_id = c.id AND status = 'accepted_by_relay'
         ) THEN 'partial'
         ELSE 'failed'
       END
       ELSE 'completed'
     END,
     updated_at = NOW()
     WHERE c.status IN ('queued', 'processing')
       AND EXISTS (
         SELECT 1 FROM campaign_batches WHERE campaign_id = c.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM campaign_batches
         WHERE campaign_id = c.id AND status IN ('queued', 'sending')
       )`
  );
}

/** Retorna resumo por lote, incluindo total e resultado dos destinatários. */
export async function getCampaignBatchDetails(pool, campaignId) {
  const batches = await pool.query(
    `SELECT b.id, b.batch_number, b.status, b.attempts, b.last_error_code,
            COUNT(r.id)::INTEGER AS recipient_count,
            COUNT(r.id) FILTER (WHERE r.status = 'accepted_by_relay')::INTEGER
              AS accepted_recipients,
            COUNT(r.id) FILTER (WHERE r.status = 'rejected')::INTEGER
              AS rejected_recipients
     FROM campaign_batches b
     LEFT JOIN campaign_recipients r ON r.batch_id = b.id
     WHERE b.campaign_id = $1
     GROUP BY b.id
     ORDER BY b.batch_number`,
    [campaignId]
  );
  return batches.rows;
}

/** Lista destinatários paginados e aplica filtro sobre estado efetivo do lote. */
export async function getCampaignRecipients(
  pool,
  campaignId,
  { status = 'all', cursor = null, limit = 100 } = {}
) {
  const result = await pool.query(
    `WITH campaign_recipients_with_status AS (
       SELECT r.id, r.email, r.failure_code, b.batch_number,
              CASE
                WHEN r.status = 'queued' AND b.status = 'sending' THEN 'processing'
                WHEN r.status = 'queued' THEN 'queued'
                WHEN r.status = 'accepted_by_relay' THEN 'accepted'
                ELSE 'rejected'
              END AS recipient_status
       FROM campaign_recipients r
       JOIN campaign_batches b ON b.id = r.batch_id
       WHERE r.campaign_id = $1
     )
     SELECT id::TEXT AS cursor, email, failure_code, batch_number,
            recipient_status AS status
     FROM campaign_recipients_with_status
     WHERE ($2 = 'all' OR recipient_status = $2)
       AND ($3::BIGINT IS NULL OR id > $3::BIGINT)
     ORDER BY id
     LIMIT $4`,
    [campaignId, status, cursor, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const recipients = result.rows.slice(0, limit);
  return {
    recipients,
    hasMore,
    nextCursor: hasMore ? recipients[recipients.length - 1].cursor : null
  };
}

/** Retorna contagens globais por estado efetivo de destinatário. */
export async function getDispatchStatusSummary(pool) {
  const result = await pool.query(
    `WITH recipient_statuses AS (
       SELECT CASE
                WHEN r.status = 'queued' AND b.status = 'sending' THEN 'processing'
                WHEN r.status = 'queued' THEN 'queued'
                WHEN r.status = 'accepted_by_relay' THEN 'accepted'
                ELSE 'rejected'
              END AS status
       FROM campaign_recipients r
       JOIN campaign_batches b ON b.id = r.batch_id
     )
     SELECT COUNT(*) FILTER (WHERE status = 'queued')::INTEGER AS queued,
            COUNT(*) FILTER (WHERE status = 'processing')::INTEGER AS processing,
            COUNT(*) FILTER (WHERE status = 'accepted')::INTEGER AS accepted,
            COUNT(*) FILTER (WHERE status = 'rejected')::INTEGER AS rejected
     FROM recipient_statuses`
  );
  return result.rows[0];
}

/** Lista destinatários de todas as campanhas com paginação por cursor. */
export async function getDispatchRecipients(
  pool,
  { status = 'all', cursor = null, limit = 100 } = {}
) {
  const result = await pool.query(
    `WITH campaign_recipients_with_status AS (
       SELECT r.id, r.campaign_id, r.email, r.failure_code, r.updated_at,
              r.manual_resend_count, r.last_manual_resend_at,
              c.sender_email, c.subject,
              b.batch_number,
              b.status AS batch_status,
              CASE
                WHEN r.status = 'queued' AND b.status = 'sending' THEN 'processing'
                WHEN r.status = 'queued' THEN 'queued'
                WHEN r.status = 'accepted_by_relay' THEN 'accepted'
                ELSE 'rejected'
              END AS recipient_status
       FROM campaign_recipients r
       JOIN campaign_batches b ON b.id = r.batch_id
       JOIN campaigns c ON c.id = r.campaign_id
     )
     SELECT id::TEXT AS cursor, campaign_id, sender_email, subject, email,
            batch_number, failure_code, updated_at, recipient_status AS status,
            manual_resend_count, last_manual_resend_at,
            (recipient_status = 'rejected' AND batch_status IN ('failed', 'partial'))
              AS can_resend
     FROM campaign_recipients_with_status
     WHERE ($1 = 'all' OR recipient_status = $1)
       AND ($2::BIGINT IS NULL OR id > $2::BIGINT)
     ORDER BY id
     LIMIT $3`,
    [status, cursor, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const recipients = result.rows.slice(0, limit);
  return {
    recipients,
    hasMore,
    nextCursor: hasMore ? recipients[recipients.length - 1].cursor : null
  };
}

/** Reenfileira um destinatário rejeitado sem alterar os destinatários já aceitos. */
export async function resendRejectedDispatchRecipient(pool, recipientId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT r.id::TEXT AS recipient_id, r.campaign_id, r.batch_id,
              r.status AS recipient_status, b.status AS batch_status
       FROM campaign_recipients r
       JOIN campaign_batches b ON b.id = r.batch_id
       WHERE r.id = $1
       FOR UPDATE OF r, b`,
      [recipientId]
    );
    const recipient = result.rows[0];
    if (!recipient) {
      await client.query('COMMIT');
      return { status: 'not_found' };
    }
    if (
      recipient.recipient_status !== 'rejected' ||
      !['failed', 'partial'].includes(recipient.batch_status)
    ) {
      await client.query('COMMIT');
      return { status: 'not_resendable' };
    }

    const outboxResult = await client.query(
      `SELECT id, COALESCE(locked_until > NOW(), FALSE) AS is_locked
       FROM campaign_outbox
       WHERE batch_id = $1
       FOR UPDATE`,
      [recipient.batch_id]
    );
    const outbox = outboxResult.rows[0];
    if (!outbox) {
      throw new Error('Não foi encontrada uma entrada outbox para o lote rejeitado.');
    }
    if (outbox.is_locked) {
      await client.query('COMMIT');
      return { status: 'publishing' };
    }

    await client.query(
      `UPDATE campaign_recipients
       SET status = 'queued', failure_code = NULL,
           manual_resend_count = manual_resend_count + 1,
           last_manual_resend_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'rejected'`,
      [recipientId]
    );
    await client.query(
      `UPDATE campaign_batches
       SET status = 'queued', attempts = 0, signature_attempts = 0,
           last_error_code = NULL, updated_at = NOW()
       WHERE id = $1 AND status IN ('failed', 'partial')`,
      [recipient.batch_id]
    );
    await client.query(
      `UPDATE campaign_outbox
       SET created_at = NOW(), published_at = NULL, locked_until = NULL,
           publish_attempts = 0
       WHERE id = $1`,
      [outbox.id]
    );
    await client.query(
      `UPDATE campaigns
       SET status = 'queued', updated_at = NOW()
       WHERE id = $1`,
      [recipient.campaign_id]
    );
    await client.query('COMMIT');
    return {
      status: 'queued',
      recipientId: recipient.recipient_id,
      campaignId: recipient.campaign_id
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Lista eventos de dead letter arquivados, sem ler/retirar mensagens do RabbitMQ. */
export async function getDeadLetterEvents(pool, { cursor = null, limit = 100 } = {}) {
  const result = await pool.query(
    `SELECT d.id::TEXT AS cursor, d.message_id, d.batch_id, b.campaign_id,
            c.sender_email, c.subject, d.failure_code, d.queue_status,
            d.created_at, d.published_at
     FROM dead_letter_events d
     LEFT JOIN campaign_batches b ON b.id = d.batch_id
     LEFT JOIN campaigns c ON c.id = b.campaign_id
     WHERE ($1::BIGINT IS NULL OR d.id > $1::BIGINT)
     ORDER BY d.id
     LIMIT $2`,
    [cursor, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const events = result.rows.slice(0, limit);
  return {
    events,
    hasMore,
    nextCursor: hasMore ? events[events.length - 1].cursor : null
  };
}

/** Recupera bytes e metadados dos anexos para o worker montar o e-mail. */
export async function getCampaignAttachments(pool, campaignId) {
  const result = await pool.query(
    `SELECT file_name, content_type, content_id, content
     FROM campaign_attachments
     WHERE campaign_id = $1
     ORDER BY id`,
    [campaignId]
  );
  return result.rows;
}

/** Lista apenas nome, MIME e tamanho para exibição segura no histórico. */
export async function getCampaignAttachmentDetails(pool, campaignId) {
  const result = await pool.query(
    `SELECT file_name, content_type, content_id, size_bytes
     FROM campaign_attachments
     WHERE campaign_id = $1
     ORDER BY id`,
    [campaignId]
  );
  return result.rows;
}
