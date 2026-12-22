/** Controla login, criação de campanhas e renderização do dashboard no navegador. */
let googleCredential = '';
let config = null;
let refreshTimer = null;
let campaignRequestKey = crypto.randomUUID();
let demoMode = false;
let demoCampaigns = [];
let recipientPageRequestId = 0;
let inlineImageFiles = [];
let savedEditorRange = null;
let selectedEditorImage = null;
let activeEditorTextColor = null;
let auditRecipientCursor = null;
let auditDeadLetterCursor = null;
let auditRecipients = [];
let auditDeadLetters = [];
let auditLoading = false;
let auditRequestId = 0;
const SESSION_CREDENTIAL_KEY = 'campaign-dashboard.google-credential';
const EDITOR_TEXT_COLOR_RGB = new Map([
  ['#000000', 'rgb(0, 0, 0)'],
  ['#d93025', 'rgb(217, 48, 37)'],
  ['#1a73e8', 'rgb(26, 115, 232)'],
  ['#188038', 'rgb(24, 128, 56)'],
  ['#f29900', 'rgb(242, 153, 0)']
]);
const EDITOR_TEXT_COLORS = new Set(EDITOR_TEXT_COLOR_RGB.keys());
const EDITOR_FONT_SIZES = new Set(['12px', '14px', '16px', '18px', '24px', '32px']);
const EDITOR_FONT_FAMILIES = new Map([
  ['arial,sans-serif', 'Arial, sans-serif'],
  ['georgia,serif', 'Georgia, serif'],
  ['tahoma,sans-serif', 'Tahoma, sans-serif'],
  ['trebuchet ms,sans-serif', 'Trebuchet MS, sans-serif'],
  ['verdana,sans-serif', 'Verdana, sans-serif']
]);

/** Atalho para acessar elementos do DOM pelo identificador do HTML. */
const byId = (id) => document.getElementById(id);

const API_ERROR_MESSAGES = {
  authentication_required: 'Entre com sua conta corporativa para continuar.',
  invalid_workspace_credential: 'A credencial do Google é inválida ou expirou. Entre novamente.',
  invalid_google_credential: 'A credencial do Google enviada é inválida.',
  quota_data_unavailable: 'Não foi possível carregar os dados de cotas. Tente novamente.',
  campaign_data_unavailable: 'Não foi possível carregar os dados da campanha. Tente novamente.',
  dispatch_audit_unavailable: 'Não foi possível carregar a auditoria. Tente novamente.',
  campaign_not_found: 'A campanha solicitada não foi encontrada.',
  invalid_recipient_status: 'O filtro de status dos destinatários é inválido.',
  invalid_recipient_cursor: 'Não foi possível continuar a lista de destinatários. Atualize a lista e tente novamente.',
  invalid_audit_cursor: 'Não foi possível continuar a auditoria. Atualize os dados e tente novamente.',
  invalid_page_limit: 'O tamanho da página solicitado é inválido.',
  invalid_recipient_id: 'O identificador do destinatário é inválido.',
  recipient_not_found: 'O destinatário não foi encontrado.',
  recipient_not_resendable: 'Este destinatário não está em uma falha que possa ser reenviada.',
  recipient_resend_in_progress: 'O lote está sendo publicado. Atualize a auditoria e tente novamente.',
  recipient_resend_unavailable: 'Não foi possível enfileirar o reenvio. Tente novamente.',
  valid_idempotency_key_required: 'Não foi possível identificar a solicitação com segurança. Atualize a página e tente novamente.',
  sender_not_authorized: 'O remetente selecionado não está autorizado.',
  too_many_unique_recipients: 'A campanha excede o limite de destinatários únicos.',
  idempotency_key_reused: 'Esta solicitação já foi usada com dados diferentes. Revise a campanha e tente novamente.',
  campaign_create_failed: 'Não foi possível registrar a campanha. Tente novamente.',
  invalid_json: 'O conteúdo enviado está em um formato inválido.',
  payload_too_large: 'A solicitação excede o tamanho máximo permitido.',
  internal_error: 'Ocorreu um erro interno. Tente novamente mais tarde.',
  rate_limit_exceeded: 'Muitas solicitações em pouco tempo. Aguarde e tente novamente.',
  temporarily_unavailable: 'O serviço está temporariamente indisponível. Tente novamente.',
  attachment_limits_exceeded: 'Os anexos excedem a quantidade ou o tamanho máximo permitido.',
  invalid_campaign_upload: 'Não foi possível ler os anexos enviados. Confira os arquivos e tente novamente.',
  too_many_attachments: 'A campanha excede a quantidade máxima de anexos.',
  invalid_attachment: 'Um dos anexos está vazio ou inválido.',
  unsupported_attachment_type: 'Um dos anexos tem um tipo de arquivo não permitido.'
};

/** Converte códigos da API e detalhes de validação em mensagens para o operador. */
function getApiErrorMessage(body) {
  if (body?.error === 'invalid_campaign' && Array.isArray(body.details)) {
    const fieldLabels = {
      senderEmail: 'Remetente',
      recipients: 'Destinatários',
      subject: 'Assunto',
      text: 'Mensagem em texto',
      html: 'Mensagem HTML',
      consentConfirmed: 'Autorização'
    };
    const details = body.details.map(({ field, message }) => {
      const fieldName = field.split('.')[0];
      const label = fieldLabels[fieldName] || 'Dados da campanha';
      return `${label}: ${message}`;
    });
    return `Confira os dados da campanha. ${details.join(' ')}`;
  }
  if (typeof body?.message === 'string') {
    return body.message;
  }
  return API_ERROR_MESSAGES[body?.error] || 'Não foi possível concluir a solicitação. Tente novamente.';
}

/** Callback do Google Identity Services: autentica o operador e abre o dashboard real. */
window.handleGoogleCredential = async ({ credential }) => {
  const error = byId('login-error');
  error.textContent = '';
  try {
    const response = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential })
    });
    if (!response.ok) {
      throw new Error('A conta Google não foi autorizada para este painel.');
    }
    const { user } = await response.json();
    await activateAuthenticatedSession(user, credential);
  } catch (requestError) {
    error.textContent = requestError.message;
  }
};

/** Abre o dashboard e guarda o token somente durante a sessão desta aba. */
async function activateAuthenticatedSession(user, credential) {
  sessionStorage.setItem(SESSION_CREDENTIAL_KEY, credential);
  googleCredential = credential;
  demoMode = false;
  byId('user-name').textContent = user.name || user.email;
  byId('login-view').classList.add('hidden');
  byId('dashboard').classList.remove('hidden');
  byId('demo-notice').classList.add('hidden');
  byId('refresh').classList.remove('hidden');
  byId('open-audit').classList.remove('hidden');
  byId('dispatch-audit').classList.add('hidden');
  byId('sign-out').classList.remove('hidden');
  byId('sign-out').textContent = 'Sair';
  setCampaignFormDisabled(false);
  await loadSenders();
  await refreshDashboard();
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  refreshTimer = setInterval(refreshDashboard, 10000);
}

/** Restaura a sessão da aba após recarregar, validando novamente o token na API. */
async function restoreAuthenticatedSession() {
  const credential = sessionStorage.getItem(SESSION_CREDENTIAL_KEY);
  if (!credential) {
    return;
  }

  try {
    const response = await fetch('/api/me', {
      headers: { authorization: `Bearer ${credential}` }
    });
    if (response.status === 401) {
      sessionStorage.removeItem(SESSION_CREDENTIAL_KEY);
      byId('login-error').textContent = 'Sua sessão expirou. Entre novamente.';
      return;
    }
    if (!response.ok) {
      throw new Error('Não foi possível validar a sessão salva.');
    }
    const { user } = await response.json();
    await activateAuthenticatedSession(user, credential);
  } catch (error) {
    byId('login-error').textContent = error.message ||
      'Não foi possível restaurar a sessão. Tente entrar novamente.';
  }
}

