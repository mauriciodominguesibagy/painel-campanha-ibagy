/** Valida estrutura, limites e consentimento declarados no pedido de campanha. */
import { z } from 'zod';

/** Devolve o resultado do Zod sem mutar entrada; exige conteúdo e consentimento explícito. */
export function validateCampaignPayload(payload, maxRecipients) {
  const schema = z.object({
    senderEmail: z.email().max(254),
    recipients: z.array(z.email().max(254)).min(1).max(maxRecipients),
    subject: z.string().trim().min(1).max(200),
    urgency: z.enum(['low', 'normal', 'urgent']).default('normal'),
    text: z.string().max(100000).optional(),
    html: z.string().max(200000).optional(),
    inlineImageCids: z.array(
      z.string().regex(/^[A-Za-z0-9._-]{1,80}@[A-Za-z0-9.-]{1,190}$/)
    ).max(5).optional(),
    consentConfirmed: z.literal(true)
  }).strict()
    .refine((value) => Boolean(value.text || value.html), {
      message: 'Informe o conteúdo em texto ou HTML.',
      path: ['text']
    })
    .refine(
      (value) => new Set(value.inlineImageCids || []).size === (value.inlineImageCids || []).length,
      { message: 'Uma ou mais imagens inline estão duplicadas.', path: ['inlineImageCids'] }
    );

  const result = schema.safeParse(payload);
  if (result.success) {
    return result;
  }

  return {
    success: false,
    error: {
      issues: result.error.issues.map((issue) => ({
        ...issue,
        message: translateCampaignIssue(issue)
      }))
    }
  };
}

/** Substitui mensagens padrão do Zod por orientações adequadas ao operador do painel. */
function translateCampaignIssue(issue) {
  const field = issue.path[0];
  if (issue.code === 'custom') {
    return issue.message;
  }
  if (issue.code === 'invalid_format') {
    return field === 'senderEmail'
      ? 'Informe um endereço de e-mail válido para o remetente.'
      : 'Um ou mais destinatários têm um endereço de e-mail inválido.';
  }
  if (issue.code === 'invalid_type') {
    const labels = {
      senderEmail: 'O remetente',
      recipients: 'A lista de destinatários',
      subject: 'O assunto',
      text: 'A mensagem em texto',
      html: 'A mensagem HTML',
      consentConfirmed: 'A confirmação de autorização'
    };
    return `${labels[field] || 'O campo informado'} tem um formato inválido.`;
  }
  if (issue.code === 'too_small') {
    if (field === 'recipients') {
      return 'Informe ao menos um destinatário.';
    }
    if (field === 'subject') {
      return 'O assunto não pode ficar vazio.';
    }
    return 'O valor informado está vazio ou abaixo do mínimo permitido.';
  }
  if (issue.code === 'too_big') {
    const labels = {
      recipients: 'A lista de destinatários',
      subject: 'O assunto',
      text: 'A mensagem em texto',
      html: 'A mensagem HTML'
    };
    const label = labels[field] || 'O campo informado';
    return `${label} ultrapassa o limite permitido (${issue.maximum}).`;
  }
  if (issue.code === 'invalid_value' && field === 'consentConfirmed') {
    return 'Confirme que os destinatários estão autorizados a receber a mensagem.';
  }
  if (issue.code === 'invalid_value' && field === 'urgency') {
    return 'Selecione um nível de urgência válido.';
  }
  if (issue.code === 'unrecognized_keys') {
    return 'A solicitação contém campos não reconhecidos.';
  }
  return 'O valor informado é inválido.';
}
