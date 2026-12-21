/** Persistência PostgreSQL usada pelo processamento de lotes do worker. */

/** Cria operações transacionais de lote, destinatários e tentativas SMTP. */
export function createPostgresWorkerRepository(pool) {
  return {
    async recordDeadLetterEvent({ eventKey, messageId, batchId, failureCode }) {
      await pool.query(
        `INSERT INTO dead_letter_events
           (event_key, message_id, batch_id, failure_code)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_key) DO NOTHING`,
        [eventKey, messageId, batchId, failureCode]
      );
    },

    async markDeadLetterPublished(eventKey) {
      await pool.query(
        `UPDATE dead_letter_events
         SET queue_status = 'published', published_at = COALESCE(published_at, NOW())
         WHERE event_key = $1`,
        [eventKey]
      );
    },

    async resetProcessingBatch(batchId) {
      const result = await pool.query(
        `UPDATE campaign_batches
         SET status = 'queued', updated_at = NOW()
         WHERE id = $1 AND status = 'sending'
         RETURNING campaign_id`,
        [batchId]
      );
      return result.rows[0]?.campaign_id || null;
    },

    async getBatchSenderEmail(batchId) {
      const result = await pool.query(
        `SELECT c.sender_email
         FROM campaign_batches b
         JOIN campaigns c ON c.id = b.campaign_id
         WHERE b.id = $1`,
        [batchId]
      );
      return result.rows[0]?.sender_email || null;
    },

    async failUnauthorizedBatch(batchId) {
      const client = await pool.connect();
      let campaignId = null;
      try {
        await client.query('BEGIN');
        const result = await client.query(
          `SELECT b.status, b.campaign_id
           FROM campaign_batches b
           WHERE b.id = $1
           FOR UPDATE`,
          [batchId]
        );
        const batch = result.rows[0];
        if (!batch || ['accepted', 'partial', 'failed'].includes(batch.status)) {
          await client.query('COMMIT');
          return null;
        }
        campaignId = batch.campaign_id;
        await client.query(
          `UPDATE campaign_recipients
           SET status = 'rejected', failure_code = 'SENDER_NO_LONGER_AUTHORIZED',
               updated_at = NOW()
           WHERE batch_id = $1 AND status = 'queued'`,
          [batchId]
        );
        await client.query(
          `UPDATE campaign_batches
           SET status = 'failed', last_error_code = 'SENDER_NO_LONGER_AUTHORIZED',
               updated_at = NOW()
           WHERE id = $1`,
          [batchId]
        );
        await client.query('COMMIT');
        return campaignId;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async claimBatch(batchId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await client.query(
          `SELECT b.id, b.campaign_id, b.status, b.attempts, b.updated_at,
                  c.sender_email, c.subject, c.text_body, c.html_body
           FROM campaign_batches b
           JOIN campaigns c ON c.id = b.campaign_id
           WHERE b.id = $1
           FOR UPDATE OF b`,
          [batchId]
        );
        const batch = result.rows[0];
        if (!batch) {
          await client.query('COMMIT');
          return null;
        }
        if (['accepted', 'partial', 'failed'].includes(batch.status)) {
          await client.query('COMMIT');
          return { ...batch, terminal: true };
        }
        if (
          batch.status === 'sending' &&
          new Date(batch.updated_at).getTime() > Date.now() - 5 * 60 * 1000
        ) {
          await client.query('COMMIT');
          return { ...batch, busy: true };
        }

        await client.query(
          `UPDATE campaign_batches
           SET status = 'sending', updated_at = NOW()
           WHERE id = $1`,
          [batchId]
        );
        await client.query(
          `UPDATE campaigns
           SET last_batch_served_at = NOW()
           WHERE id = $1`,
          [batch.campaign_id]
        );
        await client.query('COMMIT');
        return batch;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async getPendingRecipients(batchId) {
      const result = await pool.query(
        `SELECT email
         FROM campaign_recipients
         WHERE batch_id = $1 AND status = 'queued'
         ORDER BY id`,
        [batchId]
      );
      return result.rows.map((row) => row.email);
    },

    async setBatchStatus(batchId, status) {
      await pool.query(
        `UPDATE campaign_batches
         SET status = $2, updated_at = NOW()
         WHERE id = $1`,
        [batchId, status]
      );
    },

    async setBatchStatusWithError(batchId, status, errorCode) {
      await pool.query(
        `UPDATE campaign_batches
         SET status = $2, last_error_code = $3, updated_at = NOW()
         WHERE id = $1`,
        [batchId, status, errorCode]
      );
    },

    async incrementBatchAttempt(batchId) {
      const result = await pool.query(
        `UPDATE campaign_batches
         SET attempts = attempts + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING attempts`,
        [batchId]
      );
      if (!result.rows[0]) {
        throw new Error(`O lote da campanha ${batchId} não existe mais.`);
      }
      return result.rows[0].attempts;
    },

    async recordSignatureFailure(batchId, errorCode) {
      const result = await pool.query(
        `UPDATE campaign_batches
         SET signature_attempts = signature_attempts + 1,
             status = 'queued',
             last_error_code = $2,
             updated_at = NOW()
         WHERE id = $1
         RETURNING signature_attempts`,
        [batchId, errorCode]
      );
      return result.rows[0]?.signature_attempts || null;
    },

    async rejectQueuedRecipients(batchId, errorCode) {
      await pool.query(
        `UPDATE campaign_recipients
         SET status = 'rejected', failure_code = $2, updated_at = NOW()
         WHERE batch_id = $1 AND status = 'queued'`,
        [batchId, errorCode]
      );
    },

    async recordDeliveryResults({
      batchId,
      batchStatus,
      acceptedRecipients,
      rejectedRecipients,
      errorCode
    }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (acceptedRecipients.length > 0) {
          await client.query(
            `UPDATE campaign_recipients
             SET status = 'accepted_by_relay', failure_code = NULL, updated_at = NOW()
             WHERE batch_id = $1 AND email = ANY($2::TEXT[])`,
            [batchId, acceptedRecipients]
          );
        }
        if (rejectedRecipients.length > 0) {
          await client.query(
            `UPDATE campaign_recipients
             SET status = 'rejected', failure_code = 'SMTP_RECIPIENT_REJECTED', updated_at = NOW()
             WHERE batch_id = $1 AND email = ANY($2::TEXT[])`,
            [batchId, rejectedRecipients]
          );
        }
        await client.query(
          `UPDATE campaign_batches
           SET status = $2, last_error_code = $3, updated_at = NOW()
           WHERE id = $1`,
          [batchId, batchStatus, errorCode]
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
