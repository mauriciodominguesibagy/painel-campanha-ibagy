/** Consulta e mantém em cache as assinaturas Gmail de remetentes delegados do Workspace. */
import { JWT } from 'google-auth-library';

const GMAIL_SETTINGS_SCOPE = 'https://www.googleapis.com/auth/gmail.settings.basic';
const GMAIL_SEND_AS_URL =
  'https://gmail.googleapis.com/gmail/v1/users/{userId}/settings/sendAs';
const SIGNATURE_CACHE_TTL_MS = 5 * 60 * 1000;

/** Cria um leitor de assinaturas isolado, com cache por remetente e cliente JWT por caixa. */
export function createGmailSignatureProvider(config, createClient = createDelegatedClient) {
  const cache = new Map();
  const clients = new Map();

  /** Retorna a assinatura do alias exato ou falha explicitamente se ela não puder ser lida. */
  return async function getGmailSignature(senderEmail) {
    if (!config.gmailSignaturesEnabled) {
      return '';
    }

    const sender = senderEmail.toLowerCase();
    const cached = cache.get(sender);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.signature;
    }

    const mailboxEmail = config.gmailSignatureMailboxes?.[sender] || sender;
    let client = clients.get(mailboxEmail);
    if (!client) {
      client = createClient(mailboxEmail, config);
      clients.set(mailboxEmail, client);
    }

    try {
      const response = await client.request({
        url: GMAIL_SEND_AS_URL.replace('{userId}', encodeURIComponent(mailboxEmail)),
        method: 'GET'
      });
      const aliases = response.data?.sendAs;
      if (!Array.isArray(aliases)) {
        throw new Error('A API do Gmail retornou uma lista de remetentes inválida.');
      }
      const sendAs = aliases.find(
        (alias) => alias.sendAsEmail?.toLowerCase() === sender
      );
      if (!sendAs) {
        const error = new Error('O remetente não está configurado como alias de envio do Gmail.');
        error.code = 'GMAIL_SEND_AS_ALIAS_NOT_FOUND';
        error.retryable = false;
        throw error;
      }
      const signature = typeof sendAs.signature === 'string' ? sendAs.signature : '';
      if (!signature.trim()) {
        const error = new Error('Não há assinatura do Gmail configurada para o remetente selecionado.');
        error.code = 'GMAIL_SIGNATURE_NOT_CONFIGURED';
        error.retryable = false;
        throw error;
      }
      cache.set(sender, {
        signature,
        expiresAt: Date.now() + SIGNATURE_CACHE_TTL_MS
      });
      return signature;
    } catch (error) {
      if (error.retryable === false) {
        throw error;
      }
      const status = error.response?.status || error.status || null;
      const wrapped = new Error('Não foi possível consultar a assinatura de envio do Gmail.');
      wrapped.code = status ? `GMAIL_API_${status}` : 'GMAIL_API_UNAVAILABLE';
      wrapped.retryable = !status || status === 429 || status >= 500;
      throw wrapped;
    }
  };
}

/** Cria cliente Gmail API impersonando a caixa autorizada via delegação de domínio. */
function createDelegatedClient(senderEmail, config) {
  return new JWT({
    email: config.googleServiceAccountEmail,
    key: config.googleServiceAccountPrivateKey.replace(/\\n/g, '\n'),
    scopes: [GMAIL_SETTINGS_SCOPE],
    subject: senderEmail
  });
}