/** Mostra dados fictícios e mantém todos os controles de envio desabilitados. */
function showDemoPreview() {
  const demo = createDemoDashboardData();
  demoMode = true;
  googleCredential = '';
  sessionStorage.removeItem(SESSION_CREDENTIAL_KEY);
  clearInlineEmailImages();
  demoCampaigns = demo.campaigns;
  byId('user-name').textContent = 'Demonstração';
  byId('login-view').classList.add('hidden');
  byId('dashboard').classList.remove('hidden');
  byId('demo-notice').classList.remove('hidden');
  byId('refresh').classList.add('hidden');
  byId('open-audit').classList.add('hidden');
  byId('dispatch-audit').classList.add('hidden');
  clearDispatchAudit();
  byId('sign-out').classList.remove('hidden');
  byId('sign-out').textContent = 'Sair da demonstração';
  byId('dashboard-error').textContent = '';
  byId('login-error').textContent = '';
  populateDemoForm(demo.quotas.senders);
  setCampaignFormDisabled(true);
  renderQuotas(demo.quotas);
  renderCampaigns(demo.campaigns);
}

/** Gera métricas e campanhas de exemplo sem consultar serviços ou dados reais. */
function createDemoDashboardData() {
  const now = Date.now();
  const senders = [
    {
      email: 'financeiro@example.com',
      recipients24hUsed: 1840,
      recipients24hLimit: 8000,
      recipients24hRemaining: 6160,
      smtpTransactions24h: 32,
      nextQuotaReleaseAt: new Date(now + 42 * 60 * 1000).toISOString(),
      campaigns24h: { total: 4, queued: 1, processing: 1, completed: 2, partial: 0, failed: 0 },
      recipients24h: { accepted: 1250, rejected: 4, pending: 180 },
      isSending: true,
      delayRemainingSeconds: 3
    },
    {
      email: 'vendas@example.com',
      recipients24hUsed: 520,
      recipients24hLimit: 8000,
      recipients24hRemaining: 7480,
      smtpTransactions24h: 9,
      nextQuotaReleaseAt: new Date(now + 3 * 60 * 60 * 1000).toISOString(),
      campaigns24h: { total: 2, queued: 0, processing: 0, completed: 1, partial: 1, failed: 0 },
      recipients24h: { accepted: 490, rejected: 3, pending: 0 },
      isSending: false,
      delayRemainingSeconds: 0
    }
  ];
  return {
    quotas: {
      organization: {
        recipients10mUsed: 1250,
        recipients10mLimit: 250000,
        recipients24hUsed: 18400,
        recipients24hLimit: 4000000
      },
      senderBatchDelayMs: 5000,
      senders
    },
    campaigns: [
      {
        id: 'demo-campaign-1',
        sender_email: 'financeiro@example.com',
        subject: 'Comunicado de demonstração',
        status: 'processing',
        total_recipients: 250,
        accepted_recipients: 100,
        rejected_recipients: 0,
        pending_recipients: 150,
        created_at: new Date(now - 12 * 60 * 1000).toISOString(),
        batches: [
          { batch_number: 1, status: 'accepted', accepted_recipients: 100, recipient_count: 100 },
          { batch_number: 2, status: 'sending', accepted_recipients: 0, recipient_count: 100 },
          { batch_number: 3, status: 'queued', accepted_recipients: 0, recipient_count: 50 }
        ],
        recipientExamples: [
          { email: 'cliente1@example.net', status: 'accepted', batch_number: 1 },
          { email: 'cliente2@example.net', status: 'processing', batch_number: 2 },
          { email: 'cliente3@example.net', status: 'queued', batch_number: 2 },
          { email: 'cliente4@example.net', status: 'rejected', batch_number: 1, failure_code: 'SMTP_550' }
        ]
      },
      {
        id: 'demo-campaign-2',
        sender_email: 'vendas@example.com',
        subject: 'Atualização de cadastro (exemplo)',
        status: 'completed',
        total_recipients: 80,
        accepted_recipients: 80,
        rejected_recipients: 0,
        pending_recipients: 0,
        created_at: new Date(now - 90 * 60 * 1000).toISOString(),
        batches: [
          { batch_number: 1, status: 'accepted', accepted_recipients: 80, recipient_count: 80 }
        ],
        recipientExamples: [
          { email: 'cliente5@example.net', status: 'accepted', batch_number: 1 },
          { email: 'cliente6@example.net', status: 'accepted', batch_number: 1 }
        ]
      }
    ]
  };
}

/** Preenche os campos de formulário com exemplos usados apenas na demonstração. */
function populateDemoForm(senders) {
  const form = byId('campaign-form');
  const select = byId('sender-email');
  select.replaceChildren();
  for (const sender of senders) {
    const option = document.createElement('option');
    option.value = sender.email;
    option.textContent = sender.email;
    select.append(option);
  }
  form.elements.senderEmail.value = senders[0].email;
  form.elements.subject.value = 'Comunicado de demonstração';
  form.elements.recipients.value = 'cliente1@example.net\ncliente2@example.net\ncliente3@example.net';
  byId('email-editor').innerHTML = '<p>Esta é uma mensagem de exemplo. Nenhum e-mail será enviado.</p>';
  syncEmailContent();
  form.elements.consentConfirmed.checked = true;
  updateEstimate();
}

/** Ativa ou bloqueia todos os controles do formulário de campanha. */
function setCampaignFormDisabled(disabled) {
  byId('campaign-form').querySelectorAll('input, textarea, select, button')
    .forEach((control) => { control.disabled = disabled; });
  byId('email-editor').contentEditable = String(!disabled);
}

/** Retém somente formatação e links/imagens HTTPS compatíveis com o editor de e-mail. */
function sanitizeEditorHtml(html) {
  const allowedTags = new Set([
    'A', 'BLOCKQUOTE', 'BR', 'DIV', 'EM', 'FONT', 'H1', 'H2', 'H3', 'IMG', 'LI',
    'OL', 'P', 'SPAN', 'STRONG', 'U', 'UL'
  ]);
  const source = new DOMParser().parseFromString(html, 'text/html');
  const clean = document.createElement('div');

  function copyNode(node, parent) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(document.createTextNode((node.textContent || '').replace(/\u200b/g, '')));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }
    const tagName = node.tagName;
    if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'SVG', 'MATH'].includes(tagName)) {
      return;
    }
    if (!allowedTags.has(tagName)) {
      for (const child of node.childNodes) {
        copyNode(child, parent);
      }
      return;
    }

    const element = document.createElement(tagName === 'FONT' ? 'span' : tagName.toLowerCase());
    if (tagName === 'A') {
      const href = safeEmailUrl(node.getAttribute('href'), true);
      if (href) {
        element.setAttribute('href', href);
      }
      const title = node.getAttribute('title');
      if (title) {
        element.setAttribute('title', title.slice(0, 200));
      }
    } else if (tagName === 'SPAN') {
      const style = sanitizeEditorInlineStyle(node);
      if (style) {
        element.setAttribute('style', style);
      }
    } else if (tagName === 'FONT') {
      const color = normalizeEditorTextColor(node.getAttribute('color'));
      if (color && EDITOR_TEXT_COLORS.has(color)) {
        element.setAttribute('style', `color:${color}`);
      }
    } else if (tagName === 'IMG') {
      const source = node.getAttribute('src') || '';
      const localImage = inlineImageFiles.find((item) => item.objectUrl === source);
      const src = localImage ? `cid:${localImage.contentId}` : safeEmailUrl(source, false);
      if (!src || (src.startsWith('cid:') && !localImage)) {
        return;
      }
      element.setAttribute('src', src);
      element.setAttribute('alt', (node.getAttribute('alt') || '').slice(0, 300));
      element.setAttribute('style', 'max-width:100%;height:auto;display:block');
      const width = Number(node.getAttribute('width'));
      if ([150, 300, 450, 600].includes(width)) {
        element.setAttribute('width', String(width));
      }
    }
    for (const child of node.childNodes) {
      copyNode(child, element);
    }
    parent.append(element);
  }

  for (const child of source.body.childNodes) {
    copyNode(child, clean);
  }
  return clean.innerHTML;
}

