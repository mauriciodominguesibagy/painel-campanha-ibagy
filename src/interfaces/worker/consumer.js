/** Adapta mensagens RabbitMQ ao contrato esperado pelo caso de uso do worker. */

/** Registra consumidores das filas de remetentes e da fila de migração legada. */
export async function registerWorkerConsumers({
  channel,
  config,
  processor,
  senderQueueName,
  messaging
}) {
  const consumerTags = [];
  const consume = (rawMessage, legacyQueue = false) => {
    if (!rawMessage) {
      return;
    }

    let batchId = null;
    try {
      const payload = JSON.parse(rawMessage.content.toString('utf8'));
      if (typeof payload?.batchId === 'string') {
        batchId = payload.batchId;
      }
    } catch {
      // O caso de uso encaminha mensagens inválidas à fila de falhas.
    }

    processor.consumeMessage({
      batchId,
      ack: () => channel.ack(rawMessage),
      nack: () => channel.nack(rawMessage, false, true),
      forwardToSender: (email) => messaging.forwardToSender(rawMessage, email),
      scheduleRetry: (delayMs, email) => messaging.scheduleRetry(rawMessage, delayMs, email),
      moveToDeadLetter: (code) => messaging.moveToDeadLetter(rawMessage, code)
    }, legacyQueue);
  };

  for (const senderEmail of config.authorizedSenders) {
    const consumer = await channel.consume(
      senderQueueName(senderEmail, config),
      (message) => consume(message),
      { noAck: false }
    );
    consumerTags.push(consumer.consumerTag);
  }

  const legacyConsumer = await channel.consume(
    config.emailQueue,
    (message) => consume(message, true),
    { noAck: false }
  );
  consumerTags.push(legacyConsumer.consumerTag);
  return consumerTags;
}
