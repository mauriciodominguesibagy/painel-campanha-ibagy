/** Regras puras para combinar conteúdo e classificar respostas do SMTP. */

/** Acrescenta a assinatura HTML ao conteúdo da campanha, se houver. */
export function appendGmailSignature(htmlBody, signatureHtml) {
  if (!signatureHtml) {
    return htmlBody;
  }
  return [htmlBody, signatureHtml].filter(Boolean).join('<br><br>');
}

/** Indica se um erro SMTP pode ser temporário e justificar nova tentativa. */
export function isTransientSmtpError(error) {
  if (Number.isInteger(error.responseCode)) {
    return error.responseCode >= 400 && error.responseCode < 500;
  }

  if (['EAUTH', 'EENVELOPE', 'EMESSAGE'].includes(error.code)) {
    return false;
  }

  return true;
}

/** Separa aceitações, recusas temporárias e falhas finais informadas pelo relay. */
export function classifyDeliveryResults(recipients, info, attempt, maxAttempts) {
  const normalize = (value) => {
    if (typeof value === 'string') {
      return value.trim().toLowerCase();
    }
    if (value && typeof value.address === 'string') {
      return value.address.trim().toLowerCase();
    }
    return null;
  };
  const accepted = new Set((info.accepted || []).map(normalize).filter(Boolean));
  const rejected = new Set((info.rejected || []).map(normalize).filter(Boolean));
  const rejectedErrors = new Map(
    (info.rejectedErrors || [])
      .map((error) => [normalize(error.recipient), error])
      .filter(([email]) => email)
  );
  const acceptedRecipients = recipients.filter((email) => accepted.has(email.toLowerCase()));
  const retryRecipients = [];
  const rejectedRecipients = [];

  for (const email of recipients) {
    const normalized = email.toLowerCase();
    if (accepted.has(normalized)) {
      continue;
    }
    const recipientError = rejectedErrors.get(normalized);
    if (
      rejected.has(normalized) &&
      recipientError &&
      isTransientSmtpError(recipientError) &&
      attempt < maxAttempts
    ) {
      retryRecipients.push(email);
    } else {
      rejectedRecipients.push(email);
    }
  }

  return { acceptedRecipients, retryRecipients, rejectedRecipients };
}
