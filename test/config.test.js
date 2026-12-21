import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/infrastructure/config.js';

const validEnvironment = {
  DATABASE_URL: 'postgres://user:password@localhost:5432/email_api',
  AMQP_URL: 'amqp://user:password@localhost:5672',
  GOOGLE_OAUTH_CLIENT_ID: 'client-id.apps.googleusercontent.com',
  GOOGLE_WORKSPACE_DOMAIN: 'example.com',
  DASHBOARD_ALLOWED_USERS: 'admin@example.com',
  AUTHORIZED_SENDERS: 'notifications@example.com'
};

test('loads authorized senders and conservative relay limits', () => {
  const config = loadConfig(validEnvironment);
  assert.deepEqual(config.authorizedSenders, ['notifications@example.com']);
  assert.deepEqual(config.dashboardAllowedUsers, ['admin@example.com']);
  assert.equal(config.batchSize, 100);
  assert.equal(config.senderRecipients24hLimit, 8000);
  assert.equal(config.attachmentMaxFiles, 5);
  assert.equal(config.attachmentMaxTotalMb, 15);
  assert.equal(config.attachmentMaxTotalBytes, 15 * 1024 * 1024);
  assert.equal(config.apiAutomationToken, null);
  assert.equal(config.gmailSignaturesEnabled, false);
  assert.deepEqual(config.gmailSignatureMailboxes, {});
});

test('accepts an optional automation token of at least 32 characters', () => {
  const token = 'a'.repeat(32);
  assert.equal(loadConfig({
    ...validEnvironment,
    API_AUTOMATION_TOKEN: ''
  }).apiAutomationToken, null);
  assert.equal(loadConfig({
    ...validEnvironment,
    API_AUTOMATION_TOKEN: token
  }).apiAutomationToken, token);
  assert.throws(() => loadConfig({
    ...validEnvironment,
    API_AUTOMATION_TOKEN: 'too-short'
  }), /Configuração inválida/);
});

test('rejects a sender quota smaller than one BCC batch', () => {
  assert.throws(() => loadConfig({
    ...validEnvironment,
    SENDER_RECIPIENTS_24H_LIMIT: '50'
  }), /Configuração inválida/);
});

test('caps the configured campaign attachment size at 15 MB', () => {
  assert.throws(() => loadConfig({
    ...validEnvironment,
    CAMPAIGN_ATTACHMENT_MAX_TOTAL_MB: '16'
  }), /Configuração inválida/);
});

test('requires service account credentials when Gmail signatures are enabled', () => {
  assert.throws(() => loadConfig({
    ...validEnvironment,
    GOOGLE_GMAIL_SIGNATURES_ENABLED: 'true'
  }), /Configuração inválida/);

  const config = loadConfig({
    ...validEnvironment,
    GOOGLE_GMAIL_SIGNATURES_ENABLED: 'true',
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'mailer@example-project.iam.gserviceaccount.com',
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'test-private-key'
  });
  assert.equal(config.gmailSignaturesEnabled, true);
  assert.equal(
    config.googleServiceAccountEmail,
    'mailer@example-project.iam.gserviceaccount.com'
  );
});

test('maps an authorized sender alias to its Workspace mailbox for signature lookup', () => {
  const config = loadConfig({
    ...validEnvironment,
    AUTHORIZED_SENDERS: 'notifications@example.com,finance@example.com',
    GMAIL_SIGNATURE_MAILBOXES: 'finance@example.com=owner@example.com'
  });
  assert.deepEqual(config.gmailSignatureMailboxes, {
    'finance@example.com': 'owner@example.com'
  });
  assert.throws(() => loadConfig({
    ...validEnvironment,
    GMAIL_SIGNATURE_MAILBOXES: 'unknown@example.com=owner@example.com'
  }), /GMAIL_SIGNATURE_MAILBOXES/);
});
// Testa validação das variáveis de ambiente e configuração dos remetentes.
