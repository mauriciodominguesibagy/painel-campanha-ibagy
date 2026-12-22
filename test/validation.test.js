import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCampaignPayload } from '../src/interfaces/http/validation.js';
import { sanitizeCampaignHtml } from '../src/interfaces/http/email-content.js';

const validCampaign = {
  senderEmail: 'notificacoes@example.com',
  recipients: ['one@example.com', 'two@example.com'],
  subject: 'Aviso',
  text: 'Mensagem',
  consentConfirmed: true
};

test('accepts a campaign with valid sender, recipients, content, and consent', () => {
  const result = validateCampaignPayload(validCampaign, 1000);
  assert.equal(result.success, true);
  assert.equal(result.data.urgency, 'normal');
});

test('accepts supported urgency levels and rejects unknown levels', () => {
  for (const urgency of ['low', 'normal', 'urgent']) {
    assert.equal(
      validateCampaignPayload({ ...validCampaign, urgency }, 1000).success,
      true
    );
  }
  const invalid = validateCampaignPayload({
    ...validCampaign,
    urgency: 'immediate'
  }, 1000);
  assert.equal(invalid.success, false);
  assert.match(invalid.error.issues[0].message, /nível de urgência válido/i);
});

test('rejects invalid addresses, missing consent, empty content, and oversized lists', () => {
  const invalidAddress = validateCampaignPayload({
    ...validCampaign,
    recipients: ['bad-address']
  }, 1000);
  assert.equal(invalidAddress.success, false);
  assert.match(invalidAddress.error.issues[0].message, /endereço de e-mail inválido/i);

  const missingConsent = validateCampaignPayload({
    ...validCampaign,
    consentConfirmed: false
  }, 1000);
  assert.equal(missingConsent.success, false);
  assert.match(missingConsent.error.issues[0].message, /confirme/i);

  assert.equal(validateCampaignPayload({
    ...validCampaign,
    text: ''
  }, 1000).success, false);
  assert.equal(validateCampaignPayload({
    ...validCampaign,
    recipients: Array.from({ length: 3 }, (_, index) => `user${index}@example.com`)
  }, 2).success, false);
});

test('sanitizes campaign HTML while retaining safe email formatting and HTTPS banners', () => {
  const html = sanitizeCampaignHtml(
    '<p><strong>Oferta</strong> <span style="color:#d93025;font-size:18px;font-family:Georgia, serif">Vermelho</span> ' +
    '<span style="color:rgb(26, 115, 232)">Azul</span> ' +
    '<span style="color:#ffffff">Cor não permitida</span> <script>alert(1)</script></p>' +
    '<a href="javascript:alert(1)">link</a>' +
    '<img src="https://example.com/banner.jpg" alt="Banner" ' +
    'width="300" ' +
    'style="max-width:100%;height:auto;display:block" ' +
    'onerror="alert(1)">' +
    '<img src="http://example.com/banner.jpg">'
  );
  assert.match(html, /<strong>Oferta<\/strong>/);
  assert.match(html, /<span style="color:#d93025;font-size:18px;font-family:Georgia, serif">Vermelho<\/span>/);
  assert.match(html, /<span style="color:#1a73e8">Azul<\/span>/);
  assert.doesNotMatch(html, /style="color:#ffffff"/);
  assert.match(html, /<span>Cor não permitida<\/span>/);
  assert.doesNotMatch(html, /script|javascript:|onerror|http:\/\/example\.com/);
  assert.match(html, /src="https:\/\/example\.com\/banner\.jpg"/);
  assert.match(html, /alt="Banner"/);
  assert.match(html, /width="300"/);
  assert.match(html, /style="max-width:100%;height:auto;display:block"/);
});

test('preserves safe inline styles on common content tags and strips unsafe CSS', () => {
  const html = sanitizeCampaignHtml(
    '<div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; ' +
    'position: fixed; background-image: url(https://bad.example/image)">Conteúdo</div>' +
    '<h2 style="color: #174ea6;">Título</h2>' +
    '<p style="text-align: center; font-weight: bold">Parágrafo</p>'
  );

  assert.match(
    html,
    /<div style="color:#333;font-family:Arial, sans-serif;line-height:1\.6">Conteúdo<\/div>/
  );
  assert.match(html, /<h2 style="color:#174ea6">Título<\/h2>/);
  assert.match(html, /<p style="text-align:center;font-weight:bold">Parágrafo<\/p>/);
  assert.doesNotMatch(html, /position:|background-image:|bad\.example/);
});

test('allows CID references only when their inline image ID is part of the campaign', () => {
  const contentId = 'c0ffee00-0000-4000-8000-000000000000@campaign.local';
  const html = sanitizeCampaignHtml(
    `<img src="cid:${contentId}" alt="Banner">` +
    '<img src="cid:unapproved@campaign.local" alt="Unknown">',
    [contentId]
  );
  assert.match(html, new RegExp(`src="cid:${contentId}"`));
  assert.doesNotMatch(html, /unapproved@campaign\.local/);
});
// Testa validação e normalização dos campos enviados para criar campanhas.
