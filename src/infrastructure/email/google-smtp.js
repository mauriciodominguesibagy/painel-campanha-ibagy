/** Configura o transporte SMTP com TLS e prepara mensagens BCC com anexos. */
import nodemailer from 'nodemailer';

/** Cria o transporte SMTP em pool, exigindo STARTTLS e no mínimo TLS 1.2. */
export function createEmailTransport(config) {
  return nodemailer.createTransport({
    pool: true,
    maxConnections: Math.min(config.workerConcurrency, 10),
    maxMessages: 100,
    host: config.smtpRelayHost,
    port: config.smtpRelayPort,
    secure: false,
    requireTLS: true,
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: config.smtpTimeoutMs,
    greetingTimeout: config.smtpTimeoutMs,
    socketTimeout: config.smtpTimeoutMs
  });
}

/** Envia um lote BCC sem expor destinatários nos cabeçalhos da mensagem. */
export async function sendEmail(transport, email) {
  return transport.sendMail({
    from: email.senderEmail,
    to: 'undisclosed-recipients:;',
    bcc: email.recipients,
    subject: email.subject,
    text: email.text,
    html: email.html,
    attachments: (email.attachments || []).map((attachment) => ({
      filename: attachment.fileName,
      contentType: attachment.contentType,
      content: attachment.content,
      ...(attachment.contentId
        ? { cid: attachment.contentId, contentDisposition: 'inline' }
        : {})
    }))
  });
}
