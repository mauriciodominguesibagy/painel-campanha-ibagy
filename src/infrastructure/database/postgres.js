/** Define o esquema e operações atômicas de estado, quota e limitação HTTP. */
import pg from 'pg';

const { Pool } = pg;

/** Cria pool PostgreSQL com limites de conexões e timeouts da aplicação. */
export function createDatabasePool(connectionString) {
  return new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
}

/** Cria tabelas e índices idempotentemente para instalações novas e upgrades. */
export async function initializeDatabase(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campaigns (
      id UUID PRIMARY KEY,
      sender_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      text_body TEXT NOT NULL,
      html_body TEXT,
      urgency TEXT NOT NULL DEFAULT 'normal'
        CHECK (urgency IN ('low', 'normal', 'urgent')),
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'processing', 'completed', 'partial', 'failed')),
      total_recipients INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      request_key TEXT,
      request_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_batch_served_at TIMESTAMPTZ
    );

    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS request_key TEXT;
    ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS request_hash TEXT;
    ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS urgency TEXT NOT NULL DEFAULT 'normal'
        CHECK (urgency IN ('low', 'normal', 'urgent'));
    ALTER TABLE campaigns
      ADD COLUMN IF NOT EXISTS last_batch_served_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS campaign_attachments (
      id BIGSERIAL PRIMARY KEY,
      campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      content_type TEXT NOT NULL,
      content_id TEXT,
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      content BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE campaign_attachments
      ADD COLUMN IF NOT EXISTS content_id TEXT;

    CREATE TABLE IF NOT EXISTS campaign_batches (
      id UUID PRIMARY KEY,
      campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      batch_number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'sending', 'accepted', 'partial', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      signature_attempts INTEGER NOT NULL DEFAULT 0,
      last_error_code TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (campaign_id, batch_number)
    );

    ALTER TABLE campaign_batches
      ADD COLUMN IF NOT EXISTS signature_attempts INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS campaign_recipients (
      id BIGSERIAL PRIMARY KEY,
      campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
      batch_id UUID NOT NULL REFERENCES campaign_batches(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'accepted_by_relay', 'rejected')),
      failure_code TEXT,
      manual_resend_count INTEGER NOT NULL DEFAULT 0,
      last_manual_resend_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (campaign_id, email)
    );

    ALTER TABLE campaign_recipients
      ADD COLUMN IF NOT EXISTS manual_resend_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE campaign_recipients
      ADD COLUMN IF NOT EXISTS last_manual_resend_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS dead_letter_events (
      id BIGSERIAL PRIMARY KEY,
      event_key TEXT NOT NULL UNIQUE,
      message_id TEXT,
      batch_id UUID,
      failure_code TEXT NOT NULL,
      queue_status TEXT NOT NULL DEFAULT 'pending_publish'
        CHECK (queue_status IN ('pending_publish', 'published')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS campaign_outbox (
      id BIGSERIAL PRIMARY KEY,
      batch_id UUID NOT NULL UNIQUE REFERENCES campaign_batches(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      published_at TIMESTAMPTZ,
      locked_until TIMESTAMPTZ,
      publish_attempts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS relay_quota_events (
      id BIGSERIAL PRIMARY KEY,
      attempt_id UUID NOT NULL UNIQUE,
      sender_email TEXT NOT NULL,
      recipient_count INTEGER NOT NULL CHECK (recipient_count > 0),
      occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sender_schedules (
      sender_email TEXT PRIMARY KEY,
      next_allowed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      lock_token UUID,
      lock_expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS api_rate_limits (
      client_key TEXT PRIMARY KEY,
      window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      request_count INTEGER NOT NULL CHECK (request_count > 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS campaigns_created_at_idx
      ON campaigns (created_at DESC);
    CREATE INDEX IF NOT EXISTS campaigns_sender_email_idx
      ON campaigns (sender_email);
    CREATE UNIQUE INDEX IF NOT EXISTS campaigns_request_key_idx
      ON campaigns (request_key);
    CREATE INDEX IF NOT EXISTS campaign_attachments_campaign_idx
      ON campaign_attachments (campaign_id, id);
    CREATE INDEX IF NOT EXISTS campaign_batches_campaign_idx
      ON campaign_batches (campaign_id, batch_number);
    CREATE INDEX IF NOT EXISTS campaign_batches_campaign_status_idx
      ON campaign_batches (campaign_id, status);
    CREATE INDEX IF NOT EXISTS campaign_batches_queue_idx
      ON campaign_batches (status, updated_at);
    CREATE INDEX IF NOT EXISTS campaign_recipients_batch_idx
      ON campaign_recipients (batch_id, id);
    CREATE INDEX IF NOT EXISTS campaign_recipients_campaign_id_idx
      ON campaign_recipients (campaign_id, id);
    CREATE INDEX IF NOT EXISTS campaign_recipients_campaign_status_idx
      ON campaign_recipients (campaign_id, status);
    CREATE INDEX IF NOT EXISTS campaign_recipients_status_id_idx
      ON campaign_recipients (status, id);
    CREATE INDEX IF NOT EXISTS campaign_outbox_pending_idx
      ON campaign_outbox (locked_until, created_at)
      WHERE published_at IS NULL;
    CREATE INDEX IF NOT EXISTS relay_quota_events_time_idx
      ON relay_quota_events (occurred_at);
    CREATE INDEX IF NOT EXISTS relay_quota_events_sender_time_idx
      ON relay_quota_events (sender_email, occurred_at);
    CREATE INDEX IF NOT EXISTS api_rate_limits_updated_at_idx
      ON api_rate_limits (updated_at);
  `);
}

/** Obtém trava exclusiva e cooldown do remetente dentro de uma transação. */
export async function acquireSenderSlot(pool, senderEmail, attemptId, config) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO sender_schedules (sender_email)
       VALUES ($1)
       ON CONFLICT (sender_email) DO NOTHING`,
      [senderEmail]
    );
    const result = await client.query(
      `SELECT lock_token, lock_expires_at, next_allowed_at, NOW() AS database_now
       FROM sender_schedules
       WHERE sender_email = $1
       FOR UPDATE`,
      [senderEmail]
    );
    const schedule = result.rows[0];
    const now = new Date(schedule.database_now).getTime();
    const lockExpiry = schedule.lock_token && schedule.lock_expires_at
      ? new Date(schedule.lock_expires_at).getTime()
      : 0;
    const nextAllowed = new Date(schedule.next_allowed_at).getTime();
    const blockedUntil = Math.max(
      Number.isFinite(lockExpiry) && lockExpiry > now ? lockExpiry : 0,
      Number.isFinite(nextAllowed) && nextAllowed > now ? nextAllowed : 0
    );

    if (blockedUntil > now) {
      await client.query('COMMIT');
      return {
        acquired: false,
        retryAfterSeconds: Math.max(1, Math.ceil((blockedUntil - now) / 1000))
      };
    }

    await client.query(
      `UPDATE sender_schedules
       SET lock_token = $2,
           lock_expires_at = NOW() + ($3::DOUBLE PRECISION * INTERVAL '1 millisecond'),
           next_allowed_at = NOW() + ($4::DOUBLE PRECISION * INTERVAL '1 millisecond'),
           updated_at = NOW()
       WHERE sender_email = $1`,
      [
        senderEmail,
        attemptId,
        Math.max(config.smtpTimeoutMs * 3, 120000),
        config.senderBatchDelayMs
      ]
    );
    await client.query('COMMIT');
    return { acquired: true, retryAfterSeconds: 0 };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Libera a trava apenas se o token ainda corresponder à tentativa proprietária. */
export async function releaseSenderSlot(pool, senderEmail, attemptId) {
  await pool.query(
    `UPDATE sender_schedules
     SET lock_token = NULL, lock_expires_at = NULL, updated_at = NOW()
     WHERE sender_email = $1 AND lock_token = $2`,
    [senderEmail, attemptId]
  );
}

/** Calcula atividade e tempo restante até o próximo lote de cada remetente. */
export async function getSenderThrottleStatuses(pool, senderEmails) {
  const result = await pool.query(
    `SELECT configured.email,
            COALESCE(
              schedule.lock_token IS NOT NULL
              AND schedule.lock_expires_at > NOW(),
              FALSE
            ) AS is_sending,
            GREATEST(
              0,
              CEIL(EXTRACT(EPOCH FROM (schedule.next_allowed_at - NOW())))
            )::INTEGER AS delay_remaining_seconds
     FROM UNNEST($1::TEXT[]) AS configured(email)
     LEFT JOIN sender_schedules AS schedule
       ON schedule.sender_email = configured.email`,
    [senderEmails]
  );
  const statuses = new Map(
    result.rows.map((row) => [row.email, {
      isSending: row.is_sending,
      delayRemainingSeconds: Number(row.delay_remaining_seconds) || 0
    }])
  );
  return senderEmails.map((email) => [
    email,
    statuses.get(email) || { isSending: false, delayRemainingSeconds: 0 }
  ]);
}

/** Reserva espaço nas janelas de quota usando trava transacional compartilhada. */
export async function reserveDatabaseQuota(pool, {
  attemptId,
  senderEmail,
  recipientCount,
  config
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(617301, 1)');
    const usageResult = await client.query(
      `SELECT
         COALESCE(SUM(recipient_count) FILTER (
           WHERE occurred_at >= NOW() - INTERVAL '10 minutes'
         ), 0)::INTEGER AS org_10m,
         COALESCE(SUM(recipient_count), 0)::INTEGER AS org_24h,
         COALESCE(SUM(recipient_count) FILTER (
           WHERE sender_email = $1
         ), 0)::INTEGER AS sender_24h
       FROM relay_quota_events
       WHERE occurred_at >= NOW() - INTERVAL '24 hours'`,
      [senderEmail]
    );
    const usage = usageResult.rows[0];
    const exceeded = [];
    if (usage.org_10m + recipientCount > config.orgRecipients10mLimit) {
      exceeded.push({
        window: 10 * 60 * 1000,
        oldest: await oldestQuotaEvent(client, null, '10m')
      });
    }
    if (usage.org_24h + recipientCount > config.orgRecipients24hLimit) {
      exceeded.push({
        window: 24 * 60 * 60 * 1000,
        oldest: await oldestQuotaEvent(client, null, '24h')
      });
    }
    if (usage.sender_24h + recipientCount > config.senderRecipients24hLimit) {
      exceeded.push({
        window: 24 * 60 * 60 * 1000,
        oldest: await oldestQuotaEvent(client, senderEmail, '24h')
      });
    }
    if (exceeded.length > 0) {
      await client.query('COMMIT');
      const retryAfterSeconds = Math.max(...exceeded.map(({ window, oldest }) => {
        if (!oldest) {
          return 60;
        }
        return Math.max(1, Math.ceil(
          (new Date(oldest).getTime() + window - Date.now()) / 1000
        ));
      }));
      return { allowed: false, retryAfterSeconds, usage };
    }

    await client.query(
      `INSERT INTO relay_quota_events (attempt_id, sender_email, recipient_count)
       VALUES ($1, $2, $3)`,
      [attemptId, senderEmail, recipientCount]
    );
    await client.query('COMMIT');
    return {
      allowed: true,
      retryAfterSeconds: 0,
      usage: {
        org_10m: usage.org_10m + recipientCount,
        org_24h: usage.org_24h + recipientCount,
        sender_24h: usage.sender_24h + recipientCount
      }
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Encontra o evento mais antigo que precisa expirar para abrir espaço na janela. */
async function oldestQuotaEvent(client, senderEmail, windowType) {
  const window = windowType === '10m' ? "INTERVAL '10 minutes'" : "INTERVAL '24 hours'";
  const result = await client.query(
    `SELECT MIN(occurred_at) AS oldest
     FROM relay_quota_events
     WHERE occurred_at >= NOW() - ${window}
       AND ($1::TEXT IS NULL OR sender_email = $1)`,
    [senderEmail]
  );
  return result.rows[0].oldest;
}

/** Monta consumo global e por remetente para os cartões do dashboard. */
export async function getRelayQuotaUsage(pool, config) {
  const organizationResult = await pool.query(
    `SELECT
       COALESCE(SUM(recipient_count) FILTER (
         WHERE occurred_at >= NOW() - INTERVAL '10 minutes'
       ), 0)::INTEGER AS recipients_10m,
       COALESCE(SUM(recipient_count), 0)::INTEGER AS recipients_24h
     FROM relay_quota_events
     WHERE occurred_at >= NOW() - INTERVAL '24 hours'`
  );
  const senderResult = await pool.query(
    `SELECT sender_email,
            COALESCE(SUM(recipient_count), 0)::INTEGER AS recipients_24h,
            COUNT(*)::INTEGER AS smtp_transactions_24h,
            MIN(occurred_at + INTERVAL '24 hours') AS next_quota_release_at
     FROM relay_quota_events
     WHERE occurred_at >= NOW() - INTERVAL '24 hours'
       AND sender_email = ANY($1::TEXT[])
     GROUP BY sender_email`,
    [config.authorizedSenders]
  );
  const senderUsage = new Map(senderResult.rows.map((row) => [row.sender_email, row]));
  const campaignResult = await pool.query(
    `SELECT c.sender_email,
            COUNT(DISTINCT c.id)::INTEGER AS total_campaigns,
            COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'queued')::INTEGER AS queued_campaigns,
            COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'processing')::INTEGER AS processing_campaigns,
            COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'completed')::INTEGER AS completed_campaigns,
            COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'partial')::INTEGER AS partial_campaigns,
            COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'failed')::INTEGER AS failed_campaigns,
            COUNT(r.id) FILTER (WHERE r.status = 'accepted_by_relay')::INTEGER AS accepted_recipients,
            COUNT(r.id) FILTER (WHERE r.status = 'rejected')::INTEGER AS rejected_recipients,
            COUNT(r.id) FILTER (WHERE r.status = 'queued')::INTEGER AS pending_recipients
     FROM campaigns c
     LEFT JOIN campaign_recipients r ON r.campaign_id = c.id
     WHERE c.created_at >= NOW() - INTERVAL '24 hours'
       AND c.sender_email = ANY($1::TEXT[])
     GROUP BY c.sender_email`,
    [config.authorizedSenders]
  );
  const senderCampaigns = new Map(
    campaignResult.rows.map((row) => [row.sender_email, row])
  );
  return {
    organization: {
      recipients10mUsed: organizationResult.rows[0].recipients_10m,
      recipients10mLimit: config.orgRecipients10mLimit,
      recipients24hUsed: organizationResult.rows[0].recipients_24h,
      recipients24hLimit: config.orgRecipients24hLimit
    },
    senders: config.authorizedSenders.map((email) => {
      const usage = senderUsage.get(email);
      const campaign = senderCampaigns.get(email);
      const recipients24hUsed = Number(usage?.recipients_24h || 0);
      return {
        email,
        recipients24hUsed,
        recipients24hLimit: config.senderRecipients24hLimit,
        recipients24hRemaining: Math.max(
          0,
          config.senderRecipients24hLimit - recipients24hUsed
        ),
        smtpTransactions24h: Number(usage?.smtp_transactions_24h || 0),
        nextQuotaReleaseAt: usage?.next_quota_release_at || null,
        campaigns24h: {
          total: Number(campaign?.total_campaigns || 0),
          queued: Number(campaign?.queued_campaigns || 0),
          processing: Number(campaign?.processing_campaigns || 0),
          completed: Number(campaign?.completed_campaigns || 0),
          partial: Number(campaign?.partial_campaigns || 0),
          failed: Number(campaign?.failed_campaigns || 0)
        },
        recipients24h: {
          accepted: Number(campaign?.accepted_recipients || 0),
          rejected: Number(campaign?.rejected_recipients || 0),
          pending: Number(campaign?.pending_recipients || 0)
        }
      };
    })
  };
}

/** Remove eventos de quota que já saíram da janela máxima acompanhada. */
export async function pruneExpiredQuotaEvents(pool) {
  await pool.query(
    `DELETE FROM relay_quota_events
     WHERE occurred_at < NOW() - INTERVAL '25 hours'`
  );
}

/** Remove chaves de rate limit inativas para manter a tabela enxuta. */
export async function pruneExpiredRateLimits(pool) {
  await pool.query(
    `DELETE FROM api_rate_limits
     WHERE updated_at < NOW() - INTERVAL '24 hours'`
  );
}
