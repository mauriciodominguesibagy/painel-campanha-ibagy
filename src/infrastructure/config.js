/** Valida variáveis de ambiente e monta a configuração tipada usada pela API e pelos workers. */
import 'dotenv/config';
import { z } from 'zod';

const configSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  AMQP_URL: z.string().url(),
  EMAIL_QUEUE: z.string().min(1).default('campaign.batch'),
  EMAIL_RETRY_QUEUE: z.string().min(1).default('campaign.retry'),
  EMAIL_DEAD_QUEUE: z.string().min(1).default('campaign.dead'),
  GOOGLE_OAUTH_CLIENT_ID: z.string().min(1),
  GOOGLE_WORKSPACE_DOMAIN: z.string().min(1),
  DASHBOARD_ALLOWED_USERS: z.string().min(1),
  AUTHORIZED_SENDERS: z.string().min(1),
  API_AUTOMATION_TOKEN: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(32).optional()
  ),
  GOOGLE_GMAIL_SIGNATURES_ENABLED: z.enum(['true', 'false']).default('false'),
  GOOGLE_SERVICE_ACCOUNT_EMAIL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.email().optional()
  ),
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(1).optional()
  ),
  GMAIL_SIGNATURE_MAILBOXES: z.string().default(''),
  SMTP_RELAY_HOST: z.string().default('smtp-relay.gmail.com'),
  SMTP_RELAY_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  CAMPAIGN_MAX_RECIPIENTS: z.coerce.number().int().min(1).max(100000).default(50000),
  CAMPAIGN_ATTACHMENT_MAX_FILES: z.coerce.number().int().min(1).max(5).default(5),
  CAMPAIGN_ATTACHMENT_MAX_TOTAL_MB: z.coerce.number().int().min(1).max(15).default(15),
  BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(100),
  SENDER_RECIPIENTS_24H_LIMIT: z.coerce.number().int().min(1).max(10000).default(8000),
  ORG_RECIPIENTS_10M_LIMIT: z.coerce.number().int().min(1).max(319444).default(250000),
  ORG_RECIPIENTS_24H_LIMIT: z.coerce.number().int().min(1).max(4600000).default(4000000),
  SENDER_BATCH_DELAY_MS: z.coerce.number().int().min(1000).max(3600000).default(5000),
  SMTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(20),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  RETRY_DELAY_MS: z.coerce.number().int().min(1000).default(30000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60)
}).superRefine((values, context) => {
  for (const [name, value] of [
    ['SENDER_RECIPIENTS_24H_LIMIT', values.SENDER_RECIPIENTS_24H_LIMIT],
    ['ORG_RECIPIENTS_10M_LIMIT', values.ORG_RECIPIENTS_10M_LIMIT],
    ['ORG_RECIPIENTS_24H_LIMIT', values.ORG_RECIPIENTS_24H_LIMIT]
  ]) {
    if (value < values.BATCH_SIZE) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'Deve ser igual ou maior que BATCH_SIZE para permitir o agendamento de um lote.'
      });
    }
  }
  if (
    values.GOOGLE_GMAIL_SIGNATURES_ENABLED === 'true' &&
    (!values.GOOGLE_SERVICE_ACCOUNT_EMAIL || !values.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['GOOGLE_SERVICE_ACCOUNT_EMAIL'],
      message: 'O e-mail e a chave privada da conta de serviço são obrigatórios quando as assinaturas do Gmail estão ativadas.'
    });
  }
});

/** Traduz falhas do Zod para que erros de configuração também sejam legíveis em português. */
function describeConfigIssue(issue) {
  if (issue.code === 'custom') {
    return issue.message;
  }
  if (issue.code === 'invalid_type') {
    const typeNames = {
      string: 'texto',
      number: 'número',
      boolean: 'valor lógico',
      object: 'objeto',
      array: 'lista'
    };
    const expected = typeNames[issue.expected];
    return expected
      ? `tipo inválido; esperado ${expected}.`
      : 'tipo de valor inválido.';
  }
  if (issue.code === 'invalid_format') {
    if (issue.format === 'url') {
      return 'deve ser uma URL válida.';
    }
    if (issue.format === 'email') {
      return 'deve ser um endereço de e-mail válido.';
    }
    return 'formato inválido.';
  }
  if (issue.code === 'too_small') {
    return `está abaixo do mínimo permitido (${issue.minimum}).`;
  }
  if (issue.code === 'too_big') {
    return `ultrapassa o máximo permitido (${issue.maximum}).`;
  }
  if (issue.code === 'invalid_value') {
    return 'contém um valor não permitido.';
  }
  if (issue.code === 'unrecognized_keys') {
    return 'contém campos desconhecidos.';
  }
  return 'contém um valor inválido.';
}

