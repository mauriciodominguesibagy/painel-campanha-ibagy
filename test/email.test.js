import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import nodemailer from 'nodemailer';
import {
  appendGmailSignature,
  classifyDeliveryResults,
  isTransientSmtpError
} from '../src/domain/delivery.js';
import { sendEmail } from '../src/infrastructure/email/google-smtp.js';

test('appends a Gmail signature after the campaign HTML body', () => {
  assert.equal(
    appendGmailSignature('<p>Campaign</p>', '<p>Signature</p>'),
    '<p>Campaign</p><br><br><p>Signature</p>'
  );
  assert.equal(appendGmailSignature(null, '<p>Signature</p>'), '<p>Signature</p>');
  assert.equal(appendGmailSignature('<p>Campaign</p>', ''), '<p>Campaign</p>');
});

test('SMTP message includes attachments and uses BCC without exposing recipient addresses', async (t) => {
  let capturedMessage = '';
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    socket.write('220 local-test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const lineEnd = buffer.indexOf('\r\n');
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          } else {
            capturedMessage += `${line}\r\n`;
          }
          continue;
        }
        if (/^EHLO /i.test(line) || /^HELO /i.test(line)) {
          socket.write('250-local-test\r\n250 SIZE 10485760\r\n');
        } else if (/^MAIL FROM:/i.test(line) || /^RCPT TO:/i.test(line)) {
          socket.write('250 accepted\r\n');
        } else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write('354 end with dot\r\n');
        } else if (/^QUIT$/i.test(line)) {
          socket.write('221 bye\r\n');
          socket.end();
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const transport = nodemailer.createTransport({
    host: '127.0.0.1',
    port: server.address().port,
    secure: false,
    connectionTimeout: 2000,
    greetingTimeout: 2000,
    socketTimeout: 2000
  });
  t.after(() => transport.close());
  const recipients = ['one@example.com', 'two@example.com'];
  const inlineImageCid = 'c0ffee00-0000-4000-8000-000000000000@campaign.local';

  await sendEmail(transport, {
    senderEmail: 'notificacoes@example.com',
    recipients,
    subject: 'Aviso',
    text: 'Mensagem',
    html: `<p>Mensagem</p><img src="cid:${inlineImageCid}" alt="Banner">`,
    attachments: [{
      fileName: 'notice.txt',
      contentType: 'text/plain',
      content: Buffer.from('file content')
    }, {
      fileName: 'banner.png',
      contentType: 'image/png',
      content: Buffer.from('image bytes'),
      contentId: inlineImageCid
    }]
  });

  assert.match(capturedMessage, /^To: "undisclosed-recipients":;/mi);
  assert.doesNotMatch(capturedMessage, /^Bcc:/mi);
  assert.equal(recipients.some((email) => capturedMessage.includes(email)), false);
  assert.match(capturedMessage, /filename=notice\.txt/i);
  assert.match(capturedMessage, new RegExp(`Content-ID: <${inlineImageCid}>`, 'i'));
  assert.match(capturedMessage, /Content-Disposition: inline/i);
});

test('retries temporary SMTP failures but not permanent response codes', () => {
  assert.equal(isTransientSmtpError({ responseCode: 421 }), true);
  assert.equal(isTransientSmtpError({ responseCode: 550 }), false);
  assert.equal(isTransientSmtpError({ code: 'EAUTH' }), false);
});

test('retries only temporarily rejected recipients within the attempt budget', () => {
  const recipients = ['accepted@example.com', 'retry@example.com', 'invalid@example.com'];
  const info = {
    accepted: ['accepted@example.com'],
    rejected: ['retry@example.com', 'invalid@example.com'],
    rejectedErrors: [
      { recipient: 'retry@example.com', responseCode: 450 },
      { recipient: 'invalid@example.com', responseCode: 550 }
    ]
  };
  const result = classifyDeliveryResults(recipients, info, 2, 5);

  assert.deepEqual(result, {
    acceptedRecipients: ['accepted@example.com'],
    retryRecipients: ['retry@example.com'],
    rejectedRecipients: ['invalid@example.com']
  });
  assert.deepEqual(
    classifyDeliveryResults(recipients, info, 5, 5),
    {
      acceptedRecipients: ['accepted@example.com'],
      retryRecipients: [],
      rejectedRecipients: ['retry@example.com', 'invalid@example.com']
    }
  );
});
// Testa composição de mensagens, privacidade BCC e tratamento de erros SMTP.
