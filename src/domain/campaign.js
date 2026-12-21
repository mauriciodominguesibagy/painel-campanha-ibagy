/** Regras puras de domínio relacionadas à divisão e ao envio de campanhas. */

/** Divide destinatários em grupos sequenciais sem alterar sua ordem. */
export function splitRecipients(recipients, batchSize) {
  const batches = [];
  for (let offset = 0; offset < recipients.length; offset += batchSize) {
    batches.push(recipients.slice(offset, offset + batchSize));
  }
  return batches;
}