function sanitizeEditorInlineStyle(node) {
  const declarations = [];
  const color = normalizeEditorTextColor(node.style.color);
  if (color) {
    declarations.push(`color:${color}`);
  }
  const fontSize = node.style.fontSize.toLowerCase();
  if (EDITOR_FONT_SIZES.has(fontSize)) {
    declarations.push(`font-size:${fontSize}`);
  }
  const fontFamily = EDITOR_FONT_FAMILIES.get(
    node.style.fontFamily.toLowerCase().replace(/["'\s]/g, '')
  );
  if (fontFamily) {
    declarations.push(`font-family:${fontFamily}`);
  }
  return declarations.join(';');
}

/** Valida links e imagens sem permitir esquemas executáveis ou URLs relativas. */
function safeEmailUrl(value, allowMailto) {
  if (!value) {
    return '';
  }
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' || (allowMailto && url.protocol === 'mailto:')) {
      return url.href;
    }
  } catch {
    return '';
  }
  return '';
}

/** Gera as partes HTML e texto simples a partir do conteúdo visual do editor. */
function syncEmailContent() {
  const editor = byId('email-editor');
  const usedInlineCids = new Set(
    [...editor.querySelectorAll('img[data-inline-content-id]')]
      .map((image) => image.dataset.inlineContentId)
  );
  inlineImageFiles = inlineImageFiles.filter((image) => {
    if (usedInlineCids.has(image.contentId)) {
      return true;
    }
    URL.revokeObjectURL(image.objectUrl);
    return false;
  });
  const html = sanitizeEditorHtml(editor.innerHTML);
  const text = (editor.innerText || editor.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '')
    .trim();
  byId('campaign-form').elements.text.value = text;
  byId('campaign-form').elements.html.value = html;
}

function applyEditorTextColor(color) {
  if (!EDITOR_TEXT_COLORS.has(color)) {
    return;
  }
  activeEditorTextColor = color;
  updateActiveTextColorButton();
  applyEditorTextStyle({ color });
}

function applyEditorTextStyle(style) {
  const editor = byId('email-editor');
  const selection = window.getSelection();
  const currentRange = getToolbarEditorRange(selection);
  const range = savedEditorRange && editor.contains(savedEditorRange.commonAncestorContainer)
    ? savedEditorRange
    : currentRange;
  const declarations = Object.entries(style);
  const createStyledSpan = () => {
    const span = document.createElement('span');
    for (const [property, value] of declarations) {
      span.style.setProperty(property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`), value);
    }
    return span;
  };

  if (range && !range.collapsed) {
    const fragment = range.extractContents();
    wrapTextNodesWithStyle(fragment, declarations);
    range.insertNode(fragment);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  } else {
    const insertionRange = range || document.createRange();
    if (!range) {
      insertionRange.selectNodeContents(editor);
      insertionRange.collapse(false);
    }
    const marker = document.createTextNode('\u200b');
    const span = createStyledSpan();
    span.append(marker);
    insertionRange.insertNode(span);
    const caret = document.createRange();
    caret.setStart(marker, 1);
    caret.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(caret);
  }

  savedEditorRange = null;
  editor.focus();
  campaignRequestKey = crypto.randomUUID();
  syncEmailContent();
  updateAttachmentEstimate();
  byId('campaign-message').textContent = '';
}

function wrapTextNodesWithStyle(parent, declarations) {
  for (const child of [...parent.childNodes]) {
    if (child.nodeType === Node.TEXT_NODE && child.textContent) {
      const span = document.createElement('span');
      for (const [property, value] of declarations) {
        span.style.setProperty(property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`), value);
      }
      child.replaceWith(span);
      span.append(child);
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      wrapTextNodesWithStyle(child, declarations);
    }
  }
}

function getToolbarEditorRange(selection = window.getSelection()) {
  const editor = byId('email-editor');
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  return range &&
    (range.commonAncestorContainer === editor || editor.contains(range.commonAncestorContainer))
    ? range
    : null;
}

function applyFontSize() {
  const fontSize = byId('font-size').value;
  if (EDITOR_FONT_SIZES.has(fontSize)) {
    applyEditorTextStyle({ fontSize });
  }
}

function applyFontFamily() {
  const fontFamily = EDITOR_FONT_FAMILIES.get(byId('font-family').value.toLowerCase());
  if (fontFamily) {
    applyEditorTextStyle({ fontFamily });
  }
}

function normalizeEditorTextColor(value) {
  const normalized = String(value || '').trim().toLowerCase();
  for (const [hex, rgb] of EDITOR_TEXT_COLOR_RGB) {
    if (normalized === hex || normalized === rgb) {
      return hex;
    }
  }
  return '';
}

function updateActiveTextColorButton() {
  byId('editor-toolbar').querySelectorAll('[data-editor-action="text-color"]')
    .forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.color === activeEditorTextColor));
    });
}

/** Insere um banner HTTPS na posição atual do cursor no editor. */
function insertEmailBanner() {
  const selection = window.getSelection();
  const editor = byId('email-editor');
  const selectionRange = getToolbarEditorRange(selection);
  const range = savedEditorRange && editor.contains(savedEditorRange.commonAncestorContainer)
    ? savedEditorRange
    : selectionRange
      ? selectionRange.cloneRange()
    : null;
  const source = window.prompt('URL HTTPS pública do banner:');
  if (!source) {
    return;
  }
  const url = safeEmailUrl(source, false);
  if (!url) {
    byId('campaign-message').textContent = 'O banner precisa usar uma URL HTTPS válida.';
    return;
  }
  const image = document.createElement('img');
  image.src = url;
  image.alt = window.prompt('Texto alternativo do banner:', 'Imagem da campanha') || '';
  image.width = getSelectedImageWidth();
  insertNodeAtEditorPosition(image, range);
  selectedEditorImage = image;
  syncEmailContent();
}

/** Abre o seletor de imagens locais sem inserir o arquivo como anexo comum. */
function chooseLocalEmailImage() {
  const editor = byId('email-editor');
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  savedEditorRange = range &&
    (range.commonAncestorContainer === editor || editor.contains(range.commonAncestorContainer))
    ? range.cloneRange()
    : null;
  const picker = byId('inline-image-picker');
  picker.value = '';
  picker.click();
}

/** Insere imagem local com URL temporária de prévia e referência CID para o envio. */
function addLocalEmailImage(file) {
  const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
  if (!['.jpg', '.jpeg', '.png'].includes(extension)) {
    savedEditorRange = null;
    byId('campaign-message').textContent = 'Escolha uma imagem JPG ou PNG válida.';
    return;
  }

  const attachments = [...byId('attachments').files];
  const selectedBytes = attachments.reduce((total, item) => total + item.size, 0) +
    inlineImageFiles.reduce((total, item) => total + item.file.size, 0) + file.size;
  const maxFiles = config?.attachmentMaxFiles || 5;
  const maxBytes = (config?.attachmentMaxTotalMb || 15) * 1024 * 1024;
  if (attachments.length + inlineImageFiles.length + 1 > maxFiles || selectedBytes > maxBytes) {
    savedEditorRange = null;
    byId('campaign-message').textContent =
      `Imagens e anexos juntos devem respeitar o limite de ${maxFiles} arquivos e ${formatFileSize(maxBytes)}.`;
    return;
  }

  const contentId = `${crypto.randomUUID()}@campaign.local`;
  let objectUrl;
  try {
    objectUrl = URL.createObjectURL(file);
  } catch (error) {
    savedEditorRange = null;
    byId('campaign-message').textContent = `Não foi possível carregar a imagem: ${error.message}`;
    return;
  }
  inlineImageFiles.push({ file, contentId, objectUrl });

  const image = document.createElement('img');
  image.src = objectUrl;
  image.alt = file.name;
  image.width = getSelectedImageWidth();
  image.dataset.inlineContentId = contentId;
  insertNodeAtEditorPosition(image, savedEditorRange);
  savedEditorRange = null;
  selectedEditorImage = image;
  syncEmailContent();
  updateAttachmentEstimate();
  byId('campaign-message').textContent = '';
}

function getSelectedImageWidth() {
  const width = Number(byId('image-size').value);
  return [150, 300, 450, 600].includes(width) ? width : 600;
}

function resizeSelectedEditorImage() {
  if (!selectedEditorImage || !byId('email-editor').contains(selectedEditorImage)) {
    return;
  }
  selectedEditorImage.width = getSelectedImageWidth();
  syncEmailContent();
}

