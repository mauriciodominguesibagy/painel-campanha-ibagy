/** Declara filas duráveis por remetente e fornece publicação/consumo confirmados. */
import amqp from 'amqplib';
import { createHash } from 'node:crypto';

/** Gera nome estável e não identificável para a fila principal do remetente. */
export function senderQueueName(senderEmail, config) {
  const hash = createHash('sha256')
    .update(senderEmail.toLowerCase())
    .digest('hex')
    .slice(0, 24);
  return `${config.emailQueue}.sender.${hash}`;
}

/** Gera nome estável para a fila de retry atrasado do remetente. */
export function senderRetryQueueName(senderEmail, config) {
  const hash = createHash('sha256')
    .update(senderEmail.toLowerCase())
    .digest('hex')
    .slice(0, 24);
  return `${config.retryQueue}.sender.${hash}`;
}

/** Cria filas legadas e por remetente, com dead-letter de retries e consumidor único. */
async function declareQueues(channel, config) {
  await channel.assertQueue(config.emailQueue, { durable: true });
  await channel.assertQueue(config.retryQueue, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': config.emailQueue
    }
  });
  await channel.assertQueue(config.deadQueue, { durable: true });
  for (const senderEmail of config.authorizedSenders) {
    const queueName = senderQueueName(senderEmail, config);
    await channel.assertQueue(queueName, {
      durable: true,
      arguments: { 'x-single-active-consumer': true }
    });
    await channel.assertQueue(senderRetryQueueName(senderEmail, config), {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': queueName
      }
    });
  }
}

/** Abre canal confirmável usado pela API para publicar lotes persistentes. */
export async function createQueuePublisher(config, onConnectionLost = () => {}) {
  const connection = await amqp.connect(config.amqpUrl);
  const channel = await connection.createConfirmChannel();
  let ready = true;

  const markUnavailable = () => {
    if (ready) {
      ready = false;
      onConnectionLost();
    }
  };
  connection.on('error', markUnavailable);
  connection.on('close', markUnavailable);
  channel.on('error', markUnavailable);
  channel.on('close', markUnavailable);

  await declareQueues(channel, config);

  return {
    get isReady() {
      return ready;
    },
    async getQueueStats(queueName) {
      if (!ready) {
        throw new Error('O publicador do RabbitMQ está indisponível.');
      }
      const { messageCount, consumerCount } = await channel.checkQueue(queueName);
      return { messagesReady: messageCount, consumers: consumerCount };
    },
    publish(queueName, payload, options = {}) {
      if (!ready) {
        return Promise.reject(new Error('O publicador do RabbitMQ está indisponível.'));
      }
      return new Promise((resolve, reject) => {
        channel.sendToQueue(
          queueName,
          Buffer.from(JSON.stringify(payload)),
          { persistent: true, contentType: 'application/json', ...options },
          (error) => error ? reject(error) : resolve()
        );
      });
    },
    async close() {
      ready = false;
      await channel.close();
      await connection.close();
    }
  };
}

/** Abre canal de worker com prefetch 1 para limitar mensagens não confirmadas. */
export async function createWorkerChannel(config, onConnectionLost = () => {}) {
  const connection = await amqp.connect(config.amqpUrl);
  const channel = await connection.createConfirmChannel();
  let ready = true;

  const markUnavailable = () => {
    if (ready) {
      ready = false;
      onConnectionLost();
    }
  };
  connection.on('error', markUnavailable);
  connection.on('close', markUnavailable);
  channel.on('error', markUnavailable);
  channel.on('close', markUnavailable);

  await declareQueues(channel, config);
  await channel.prefetch(1);

  return {
    channel,
    get isReady() {
      return ready;
    },
    async close() {
      ready = false;
      await channel.close();
      await connection.close();
    }
  };
}

/** Publica mensagem e só resolve quando RabbitMQ confirma que a recebeu. */
export function publishConfirmed(channel, queueName, content, options = {}) {
  return new Promise((resolve, reject) => {
    channel.sendToQueue(
      queueName,
      content,
      { persistent: true, ...options },
      (error) => error ? reject(error) : resolve()
    );
  });
}
