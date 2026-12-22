import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { File } from 'node:buffer';

const campaign = {
  apiUrl: process.env.API_URL || 'http://localhost:9751/api/campaigns',
  senderEmail: 'mauricioadmin@dominiomauricioteste.com.br',
  recipients: ['mauriciosoaresd@hotmail.com', 'contafict64@gmail.com'],
  subject: 'Atualização da sua campanha',
  text: `Olá, Maria!

Sua solicitação foi recebida.
Em caso de dúvidas, responda a este e-mail.`,
  html: `
  <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6;">
    <h2 style="color: #174ea6;">Olá, Maria!</h2>
    <p>Sua solicitação foi recebida.</p>
    <p>Em caso de dúvidas, responda a este e-mail.</p>
        <img
      src="cid:banner-1@campaign.local"
      alt="Banner"
      style="max-width: 100%; height: auto;"
    >
  </div>
`,
  bannerUrl: 'https://placehold.co/600x400.png?text=Banner+de+Teste',
  // low, normal, urgent
  urgency: 'urgent',
  // Anexos comuns. Limite combinado: 5 arquivos e 15 MB.
  attachments: [
    // Exemplo: './arquivos/relatorio.pdf'
    './scripts/filetest.txt'
  ],
  // Imagens inline aceitam JPG, JPEG e PNG; o Content-ID deve aparecer no HTML como cid:...
  inlineImages: [{ path: './scripts/bannerlocaltest.png', contentId: 'banner-1@campaign.local' }]
  // Exemplo: { path: './imagens/banner.png', contentId: 'banner-1@campaign.local' }
};

// A assinatura Gmail nao e uma opcao por campanha. Configure a integracao no
// servidor; o worker busca a assinatura correspondente a senderEmail.
const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png'
};
const MAX_FILES = 5;
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
const CONTENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}@[A-Za-z0-9.-]{1,190}$/;

function requireCampaignSettings() {
  if (!process.env.API_AUTOMATION_TOKEN || process.env.API_AUTOMATION_TOKEN.length < 32) {
    throw new Error('Defina API_AUTOMATION_TOKEN no .env ou no ambiente (minimo 32 caracteres).');
  }
  if (!campaign.senderEmail) {
    throw new Error('Preencha campaign.senderEmail com um remetente autorizado.');
  }
  if (!campaign.recipients.length) {
    throw new Error('Preencha campaign.recipients com destinatarios de teste controlados.');
  }
  if (!['low', 'normal', 'urgent'].includes(campaign.urgency)) {
    throw new Error('campaign.urgency deve ser low, normal ou urgent.');
  }
  if (!campaign.text && !campaign.html && !campaign.bannerUrl) {
    throw new Error('Informe campaign.text ou campaign.html.');
  }
}

function buildHtml() {
  if (!campaign.bannerUrl) {
    return campaign.html;
  }

  const bannerUrl = new URL(campaign.bannerUrl);
  if (bannerUrl.protocol !== 'https:' || bannerUrl.username || bannerUrl.password) {
    throw new Error('campaign.bannerUrl deve ser uma URL HTTPS publica.');
  }
  const escapedUrl = bannerUrl.href
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const banner = `<p><img src="${escapedUrl}" alt="Banner" style="max-width:100%;height:auto;display:block"></p>`;
  return `${banner}${campaign.html}`;
}

async function addUploadedFile(form, fieldName, filePath, isInline = false) {
  const extension = extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES[extension];
  if (!mimeType || (isInline && !['.jpg', '.jpeg', '.png'].includes(extension))) {
    throw new Error(`Formato de arquivo nao permitido: ${filePath}`);
  }

  const content = await readFile(filePath);
  if (content.length === 0) {
    throw new Error(`Arquivo vazio: ${filePath}`);
  }
  form.append(fieldName, new File([content], basename(filePath), { type: mimeType }));
  return content.length;
}

async function main() {
  requireCampaignSettings();

  const totalFiles = campaign.attachments.length + campaign.inlineImages.length;
  if (totalFiles > MAX_FILES) {
    throw new Error(`Use no maximo ${MAX_FILES} anexos e imagens inline somados.`);
  }
  for (const image of campaign.inlineImages) {
    if (!CONTENT_ID_PATTERN.test(image.contentId)) {
      throw new Error(`Content-ID invalido para a imagem inline: ${image.contentId}`);
    }
  }

  const form = new FormData();
  form.set('senderEmail', campaign.senderEmail);
  form.set('recipients', JSON.stringify(campaign.recipients));
  form.set('subject', campaign.subject);
  form.set('consentConfirmed', 'true');
  form.set('urgency', campaign.urgency);
  form.set('text', campaign.text);
  form.set('html', buildHtml());
  form.set('inlineImageCids', JSON.stringify(campaign.inlineImages.map((image) => image.contentId)));

  let totalBytes = 0;
  for (const filePath of campaign.attachments) {
    totalBytes += await addUploadedFile(form, 'attachments', filePath);
  }
  for (const image of campaign.inlineImages) {
    totalBytes += await addUploadedFile(form, 'inlineImages', image.path, true);
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error('O tamanho combinado dos arquivos excede 15 MB.');
  }

  const idempotencyKey = process.env.IDEMPOTENCY_KEY || randomUUID();
  console.log(`Idempotency-Key: ${idempotencyKey}`);

  const response = await fetch(campaign.apiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.API_AUTOMATION_TOKEN}`,
      'Idempotency-Key': idempotencyKey
    },
    body: form
  });
  const responseBody = await response.text();
  console.log(`HTTP ${response.status}`);
  console.log(responseBody);
  if (!response.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Erro: ${error.message}`);
  process.exitCode = 1;
});