function insertNodeAtEditorPosition(node, savedRange = null) {
  const editor = byId('email-editor');
  const selection = window.getSelection();
  const range = savedRange &&
    (savedRange.commonAncestorContainer === editor || editor.contains(savedRange.commonAncestorContainer))
    ? savedRange
    : selection?.rangeCount &&
      (selection.getRangeAt(0).commonAncestorContainer === editor ||
       editor.contains(selection.getRangeAt(0).commonAncestorContainer))
      ? selection.getRangeAt(0)
      : null;

  if (range) {
    range.deleteContents();
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  } else {
    editor.append(node);
    const rangeAtEnd = document.createRange();
    rangeAtEnd.selectNodeContents(editor);
    rangeAtEnd.collapse(false);
    selection?.removeAllRanges();
    selection?.addRange(rangeAtEnd);
  }
  editor.focus();
}

/** Libera prévias blob e limpa imagens locais associadas ao editor. */
function clearInlineEmailImages() {
  for (const image of inlineImageFiles) {
    URL.revokeObjectURL(image.objectUrl);
  }
  inlineImageFiles = [];
  savedEditorRange = null;
  selectedEditorImage = null;
  byId('email-editor').querySelectorAll('img[src^="blob:"]').forEach((image) => image.remove());
}

/** Cria um link seguro sobre o texto selecionado no editor. */
function insertEmailLink() {
  const value = window.prompt('URL HTTPS ou endereço de e-mail do link:');
  if (!value) {
    return;
  }
  const url = safeEmailUrl(value, true);
  if (!url) {
    byId('campaign-message').textContent = 'Informe um link HTTPS ou mailto válido.';
    return;
  }
  byId('email-editor').focus();
  document.execCommand('createLink', false, url);
  syncEmailContent();
}

/** Centraliza chamadas autenticadas à API e encerra sessão quando o token expira. */
async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.headers || {}),
      authorization: `Bearer ${googleCredential}`
    }
  });
  if (response.status === 401) {
    signOut('Sua sessão Google expirou. Entre novamente.');
    throw new Error('Autenticação expirada.');
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(getApiErrorMessage(body));
  }
  return body;
}

/** Carrega configuração pública e inicializa o botão de login do Google. */
async function initialize() {
  try {
    config = await fetch('/api/config').then((response) => response.json());
    updateAttachmentEstimate();
    byId('signature-status').textContent = config.gmailSignaturesEnabled
      ? 'A assinatura HTML configurada no Gmail do remetente será acrescentada automaticamente.'
      : 'Assinatura automática do Gmail desativada; use o campo HTML para incluir uma assinatura nesta campanha.';
    const waitForGoogle = setInterval(() => {
      if (!window.google?.accounts?.id) {
        return;
      }
      clearInterval(waitForGoogle);
      window.google.accounts.id.initialize({
        client_id: config.googleClientId,
        callback: window.handleGoogleCredential,
        hd: config.workspaceDomain,
        auto_select: false,
        cancel_on_tap_outside: true
      });
      window.google.accounts.id.renderButton(byId('google-button'), {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: 'signin_with',
        shape: 'rectangular',
        width: 280
      });
    }, 100);
    setTimeout(() => clearInterval(waitForGoogle), 15000);
    await restoreAuthenticatedSession();
  } catch {
    byId('login-error').textContent = 'Não foi possível carregar a configuração do login Google.';
  }
}

/** Carrega a lista de remetentes autorizados para o seletor do formulário. */
async function loadSenders() {
  const result = await api('/api/senders');
  const select = byId('sender-email');
  select.replaceChildren();
  for (const sender of result.senders) {
    const option = document.createElement('option');
    option.value = sender;
    option.textContent = sender;
    select.append(option);
  }
}

/** Atualiza as cotas e campanhas visíveis sem bloquear a interface. */
async function refreshDashboard() {
  if (!googleCredential) {
    return;
  }
  try {
    const [quotas, campaignResult] = await Promise.all([
      api('/api/quotas'),
      api('/api/campaigns')
    ]);
    renderQuotas(quotas);
    renderCampaigns(campaignResult.campaigns);
    byId('dashboard-error').textContent = '';
  } catch (error) {
    if (googleCredential) {
      byId('dashboard-error').textContent = error.message;
    }
  }
}

/** Abre a auditoria e consulta o resumo, destinatários e eventos dead-letter. */
async function loadDispatchAudit(append = null) {
  if (!googleCredential || demoMode || auditLoading) {
    return;
  }
  if (append === 'recipients' && !auditRecipientCursor) {
    return;
  }
  if (append === 'deadLetters' && !auditDeadLetterCursor) {
    return;
  }

  auditLoading = true;
  const requestId = ++auditRequestId;
  byId('refresh-audit').disabled = true;
  byId('load-more-recipients').disabled = true;
  byId('load-more-dead-letters').disabled = true;
  byId('audit-message').textContent = append ? 'Carregando mais resultados…' : 'Carregando auditoria…';
  byId('audit-error').textContent = '';

  const params = new URLSearchParams({
    status: byId('audit-status-filter').value,
    limit: '100'
  });
  if (append === 'recipients') {
    params.set('recipientCursor', auditRecipientCursor);
  } else if (append === 'deadLetters') {
    params.set('deadLetterCursor', auditDeadLetterCursor);
  }

  try {
    const result = await api(`/api/audit/dispatches?${params}`);
    if (requestId !== auditRequestId || !googleCredential) {
      return;
    }
    renderAuditSummary(result.summary, result.deadLetterQueue);

    if (append === null || append === 'recipients') {
      auditRecipients = append === null
        ? result.recipients.recipients
        : [...auditRecipients, ...result.recipients.recipients];
      auditRecipientCursor = result.recipients.hasMore ? result.recipients.nextCursor : null;
      renderAuditRecipients();
    }
    if (append === null || append === 'deadLetters') {
      auditDeadLetters = append === null
        ? result.deadLetters.events
        : [...auditDeadLetters, ...result.deadLetters.events];
      auditDeadLetterCursor = result.deadLetters.hasMore ? result.deadLetters.nextCursor : null;
      renderAuditDeadLetters();
    }

    byId('audit-message').textContent = 'Auditoria atualizada.';
  } catch (error) {
    if (requestId !== auditRequestId || !googleCredential) {
      return;
    }
    byId('audit-error').textContent = error.message;
    byId('audit-message').textContent = '';
  } finally {
    if (requestId === auditRequestId) {
      auditLoading = false;
      byId('refresh-audit').disabled = false;
      byId('load-more-recipients').disabled = false;
      byId('load-more-dead-letters').disabled = false;
    }
  }
}

/** Descarta do DOM os dados operacionais quando a sessão termina ou vira demonstração. */
function clearDispatchAudit() {
  auditRequestId += 1;
  auditLoading = false;
  auditRecipientCursor = null;
  auditDeadLetterCursor = null;
  auditRecipients = [];
  auditDeadLetters = [];
  byId('refresh-audit').disabled = false;
  byId('load-more-recipients').disabled = false;
  byId('load-more-dead-letters').disabled = false;
  byId('audit-summary').replaceChildren();
  byId('audit-recipients').replaceChildren();
  byId('audit-dead-letters').replaceChildren();
  byId('audit-status-filter').value = 'all';
  byId('dead-letter-queue-count').textContent = '';
  byId('audit-message').textContent = '';
  byId('audit-error').textContent = '';
}

/** Renderiza contagens gerais e a quantidade viva de mensagens na fila dead-letter. */
function renderAuditSummary(summary, deadLetterQueue) {
  const container = byId('audit-summary');
  container.replaceChildren();
  const values = [
    ['Na fila', summary.queued],
    ['Enviando', summary.processing],
    ['Aceitos pelo relay', summary.accepted],
    ['Rejeitados', summary.rejected],
    ['Aguardando em campaign.dead', deadLetterQueue.messagesReady]
  ];
  for (const [label, value] of values) {
    const card = document.createElement('article');
    card.className = 'audit-summary-card';
    const title = document.createElement('span');
    title.textContent = label;
    const count = document.createElement('strong');
    count.textContent = formatNumber(value);
    card.append(title, count);
    container.append(card);
  }
  byId('dead-letter-queue-count').textContent =
    `${formatNumber(deadLetterQueue.messagesReady)} aguardando · ${formatNumber(deadLetterQueue.consumers)} consumidores`;
}

