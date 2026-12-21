import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmailSignatureProvider } from '../src/infrastructure/google/gmail-signatures.js';

test('reads and caches the Gmail signature for the exact sender alias', async () => {
  const requests = [];
  const provider = createGmailSignatureProvider({
    gmailSignaturesEnabled: true,
    gmailSignatureMailboxes: { 'sender@example.com': 'owner@example.com' },
    googleServiceAccountEmail: 'mailer@example-project.iam.gserviceaccount.com',
    googleServiceAccountPrivateKey: 'private-key'
  }, (subject) => ({
    async request(request) {
      requests.push({ subject, request });
      return {
        data: {
          sendAs: [
            { sendAsEmail: 'sender@example.com', signature: '<p>Signature</p>' },
            { sendAsEmail: 'other@example.com', signature: '<p>Other</p>' }
          ]
        }
      };
    }
  }));

  assert.equal(await provider('sender@example.com'), '<p>Signature</p>');
  assert.equal(await provider('SENDER@example.com'), '<p>Signature</p>');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].subject, 'owner@example.com');
  assert.match(requests[0].request.url, /users\/owner%40example.com\/settings\/sendAs$/);
});

test('fails closed when the sender is not a configured Gmail alias', async () => {
  const provider = createGmailSignatureProvider({
    gmailSignaturesEnabled: true,
    googleServiceAccountEmail: 'mailer@example-project.iam.gserviceaccount.com',
    googleServiceAccountPrivateKey: 'private-key'
  }, () => ({
    async request() {
      return { data: { sendAs: [{ sendAsEmail: 'someone-else@example.com' }] } };
    }
  }));

  await assert.rejects(provider('sender@example.com'), {
    code: 'GMAIL_SEND_AS_ALIAS_NOT_FOUND',
    retryable: false
  });
});

test('fails closed when no signature is configured for the sender', async () => {
  const provider = createGmailSignatureProvider({
    gmailSignaturesEnabled: true,
    googleServiceAccountEmail: 'mailer@example-project.iam.gserviceaccount.com',
    googleServiceAccountPrivateKey: 'private-key'
  }, () => ({
    async request() {
      return { data: { sendAs: [{ sendAsEmail: 'sender@example.com', signature: '' }] } };
    }
  }));

  await assert.rejects(provider('sender@example.com'), {
    code: 'GMAIL_SIGNATURE_NOT_CONFIGURED',
    retryable: false
  });
});

test('returns no signature without contacting Google when disabled', async () => {
  const provider = createGmailSignatureProvider({
    gmailSignaturesEnabled: false
  }, () => {
    throw new Error('Client should not be constructed when disabled');
  });
  assert.equal(await provider('sender@example.com'), '');
});

test('classifies Google permission errors as non-retryable', async () => {
  const provider = createGmailSignatureProvider({
    gmailSignaturesEnabled: true,
    googleServiceAccountEmail: 'mailer@example-project.iam.gserviceaccount.com',
    googleServiceAccountPrivateKey: 'private-key'
  }, () => ({
    async request() {
      const error = new Error('Forbidden');
      error.response = { status: 403 };
      throw error;
    }
  }));

  await assert.rejects(provider('sender@example.com'), {
    code: 'GMAIL_API_403',
    retryable: false
  });
});
// Testa consulta, cache e condições de falha da integração de assinaturas Gmail.
