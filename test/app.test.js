import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createEmailApp } from '../src/interfaces/http/app.js';
import {
  createGoogleAuth,
  isAuthorizedWorkspacePayload
} from '../src/infrastructure/google/auth.js';

test('serves the dashboard configuration and checks service readiness', async (t) => {
  const config = {
    googleOAuthClientId: 'client-id.apps.googleusercontent.com',
    googleWorkspaceDomain: 'example.com',
    dashboardAllowedUsers: ['operator@example.com'],
    authorizedSenders: ['notificacoes@example.com'],
    batchSize: 100,
    campaignMaxRecipients: 50000,
    attachmentMaxFiles: 5,
    attachmentMaxTotalMb: 15,
    attachmentMaxTotalBytes: 15 * 1024 * 1024,
    gmailSignaturesEnabled: false
  };
  const server = createServer(createEmailApp({
    config,
    campaignService: {},
    googleAuth: {
      verifyCredential: async () => ({ email: 'operator@example.com' }),
      requireWorkspaceUser: (req, res, next) => res.status(401).json({ error: 'authentication_required' })
    },
    rateLimitMiddleware: (req, res, next) => next(),
    checkReadiness: async () => true
  }));
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const configResponse = await fetch(`${baseUrl}/api/config`);
  assert.equal(configResponse.status, 200);
  assert.deepEqual(await configResponse.json(), {
    googleClientId: config.googleOAuthClientId,
    workspaceDomain: config.googleWorkspaceDomain,
    batchSize: 100,
    maxRecipients: 50000,
    attachmentMaxFiles: 5,
    attachmentMaxTotalMb: 15,
    attachmentExtensions: [
      '.pdf', '.docx', '.xlsx', '.pptx', '.csv', '.txt', '.jpg', '.jpeg', '.png'
    ],
    gmailSignaturesEnabled: false
  });

  const readiness = await fetch(`${baseUrl}/health/ready`);
  assert.equal(readiness.status, 200);
  const recipients = await fetch(`${baseUrl}/api/campaigns/00000000-0000-0000-0000-000000000000/recipients`);
  assert.equal(recipients.status, 401);
  const dashboard = await fetch(baseUrl);
  assert.match(await dashboard.text(), /Campanhas de e-mail/);
  assert.match(dashboard.headers.get('content-security-policy'), /img-src[^;]*blob:/);
  assert.match(dashboard.headers.get('content-security-policy'), /img-src[^;]*https:/);
});

test('only accepts verified Workspace users explicitly allowed by the dashboard', () => {
  const config = {
    googleWorkspaceDomain: 'example.com',
    dashboardAllowedUsers: ['operator@example.com']
  };
  assert.equal(isAuthorizedWorkspacePayload({
    email: 'operator@example.com',
    email_verified: true,
    hd: 'example.com'
  }, config), true);
  assert.equal(isAuthorizedWorkspacePayload({
    email: 'other@example.com',
    email_verified: true,
    hd: 'example.com'
  }, config), false);
  assert.equal(isAuthorizedWorkspacePayload({
    email: 'operator@example.com',
    email_verified: false,
    hd: 'example.com'
  }, config), false);
  assert.equal(isAuthorizedWorkspacePayload({
    email: 'operator@external.example',
    email_verified: true,
    hd: 'external.example'
  }, config), false);
});

test('preserves local inline images through campaign upload and sanitization', async (t) => {
  const contentId = 'c0ffee00-0000-4000-8000-000000000000@campaign.local';
  let savedCampaign;
  const config = {
    authorizedSenders: ['sender@example.com'],
    campaignMaxRecipients: 100,
    batchSize: 100,
    attachmentMaxFiles: 5,
    attachmentMaxTotalBytes: 15 * 1024 * 1024
  };
  const server = createServer(createEmailApp({
    config,
    campaignService: {
      async createCampaign(campaign) {
        savedCampaign = campaign;
        return { id: 'campaign-id', batchCount: 1, duplicateRequest: false };
      }
    },
    googleAuth: {
      requireWorkspaceUser: (req, res, next) => {
        req.user = { email: 'operator@example.com' };
        next();
      }
    },
    rateLimitMiddleware: (req, res, next) => next(),
    checkReadiness: async () => true
  }));
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const form = new FormData();
  form.set('senderEmail', 'sender@example.com');
  form.set('recipients', JSON.stringify(['customer@example.com']));
  form.set('subject', 'Local image test');
  form.set('urgency', 'urgent');
  form.set('text', '');
  form.set('html', `<p>Notice</p><img src="cid:${contentId}" alt="Banner">`);
  form.set('consentConfirmed', 'true');
  form.set('inlineImageCids', JSON.stringify([contentId]));
  form.append('inlineImages', new Blob(['image bytes'], { type: 'image/png' }), 'banner.png');

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/campaigns`, {
    method: 'POST',
    headers: { 'idempotency-key': 'inline-image-test-01' },
    body: form
  });

  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.urgency, 'urgent');
  assert.equal(savedCampaign.urgency, 'urgent');
  assert.match(savedCampaign.html, new RegExp(`src="cid:${contentId}"`));
  assert.equal(savedCampaign.attachments.length, 1);
  assert.equal(savedCampaign.attachments[0].contentId, contentId);
  assert.deepEqual(savedCampaign.attachments[0].content, Buffer.from('image bytes'));
});

test('automation token can create campaigns but cannot access campaign reads', async (t) => {
  const token = 'automation-secret-'.padEnd(43, 'x');
  let savedCampaign;
  const config = {
    googleOAuthClientId: 'client-id.apps.googleusercontent.com',
    googleWorkspaceDomain: 'example.com',
    dashboardAllowedUsers: ['operator@example.com'],
    apiAutomationToken: token,
    authorizedSenders: ['sender@example.com'],
    campaignMaxRecipients: 100,
    batchSize: 100,
    attachmentMaxFiles: 5,
    attachmentMaxTotalBytes: 15 * 1024 * 1024
  };
  const server = createServer(createEmailApp({
    config,
    campaignService: {
      async createCampaign(campaign) {
        savedCampaign = campaign;
        return { id: 'automation-campaign', batchCount: 1, duplicateRequest: false };
      }
    },
    googleAuth: createGoogleAuth(config),
    rateLimitMiddleware: (req, res, next) => next(),
    checkReadiness: async () => true
  }));
  await new Promise((resolve) => server.listen(0, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'automation-create-001'
  };

  const createResponse = await fetch(`${baseUrl}/api/campaigns`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      senderEmail: 'sender@example.com',
      recipients: ['recipient@example.com'],
      subject: 'Automation test',
      text: 'Test message',
      consentConfirmed: true
    })
  });
  assert.equal(createResponse.status, 202);
  assert.equal(savedCampaign.createdBy, 'api-automation');

  const readResponse = await fetch(`${baseUrl}/api/campaigns`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  assert.equal(readResponse.status, 401);
});
// Testa endpoints essenciais do painel e a autorização baseada no Google Workspace.