/** Renderiza uma página de destinatários sem interpretar dados da API como HTML. */
function renderAuditRecipients() {
  const table = byId('audit-recipients');
  table.replaceChildren();
  if (auditRecipients.length === 0) {
    const row = table.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 9;
    cell.textContent = 'Nenhum destinatário encontrado para este filtro.';
  }
  for (const recipient of auditRecipients) {
    const row = table.insertRow();
    const resendCount = Number(recipient.manual_resend_count) || 0;
    row.classList.toggle('audit-recipient-resent', resendCount > 0);
    const campaign = row.insertCell();
    campaign.textContent = recipient.subject || recipient.campaign_id;
    campaign.title = recipient.campaign_id;
    row.insertCell().textContent = recipient.email;
    row.insertCell().textContent = recipient.sender_email;
    row.insertCell().textContent = formatNumber(recipient.batch_number);
    const status = row.insertCell();
    status.className = `recipient-status recipient-status-${recipient.status}`;
    status.textContent = translateStatus(recipient.status);
    row.insertCell().textContent = recipient.failure_code || '—';
    row.insertCell().textContent = formatDate(recipient.updated_at);
    const resendMarker = row.insertCell();
    if (resendCount > 0) {
      const marker = document.createElement('span');
      marker.className = 'resend-marker';
      marker.textContent = `Reenviado ${resendCount}x`;
      if (recipient.last_manual_resend_at) {
        marker.title = `Último reenvio: ${formatDate(recipient.last_manual_resend_at)}`;
      }
      resendMarker.append(marker);
    } else {
      resendMarker.textContent = '—';
    }
    const action = row.insertCell();
    if (recipient.status === 'rejected') {
      const button = document.createElement('button');
      button.className = 'button button-quiet resend-recipient';
      button.type = 'button';
      button.textContent = 'Reenviar';
      button.dataset.resendRecipientId = recipient.cursor;
      button.disabled = !recipient.can_resend;
      if (!recipient.can_resend) {
        button.title = 'Aguarde a conclusão do lote para reenviar.';
      }
      action.append(button);
    } else {
      action.textContent = '—';
    }
  }
  byId('load-more-recipients').classList.toggle('hidden', !auditRecipientCursor);
}

/** Reenfileira somente o destinatário selecionado após confirmação do operador. */
async function resendAuditRecipient(recipient, button) {
  if (!googleCredential || demoMode || button.disabled) {
    return;
  }
  const confirmed = window.confirm(
    `Reenviar ${recipient.email} com o conteúdo original?\n\n` +
    'Somente este destinatário será reprocessado. Corrija primeiro a causa da falha.'
  );
  if (!confirmed) {
    return;
  }

  button.disabled = true;
  byId('audit-error').textContent = '';
  byId('audit-message').textContent = 'Enfileirando reenvio…';
  try {
    await api(
      `/api/audit/dispatches/${encodeURIComponent(recipient.cursor)}/resend`,
      { method: 'POST' }
    );
    if (!googleCredential || demoMode) {
      return;
    }
    await loadDispatchAudit();
    byId('audit-message').textContent = `Reenvio enfileirado para ${recipient.email}.`;
  } catch (error) {
    if (!googleCredential || demoMode) {
      return;
    }
    byId('audit-error').textContent = error.message;
    byId('audit-message').textContent = '';
  } finally {
    if (button.isConnected) {
      button.disabled = false;
    }
  }
}

/** Renderiza eventos arquivados da dead-letter sem expor o corpo bruto da mensagem. */
function renderAuditDeadLetters() {
  const table = byId('audit-dead-letters');
  table.replaceChildren();
  if (auditDeadLetters.length === 0) {
    const row = table.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 6;
    cell.textContent = 'Nenhum evento dead-letter arquivado.';
  }
  for (const event of auditDeadLetters) {
    const row = table.insertRow();
    row.insertCell().textContent = formatDate(event.created_at);
    row.insertCell().textContent = event.subject || event.campaign_id || 'Sem campanha associada';
    row.insertCell().textContent = event.sender_email || '—';
    row.insertCell().textContent = event.failure_code;
    row.insertCell().textContent = event.queue_status === 'published'
      ? 'Publicado'
      : 'Publicação pendente';
    row.insertCell().textContent = event.message_id || '—';
  }
  byId('load-more-dead-letters').classList.toggle('hidden', !auditDeadLetterCursor);
}

/** Renderiza limites globais e delega as métricas individuais dos remetentes. */
function renderQuotas(quotas) {
  const cards = byId('quota-cards');
  cards.replaceChildren();
  const organizationLimits = [
    {
      label: 'Organização · janela de 10 min',
      used: quotas.organization.recipients10mUsed,
      limit: quotas.organization.recipients10mLimit,
      note: 'Reserva local de destinatários; não é cota oficial do Google'
    },
    {
      label: 'Organização · janela móvel de 24 h',
      used: quotas.organization.recipients24hUsed,
      limit: quotas.organization.recipients24hLimit,
      note: 'Reserva local; a cota efetiva do Workspace pode ser menor'
    }
  ];
  for (const item of organizationLimits) {
    cards.append(createQuotaCard(item));
  }

  renderSenderDashboard(quotas);
}

/** Desenha cartões de remetente com consumo, fila, estado e intervalos. */
function renderSenderDashboard(quotas) {
  const container = byId('sender-quotas');
  container.replaceChildren();
  for (const sender of quotas.senders) {
    const card = document.createElement('article');
    card.className = 'sender-card';

    const heading = document.createElement('div');
    heading.className = 'sender-card-heading';
    const email = document.createElement('h4');
    email.textContent = sender.email;
    const status = document.createElement('span');
    const senderIsOutOfQuota = sender.recipients24hRemaining === 0;
    status.className = `sender-state ${
      sender.isSending ? 'sender-state-busy' :
        senderIsOutOfQuota ? 'sender-state-limited' :
          sender.delayRemainingSeconds > 0 ? 'sender-state-cooldown' : ''
    }`;
    status.textContent = sender.isSending
      ? 'Enviando'
      : senderIsOutOfQuota
        ? 'Cota local atingida'
        : sender.delayRemainingSeconds > 0 ? 'Intervalo ativo' : 'Sem envio em andamento';
    heading.append(email, status);

    const quotaLabel = document.createElement('div');
    quotaLabel.className = 'sender-quota-label';
    quotaLabel.textContent =
      `Cota local reservada · ${formatNumber(sender.recipients24hUsed)} / ${formatNumber(sender.recipients24hLimit)} destinatários/24 h`;
    const quotaProgress = document.createElement('progress');
    quotaProgress.max = sender.recipients24hLimit;
    quotaProgress.value = Math.min(sender.recipients24hUsed, sender.recipients24hLimit);

    const metrics = document.createElement('p');
    metrics.className = 'sender-metrics';
    metrics.textContent =
      `${formatNumber(sender.recipients24hRemaining)} restantes · ${formatNumber(sender.smtpTransactions24h)} transações reservadas`;

    const timing = document.createElement('p');
    timing.className = 'sender-timing';
    const intervalSeconds = Math.ceil(quotas.senderBatchDelayMs / 1000);
    if (sender.isSending) {
      timing.textContent = sender.delayRemainingSeconds > 0
        ? `Envio em andamento · intervalo entre lotes: ${formatDuration(sender.delayRemainingSeconds)} restantes`
        : 'Envio em andamento · próximo lote aguarda a liberação do remetente';
    } else if (senderIsOutOfQuota) {
      timing.textContent = sender.nextQuotaReleaseAt
        ? `Cota local atingida · próxima reserva expira em ${formatDate(sender.nextQuotaReleaseAt)}; a fila ainda depende da cota disponível`
        : 'Cota local atingida · aguarde a próxima janela de cota';
    } else if (sender.delayRemainingSeconds > 0) {
      timing.textContent =
        `Intervalo restante: ${formatDuration(sender.delayRemainingSeconds)} (configurado: ${formatDuration(intervalSeconds)}); fila e cota também afetam o início`;
    } else {
      timing.textContent =
        `Sem intervalo pendente · intervalo configurado: ${formatDuration(intervalSeconds)}; envio depende da fila e das cotas`;
    }

    const campaigns = sender.campaigns24h;
    const campaignSummary = document.createElement('p');
    campaignSummary.className = 'sender-campaigns';
    campaignSummary.textContent =
      `Campanhas criadas/24 h: ${formatNumber(campaigns.total)} · na fila ${formatNumber(campaigns.queued)} · enviando ${formatNumber(campaigns.processing)} · concluídas ${formatNumber(campaigns.completed)} · parciais ${formatNumber(campaigns.partial)} · falhas ${formatNumber(campaigns.failed)}`;

    const recipients = sender.recipients24h;
    const recipientSummary = document.createElement('p');
    recipientSummary.className = 'sender-recipients';
    recipientSummary.textContent =
      `Destinatários dessas campanhas: ${formatNumber(recipients.accepted)} aceitos pelo relay · ${formatNumber(recipients.pending)} pendentes · ${formatNumber(recipients.rejected)} rejeitados`;

    const release = document.createElement('p');
    release.className = 'sender-release';
    release.textContent = sender.nextQuotaReleaseAt
      ? `Próxima reserva expira da janela de 24 h em ${formatDate(sender.nextQuotaReleaseAt)}`
      : 'Sem reservas de cota nas últimas 24 h';

    card.append(
      heading,
      quotaLabel,
      quotaProgress,
      metrics,
      timing,
      campaignSummary,
      recipientSummary,
      release
    );
    container.append(card);
  }
}

