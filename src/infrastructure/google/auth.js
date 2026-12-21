/** Valida tokens Google e restringe o painel a operadores explícitos do Workspace. */
import { OAuth2Client } from 'google-auth-library';
import { timingSafeEqual } from 'node:crypto';

/** Confirma domínio hospedado, e-mail verificado e presença do usuário na allowlist. */
export function isAuthorizedWorkspacePayload(payload, config) {
  return Boolean(
    payload &&
    payload.email_verified === true &&
    payload.hd?.toLowerCase() === config.googleWorkspaceDomain &&
    config.dashboardAllowedUsers.includes(payload.email?.toLowerCase())
  );
}

/** Expõe verificação de credencial e middleware Bearer para rotas protegidas. */
export function createGoogleAuth(config) {
  const client = new OAuth2Client(config.googleOAuthClientId);

  /** Verifica assinatura/audiência do token e devolve identidade mínima do operador. */
  async function verifyCredential(credential) {
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: config.googleOAuthClientId
    });
    const payload = ticket.getPayload();
    if (!isAuthorizedWorkspacePayload(payload, config)) {
      throw new Error('A conta do Google Workspace não está autorizada.');
    }

    return {
      email: payload.email.toLowerCase(),
      name: payload.name || payload.email
    };
  }

  function isAutomationToken(credential) {
    if (!config.apiAutomationToken) {
      return false;
    }
    const expected = Buffer.from(config.apiAutomationToken);
    const supplied = Buffer.from(credential);
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  }

  /** Bloqueia a rota antes do handler se o bearer não identificar operador autorizado. */
  function requireWorkspaceUser(req, res, next) {
    const authorization = req.get('authorization') || '';
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error: 'authentication_required' });
    }

    verifyCredential(match[1])
      .then((user) => {
        req.user = user;
        next();
      })
      .catch(() => res.status(401).json({ error: 'invalid_workspace_credential' }));
  }

  /** Aceita token de automação apenas nas rotas que usam este middleware. */
  function requireCampaignSubmitter(req, res, next) {
    const authorization = req.get('authorization') || '';
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (!match) {
      return res.status(401).json({ error: 'authentication_required' });
    }
    if (isAutomationToken(match[1])) {
      req.user = { email: 'api-automation', name: 'API automation' };
      return next();
    }

    verifyCredential(match[1])
      .then((user) => {
        req.user = user;
        next();
      })
      .catch(() => res.status(401).json({ error: 'invalid_workspace_credential' }));
  }

  return { verifyCredential, requireWorkspaceUser, requireCampaignSubmitter };
}
