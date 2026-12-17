import { Op } from "@sequelize/core";
import log from "../lib/logger";
import PendingWebhook from "../models/pendingWebhook";

const RETRY_LOOP_INTERVAL_MS = 30 * 1000;
const MINUTE_MS = 60 * 1000;

/** Eventos que perdem o sentido com o tempo (ex: desconexão) desistem cedo. */
const MAX_EVENT_ATTEMPTS = 3;
/** Mensagens são guardadas por uma semana: o backend fora do ar não as perde. */
const MESSAGE_MAX_AGE_MS = 7 * 24 * 60 * MINUTE_MS;
/** Espera entre tentativas; a última se repete. */
const RETRY_DELAYS_MS = [5, 15, 30, 60, 180].map((m) => m * MINUTE_MS);
/** Depois disto a mensagem segue como histórico, para não ser respondida tarde. */
const STALE_AFTER_MS = 6 * 60 * MINUTE_MS;

/** Marca como histórico as mensagens de um payload atrasado. */
function markAsHistory(payload: string): string {
  const data = JSON.parse(payload);
  for (const entry of data.entry ?? [])
    for (const change of entry.changes ?? [])
      for (const message of change.value?.messages ?? []) message.history = true;
  return JSON.stringify(data);
}

function hasMessages(payload: string): boolean {
  return JSON.parse(payload).entry?.some((entry: any) =>
    entry.changes?.some((change: any) => change.value?.messages?.length),
  );
}

async function attemptSend(row: InstanceType<typeof PendingWebhook>) {
  const webhookUrl = row.get("webhookUrl") as string;
  let payload = row.get("payload") as string;
  const age = Date.now() - new Date(row.get("createdAt") as Date).getTime();
  if (age > STALE_AFTER_MS) payload = markAsHistory(payload);
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    if (res.ok) {
      await row.destroy();
      log.http(
        `Webhook entregue (client: ${row.get("clientId")}, status: ${res.status})`,
      );
      return true;
    }
    log.warn(
      `Webhook respondeu com status ${res.status} (url: ${webhookUrl})`,
    );
  } catch (error) {
    log.warn("Falha ao entregar webhook:", error);
  }

  const attempts = (row.get("attempts") as number) + 1;
  const giveUp = hasMessages(payload)
    ? age >= MESSAGE_MAX_AGE_MS
    : attempts >= MAX_EVENT_ATTEMPTS;
  if (giveUp) {
    log.error(
      `Webhook descartado após ${attempts} tentativas (url: ${webhookUrl})`,
    );
    await row.destroy();
    return false;
  }
  row.set({
    attempts,
    nextAttemptAt: new Date(
      Date.now() +
        RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1],
    ),
  });
  await row.save();
  return false;
}

/**
 * Persiste o webhook antes de tentar enviar, garantindo que a mensagem
 * não se perde caso o processo caia durante o fetch. Faz uma primeira
 * tentativa imediata; se falhar, o loop de retry assume dali pra frente.
 */
export async function deliverWebhook(
  clientId: string,
  webhookUrl: string,
  payload: unknown,
) {
  const row = await PendingWebhook.create({
    clientId,
    webhookUrl,
    payload: JSON.stringify(payload),
    attempts: 0,
    nextAttemptAt: new Date(),
  });
  return attemptSend(row);
}

let retrying = false;

async function retryDueWebhooks() {
  // Com o backend fora, a fila cresce e uma rodada passa dos 30s do loop.
  if (retrying) return;
  retrying = true;
  try {
    const rows = await PendingWebhook.findAll({
      where: { nextAttemptAt: { [Op.lte]: new Date() } },
      order: [["id", "ASC"]],
    });
    for (const row of rows) {
      await attemptSend(row);
    }
  } finally {
    retrying = false;
  }
}

/**
 * Chamado no boot para retomar webhooks que ficaram pendentes de uma
 * execução anterior (ex: processo crashou antes de confirmar entrega).
 */
export async function retryPendingWebhooksOnStartup() {
  const count = await PendingWebhook.count();
  if (count > 0) {
    log.info(`Retomando ${count} webhook(s) pendente(s) de entrega`);
  }
  await retryDueWebhooks();
}

export function startWebhookRetryLoop() {
  setInterval(() => {
    retryDueWebhooks().catch((error) => {
      log.error("Erro no loop de retry de webhooks:", error);
    });
  }, RETRY_LOOP_INTERVAL_MS);
}