/** Monta um cartão reutilizável de progresso para uma cota. */
function createQuotaCard({ label, used, limit, note }) {
  const card = document.createElement('article');
  card.className = 'quota-card';
  const title = document.createElement('span');
  title.className = 'label';
  title.textContent = label;
  const value = document.createElement('strong');
  value.className = 'value';
  value.textContent = `${formatNumber(used)} / ${formatNumber(limit)}`;
  const progress = document.createElement('progress');
  progress.max = limit;
  progress.value = Math.min(used, limit);
  const detail = document.createElement('span');
  detail.className = 'subvalue';
  detail.textContent = note;
  card.append(title, value, progress, detail);
  return card;
}

/** Desenha a tabela de campanhas e associa o botão ao respectivo identificador. */
function renderCampaigns(campaigns) {
  const table = byId('campaign-list');
  table.replaceChildren();
  if (campaigns.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.textContent = 'Ainda não há campanhas.';
    row.append(cell);
    table.append(row);
    return;
  }
  for (const campaign of campaigns) {
    const row = document.createElement('tr');
    const titleCell = document.createElement('td');
    titleCell.className = 'campaign-title';
    const open = document.createElement('button');
    open.className = 'campaign-open';
    open.type = 'button';
    open.dataset.campaignId = campaign.id;
    open.textContent = campaign.subject;
    titleCell.append(open);

    const senderCell = document.createElement('td');
    senderCell.textContent = campaign.sender_email;

    const urgencyCell = document.createElement('td');
    const urgency = campaign.urgency || 'normal';
    const urgencyBadge = document.createElement('span');
    urgencyBadge.className = `urgency urgency-${urgency}`;
    urgencyBadge.textContent = translateUrgency(urgency);
    urgencyCell.append(urgencyBadge);

    const statusCell = document.createElement('td');
    const status = document.createElement('span');
    status.className = `status status-${campaign.status}`;
    status.textContent = translateStatus(campaign.status);
    statusCell.append(status);

    const acceptedCell = document.createElement('td');
    acceptedCell.textContent = `${formatNumber(campaign.accepted_recipients)} / ${formatNumber(campaign.total_recipients)}`;
    const rejectedCell = document.createElement('td');
    rejectedCell.textContent = formatNumber(campaign.rejected_recipients);
    row.append(titleCell, senderCell, urgencyCell, statusCell, acceptedCell, rejectedCell);
    table.append(row);
  }
}

/** Abre resumo/lotes da campanha e carrega a primeira página de destinatários. */
async function showCampaignDetails(campaignId) {
  const target = byId('campaign-details');
  if (demoMode) {
    const campaign = demoCampaigns.find((item) => item.id === campaignId);
    if (campaign) {
      renderCampaignDetails(target, { campaign, batches: campaign.batches }, true);
    }
    return;
  }
  target.textContent = 'Carregando detalhes…';
  try {
    const result = await api(`/api/campaigns/${encodeURIComponent(campaignId)}`);
    const recipientLog = renderCampaignDetails(target, result);
    await loadRecipientPage(recipientLog, true);
  } catch (error) {
    target.textContent = error.message;
  }
}