/** Converte a entrada de ambiente em configurações normalizadas ou interrompe o startup. */
export function loadConfig(env = process.env) {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${describeConfigIssue(issue)}`)
      .join('; ');
    throw new Error(`Configuração inválida: ${details}`);
  }

  const values = parsed.data;
  const authorizedSenders = [...new Set(
    values.AUTHORIZED_SENDERS.split(',').map((email) => email.trim().toLowerCase())
  )];
  const dashboardAllowedUsers = [...new Set(
    values.DASHBOARD_ALLOWED_USERS.split(',').map((email) => email.trim().toLowerCase())
  )];
  if (authorizedSenders.some((email) => !z.email().safeParse(email).success)) {
    throw new Error('Configuração inválida: AUTHORIZED_SENDERS deve conter endereços de e-mail válidos.');
  }
  if (dashboardAllowedUsers.some((email) => !z.email().safeParse(email).success)) {
    throw new Error('Configuração inválida: DASHBOARD_ALLOWED_USERS deve conter endereços de e-mail válidos.');
  }
  const gmailSignatureMailboxes = {};
  for (const entry of values.GMAIL_SIGNATURE_MAILBOXES.split(',').map((item) => item.trim()).filter(Boolean)) {
    const [sender, mailbox, ...extra] = entry.split('=').map((item) => item.trim().toLowerCase());
    if (
      extra.length > 0 ||
      !sender ||
      !mailbox ||
      !z.email().safeParse(sender).success ||
      !z.email().safeParse(mailbox).success ||
      !authorizedSenders.includes(sender)
    ) {
      throw new Error(
        'Configuração inválida: GMAIL_SIGNATURE_MAILBOXES deve relacionar remetentes autorizados a endereços válidos de caixas do Workspace.'
      );
    }
    gmailSignatureMailboxes[sender] = mailbox;
  }

  return {
    environment: values.NODE_ENV,
    port: values.PORT,
    databaseUrl: values.DATABASE_URL,
    amqpUrl: values.AMQP_URL,
    emailQueue: values.EMAIL_QUEUE,
    retryQueue: values.EMAIL_RETRY_QUEUE,
    deadQueue: values.EMAIL_DEAD_QUEUE,
    googleOAuthClientId: values.GOOGLE_OAUTH_CLIENT_ID,
    googleWorkspaceDomain: values.GOOGLE_WORKSPACE_DOMAIN.toLowerCase(),
    dashboardAllowedUsers,
    authorizedSenders,
    apiAutomationToken: values.API_AUTOMATION_TOKEN || null,
    gmailSignatureMailboxes,
    gmailSignaturesEnabled: values.GOOGLE_GMAIL_SIGNATURES_ENABLED === 'true',
    googleServiceAccountEmail: values.GOOGLE_SERVICE_ACCOUNT_EMAIL || null,
    googleServiceAccountPrivateKey: values.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || null,
    smtpRelayHost: values.SMTP_RELAY_HOST,
    smtpRelayPort: values.SMTP_RELAY_PORT,
    campaignMaxRecipients: values.CAMPAIGN_MAX_RECIPIENTS,
    attachmentMaxFiles: values.CAMPAIGN_ATTACHMENT_MAX_FILES,
    attachmentMaxTotalMb: values.CAMPAIGN_ATTACHMENT_MAX_TOTAL_MB,
    attachmentMaxTotalBytes: values.CAMPAIGN_ATTACHMENT_MAX_TOTAL_MB * 1024 * 1024,
    batchSize: values.BATCH_SIZE,
    senderRecipients24hLimit: values.SENDER_RECIPIENTS_24H_LIMIT,
    orgRecipients10mLimit: values.ORG_RECIPIENTS_10M_LIMIT,
    orgRecipients24hLimit: values.ORG_RECIPIENTS_24H_LIMIT,
    senderBatchDelayMs: values.SENDER_BATCH_DELAY_MS,
    smtpTimeoutMs: values.SMTP_TIMEOUT_MS,
    workerConcurrency: values.WORKER_CONCURRENCY,
    maxAttempts: values.MAX_ATTEMPTS,
    retryDelayMs: values.RETRY_DELAY_MS,
    rateLimitMax: values.RATE_LIMIT_MAX,
    rateLimitWindowSeconds: values.RATE_LIMIT_WINDOW_SECONDS
  };
}