/** Constrói resumo, anexos, lotes e controles da lista de destinatários. */
function renderCampaignDetails(target, result, isDemo = false) {
  target.replaceChildren();
  const summary = document.createElement('p');
  summary.textContent =
    `${result.campaign.sender_email} · Urgência ${translateUrgency(result.campaign.urgency || 'normal')} · ` +
    `${formatDate(result.campaign.created_at)} · ` +
    `${formatNumber(result.campaign.accepted_recipients)} aceitos pelo relay · ` +
    `${formatNumber(result.campaign.rejected_recipients)} falhas · ` +
    `${formatNumber(result.campaign.pending_recipients)} pendentes`;
  const list = document.createElement('div');
  list.className = 'batch-list';
  for (const batch of result.batches) {
    const item = document.createElement('div');
    item.className = 'batch-item';
    item.textContent = `Lote ${batch.batch_number}: ${translateStatus(batch.status)} · ${batch.accepted_recipients}/${batch.recipient_count} aceitos`;
    list.append(item);
  }
  target.append(summary, list);

  if (result.attachments?.length) {
    const attachments = document.createElement('p');
    attachments.className = 'campaign-attachments';
    attachments.textContent = [
      ...result.attachments
        .filter((attachment) => !attachment.content_id)
        .map((attachment) => `${attachment.file_name} (${formatFileSize(attachment.size_bytes)})`),
      ...result.attachments
        .filter((attachment) => attachment.content_id)
        .map((attachment) => `${attachment.file_name} (imagem no corpo)`)
    ].join(' · ');
    target.append(attachments);
  }

  if (isDemo) {
    const demoNote = document.createElement('p');
    demoNote.className = 'recipient-log-note';
    demoNote.textContent = 'Amostra fictícia de destinatários e status. Na campanha real, a lista é paginada e pode ser filtrada.';
    const tableWrap = document.createElement('div');
    tableWrap.className = 'table-wrap';
    const table = document.createElement('table');
    table.className = 'recipient-table';
    const head = document.createElement('thead');
    const headerRow = document.createElement('tr');
    for (const label of ['Destinatário', 'Status', 'Lote', 'Código de falha']) {
      const cell = document.createElement('th');
      cell.textContent = label;
      headerRow.append(cell);
    }
    head.append(headerRow);
    const body = document.createElement('tbody');
    for (const recipient of result.campaign.recipientExamples || []) {
      const row = document.createElement('tr');
      const email = document.createElement('td');
      email.className = 'recipient-email';
      email.textContent = recipient.email;
      const status = document.createElement('td');
      status.textContent = translateRecipientStatus(recipient.status);
      status.className = `recipient-status recipient-status-${recipient.status}`;
      const batch = document.createElement('td');
      batch.textContent = formatNumber(recipient.batch_number);
      const failure = document.createElement('td');
      failure.textContent = recipient.failure_code || '—';
      row.append(email, status, batch, failure);
      body.append(row);
    }
    table.append(head, body);
    tableWrap.append(table);
    target.append(demoNote, tableWrap);
    return null;
  }

  const recipientLog = document.createElement('section');
  recipientLog.className = 'recipient-log';
  recipientLog.dataset.campaignId = result.campaign.id;

  const heading = document.createElement('div');
  heading.className = 'recipient-log-heading';
  const title = document.createElement('h3');
  title.textContent = 'Destinatários';
  const refresh = document.createElement('button');
  refresh.className = 'button button-quiet';
  refresh.type = 'button';
  refresh.dataset.refreshRecipientLog = '';
  refresh.textContent = 'Atualizar lista';
  heading.append(title, refresh);

  const controls = document.createElement('label');
  controls.className = 'recipient-filter';
  controls.textContent = 'Filtrar por status';
  const filter = document.createElement('select');
  filter.dataset.recipientStatus = '';
  for (const [value, label] of [
    ['all', 'Todos'],
    ['queued', 'Na fila'],
    ['processing', 'Em processamento'],
    ['accepted', 'Aceitos pelo relay'],
    ['rejected', 'Falhas / recusados']
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    filter.append(option);
  }
  controls.append(filter);

  const note = document.createElement('p');
  note.className = 'recipient-log-note';
  note.textContent = '“Aceito pelo relay” confirma aceitação pelo Google, não a entrega na caixa de entrada. Atualize a lista para ver os status mais recentes.';

  const tableWrap = document.createElement('div');
  tableWrap.className = 'table-wrap';
  const table = document.createElement('table');
  table.className = 'recipient-table';
  const head = document.createElement('thead');
  const headerRow = document.createElement('tr');
  for (const label of ['Destinatário', 'Status', 'Lote', 'Código de falha']) {
    const cell = document.createElement('th');
    cell.textContent = label;
    headerRow.append(cell);
  }
  head.append(headerRow);
  const body = document.createElement('tbody');
  body.dataset.recipientList = '';
  table.append(head, body);
  tableWrap.append(table);

  const message = document.createElement('p');
  message.className = 'recipient-log-message';
  message.setAttribute('role', 'status');
  const loadMore = document.createElement('button');
  loadMore.className = 'button button-quiet recipient-load-more';
  loadMore.type = 'button';
  loadMore.dataset.loadMoreRecipients = '';
  loadMore.textContent = 'Carregar próximos 100';
  loadMore.hidden = true;
  recipientLog.append(heading, controls, note, tableWrap, message, loadMore);
  target.append(recipientLog);
  return recipientLog;
}

/** Busca uma página filtrada, impede respostas antigas e controla paginação visual. */
async function loadRecipientPage(recipientLog, reset) {
  if (!recipientLog) {
    return;
  }
  const requestId = ++recipientPageRequestId;
  const campaignId = recipientLog.dataset.campaignId;
  const filter = recipientLog.querySelector('[data-recipient-status]');
  const list = recipientLog.querySelector('[data-recipient-list]');
  const message = recipientLog.querySelector('.recipient-log-message');
  const loadMore = recipientLog.querySelector('[data-load-more-recipients]');
  const loadedBeforeRequest = reset ? 0 : Number(recipientLog.dataset.loadedCount || 0);
  if (reset) {
    recipientLog.dataset.cursor = '';
    recipientLog.dataset.loadedCount = '0';
    list.replaceChildren();
  }
  const params = new URLSearchParams({ status: filter.value });
  if (!reset && recipientLog.dataset.cursor) {
    params.set('cursor', recipientLog.dataset.cursor);
  }
  loadMore.disabled = true;
  message.textContent = 'Carregando destinatários…';

  try {
    const result = await api(
      `/api/campaigns/${encodeURIComponent(campaignId)}/recipients?${params}`
    );
    if (!recipientLog.isConnected || requestId !== recipientPageRequestId) {
      return;
    }
    for (const recipient of result.recipients) {
      const row = document.createElement('tr');
      const email = document.createElement('td');
      email.className = 'recipient-email';
      email.textContent = recipient.email;
      const status = document.createElement('td');
      status.textContent = translateRecipientStatus(recipient.status);
      status.className = `recipient-status recipient-status-${recipient.status}`;
      const batch = document.createElement('td');
      batch.textContent = formatNumber(recipient.batch_number);
      const failure = document.createElement('td');
      failure.textContent = recipient.failure_code || '—';
      row.append(email, status, batch, failure);
      list.append(row);
    }
    const loadedCount = loadedBeforeRequest + result.recipients.length;
    recipientLog.dataset.loadedCount = String(loadedCount);
    recipientLog.dataset.cursor = result.nextCursor || '';
    loadMore.hidden = !result.hasMore;
    message.textContent = result.recipients.length
      ? `${formatNumber(loadedCount)} destinatários exibidos${result.hasMore ? ' · há mais resultados' : ''}.`
      : 'Nenhum destinatário encontrado para este filtro.';
  } catch (error) {
    if (recipientLog.isConnected && requestId === recipientPageRequestId) {
      message.textContent = error.message;
    }
  } finally {
    if (recipientLog.isConnected && requestId === recipientPageRequestId) {
      loadMore.disabled = false;
    }
  }
}

/** Traduz estados internos de destinatário para rótulos da interface. */
function translateRecipientStatus(status) {
  return ({
    queued: 'Na fila',
    processing: 'Em processamento',
    accepted: 'Aceito pelo relay',
    rejected: 'Falha / recusado'
  })[status] || status;
}

/** Normaliza, remove vazios e deduplica endereços digitados no formulário. */
function parseRecipients(value) {
  return [...new Set(
    value.split(/[\s,;]+/).map((email) => email.trim().toLowerCase()).filter(Boolean)
  )];
}

/** Atualiza quantidade única e número estimado de lotes do formulário. */
function updateEstimate() {
  const count = parseRecipients(byId('recipients').value).length;
  const batchSize = config?.batchSize || 100;
  const maxRecipients = config?.maxRecipients || 50000;
  byId('recipient-estimate').textContent =
    `${formatNumber(count)} destinatários únicos · ${Math.ceil(count / batchSize)} lotes (máximo ${formatNumber(maxRecipients)})`;
}

/** Atualiza limites, tipos permitidos e tamanho dos arquivos selecionados. */
function updateAttachmentEstimate() {
  const input = byId('attachments');
  const summary = byId('attachment-estimate');
  if (!input || !summary) {
    return;
  }
  const maxFiles = config?.attachmentMaxFiles || 5;
  const maxBytes = (config?.attachmentMaxTotalMb || 15) * 1024 * 1024;
  const allowedTypes = config?.attachmentExtensions
    ? config.attachmentExtensions.map((extension) => extension.slice(1).toUpperCase()).join(', ')
    : 'PDF, DOCX, XLSX, PPTX, CSV, TXT, JPG, JPEG e PNG';
  byId('attachment-help').textContent =
    `Anexos e imagens no corpo: até ${maxFiles} arquivos e ${formatFileSize(maxBytes)} no total. Permitidos: ${allowedTypes}.`;
  if (config?.attachmentExtensions) {
    input.accept = config.attachmentExtensions.join(',');
  }
  const files = [...input.files];
  const totalFiles = files.length + inlineImageFiles.length;
  const totalBytes = files.reduce((total, file) => total + file.size, 0) +
    inlineImageFiles.reduce((total, image) => total + image.file.size, 0);
  const exceedsLimits = totalFiles > maxFiles || totalBytes > maxBytes;
  summary.className = `attachment-summary${exceedsLimits ? ' attachment-summary-error' : ''}`;
  if (totalFiles === 0) {
    summary.textContent = 'Nenhum anexo selecionado.';
    return;
  }
  const names = [
    ...files.map((file) => file.name),
    ...inlineImageFiles.map((image) => `${image.file.name} (no corpo)`)
  ].join(', ');
  summary.textContent =
    `${totalFiles} arquivo(s) · ${formatFileSize(totalBytes)}${exceedsLimits ? ' · limite excedido' : ''} · ${names}`;
}

/** Formata bytes em B, KB ou MB para mensagens ao operador. */
function formatFileSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

/** Apaga credencial local, timers e detalhes e retorna à tela de login. */
function signOut(message = '') {
  const wasDemo = demoMode;
  googleCredential = '';
  sessionStorage.removeItem(SESSION_CREDENTIAL_KEY);
  demoMode = false;
  demoCampaigns = [];
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  byId('dashboard').classList.add('hidden');
  byId('login-view').classList.remove('hidden');
  byId('sign-out').classList.add('hidden');
  byId('sign-out').textContent = 'Sair';
  byId('user-name').textContent = '';
  byId('login-error').textContent = message;
  byId('campaign-details').replaceChildren();
  byId('dispatch-audit').classList.add('hidden');
  byId('open-audit').classList.add('hidden');
  clearDispatchAudit();
  byId('demo-notice').classList.add('hidden');
  byId('refresh').classList.remove('hidden');
  setCampaignFormDisabled(false);
  if (wasDemo) {
    byId('campaign-form').reset();
    byId('email-editor').replaceChildren();
    byId('sender-email').replaceChildren();
    updateEstimate();
  }
}

/** Traduz estados de campanha e lote para texto em português. */
function translateStatus(status) {
  return ({
    queued: 'Na fila',
    processing: 'Enviando',
    rejected: 'Rejeitado',
    completed: 'Concluída',
    partial: 'Parcial',
    failed: 'Falhou',
    sending: 'Enviando',
    accepted: 'Aceito pelo relay'
  })[status] || status;
}

/** Traduz níveis de urgência usados no agendamento de campanhas. */
function translateUrgency(urgency) {
  return ({
    low: 'Baixa',
    normal: 'Normal',
    urgent: 'Urgente'
  })[urgency] || 'Normal';
}

/** Formata valores numéricos de acordo com convenções brasileiras. */
function formatNumber(value) {
  return new Intl.NumberFormat('pt-BR').format(Number(value) || 0);
}

/** Formata data/hora usando o locale do navegador em português brasileiro. */
function formatDate(value) {
  return new Date(value).toLocaleString('pt-BR');
}

/** Formata segundos restantes como segundos, minutos ou horas. */
function formatDuration(seconds) {
  const totalSeconds = Math.max(0, Number(seconds) || 0);
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  if (minutes < 60) {
    return remainingSeconds ? `${minutes} min ${remainingSeconds} s` : `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours} h ${remainingMinutes} min` : `${hours} h`;
}

// Conecta eventos da tela: envio multipart, filtros do histórico, prévia e sessão.
byId('campaign-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (demoMode) {
    return;
  }
  const form = event.currentTarget;
  const message = byId('campaign-message');
  const button = byId('submit-campaign');
  syncEmailContent();
  const data = new FormData(form);
  const recipients = parseRecipients(data.get('recipients'));
  const attachments = data.getAll('attachments').filter((file) => file instanceof File && file.name);
  message.textContent = '';

  if (recipients.length === 0) {
    message.textContent = 'Informe ao menos um destinatário.';
    return;
  }

  const attachmentBytes = attachments.reduce((total, file) => total + file.size, 0) +
    inlineImageFiles.reduce((total, image) => total + image.file.size, 0);
  const maxAttachmentFiles = config?.attachmentMaxFiles || 5;
  const maxAttachmentBytes = (config?.attachmentMaxTotalMb || 15) * 1024 * 1024;
  if (
    attachments.length + inlineImageFiles.length > maxAttachmentFiles ||
    attachmentBytes > maxAttachmentBytes
  ) {
    message.textContent =
      `Anexos excedem o limite de ${maxAttachmentFiles} arquivos e ${formatFileSize(maxAttachmentBytes)} no total.`;
    return;
  }

  button.disabled = true;
  try {
    data.delete('attachments');
    data.delete('inlineImageCids');
    for (const attachment of attachments) {
      data.append('attachments', attachment, attachment.name);
    }
    data.set('inlineImageCids', JSON.stringify(
      inlineImageFiles.map((image) => image.contentId)
    ));
    for (const image of inlineImageFiles) {
      data.append('inlineImages', image.file, image.file.name);
    }
    data.set('recipients', JSON.stringify(recipients));
    data.set('consentConfirmed', data.get('consentConfirmed') === 'on' ? 'true' : 'false');
    const result = await api('/api/campaigns', {
      method: 'POST',
      headers: {
        'idempotency-key': campaignRequestKey
      },
      body: data
    });
    message.textContent = result.duplicateRequest
      ? `A campanha ${result.id} já havia sido enfileirada.`
      : `Campanha ${result.id} enfileirada: ${formatNumber(result.recipients)} destinatários em ${formatNumber(result.batchCount)} lotes.${result.duplicatesRemoved ? ` ${result.duplicatesRemoved} duplicatas foram removidas.` : ''}${result.attachments ? ` ${formatNumber(result.attachments)} anexo(s).` : ''}${result.inlineImages ? ` ${formatNumber(result.inlineImages)} imagem(ns) no corpo.` : ''}`;
    form.reset();
    byId('email-editor').replaceChildren();
    clearInlineEmailImages();
    campaignRequestKey = crypto.randomUUID();
    updateEstimate();
    updateAttachmentEstimate();
    await Promise.all([loadSenders(), refreshDashboard()]);
  } catch (error) {
    message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

byId('campaign-form').addEventListener('input', () => {
  campaignRequestKey = crypto.randomUUID();
});
byId('email-editor').addEventListener('input', () => {
  campaignRequestKey = crypto.randomUUID();
  syncEmailContent();
  updateAttachmentEstimate();
});
byId('email-editor').addEventListener('click', (event) => {
  const image = event.target.closest('img');
  selectedEditorImage = image && byId('email-editor').contains(image) ? image : null;
  if (selectedEditorImage) {
    byId('image-size').value = String(selectedEditorImage.width || 600);
  }
});
byId('email-editor').addEventListener('paste', (event) => {
  event.preventDefault();
  const text = event.clipboardData?.getData('text/plain') || '';
  document.execCommand('insertText', false, text);
});
byId('editor-toolbar').addEventListener('mousedown', (event) => {
  const control = event.target.closest('button, select');
  if (control) {
    const range = getToolbarEditorRange();
    savedEditorRange = range ? range.cloneRange() : null;
  }
  if (event.target.closest('button')) {
    event.preventDefault();
  }
});
byId('editor-toolbar').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) {
    return;
  }
  if (button.dataset.editorAction === 'banner') {
    insertEmailBanner();
    return;
  }
  if (button.dataset.editorAction === 'link') {
    insertEmailLink();
    return;
  }
  if (button.dataset.editorAction === 'local-image') {
    chooseLocalEmailImage();
    return;
  }
  if (button.dataset.editorAction === 'text-color') {
    applyEditorTextColor(button.dataset.color);
    return;
  }
  byId('email-editor').focus();
  document.execCommand(
    button.dataset.command,
    false,
    button.dataset.commandValue || undefined
  );
  syncEmailContent();
});
byId('attachments').addEventListener('change', updateAttachmentEstimate);
byId('inline-image-picker').addEventListener('change', (event) => {
  const [file] = event.currentTarget.files || [];
  if (file) {
    addLocalEmailImage(file);
  } else {
    savedEditorRange = null;
  }
});
byId('inline-image-picker').addEventListener('cancel', () => {
  savedEditorRange = null;
});
byId('image-size').addEventListener('change', resizeSelectedEditorImage);
byId('font-size').addEventListener('change', applyFontSize);
byId('font-family').addEventListener('change', applyFontFamily);
byId('recipients').addEventListener('input', updateEstimate);
byId('refresh').addEventListener('click', refreshDashboard);
byId('open-audit').addEventListener('click', async () => {
  if (!googleCredential || demoMode) {
    return;
  }
  byId('dispatch-audit').classList.remove('hidden');
  byId('dispatch-audit').scrollIntoView({ behavior: 'smooth', block: 'start' });
  await loadDispatchAudit();
});
byId('close-audit').addEventListener('click', () => {
  byId('dispatch-audit').classList.add('hidden');
  byId('campaign-layout').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
byId('refresh-audit').addEventListener('click', () => loadDispatchAudit());
byId('audit-status-filter').addEventListener('change', () => loadDispatchAudit());
byId('load-more-recipients').addEventListener('click', () => loadDispatchAudit('recipients'));
byId('load-more-dead-letters').addEventListener('click', () => loadDispatchAudit('deadLetters'));
byId('audit-recipients').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-resend-recipient-id]');
  if (!button) {
    return;
  }
  const recipient = auditRecipients.find(
    (item) => item.cursor === button.dataset.resendRecipientId
  );
  if (recipient) {
    await resendAuditRecipient(recipient, button);
  }
});
byId('demo-preview').addEventListener('click', showDemoPreview);
byId('sign-out').addEventListener('click', () => signOut());
byId('campaign-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-campaign-id]');
  if (button) {
    showCampaignDetails(button.dataset.campaignId);
  }
});
byId('campaign-details').addEventListener('change', (event) => {
  const filter = event.target.closest('[data-recipient-status]');
  if (filter) {
    loadRecipientPage(filter.closest('.recipient-log'), true);
  }
});
byId('campaign-details').addEventListener('click', (event) => {
  const refresh = event.target.closest('[data-refresh-recipient-log]');
  const loadMore = event.target.closest('[data-load-more-recipients]');
  if (refresh || loadMore) {
    loadRecipientPage(event.target.closest('.recipient-log'), Boolean(refresh));
  }
});

initialize();
