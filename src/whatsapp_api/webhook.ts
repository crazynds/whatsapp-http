import log from "../lib/logger";
import { Model, Op } from "@sequelize/core";
import SyncedHistory from "../models/syncedHistory";
import {
  WhatsAppChange,
  WhatsAppContact,
  WhatsAppMessage,
  WhatsAppMessageType,
  WhatsAppStatus,
  WhatsAppWebhookPayload,
} from "../types/MetaAPI";
import {
  downloadMediaMessage,
  normalizeMessageContent,
  WAMessage,
} from "baileys";
import logger from "../lib/logger";
import { revWhatsAppId } from "./formatNumbers";
import { WhatsappService } from "../services/WhatsappService";
import {
  ResolvedSender,
  storeLidMapping,
  jidToPhoneDigits,
} from "../services/lidMappingService";
import { deliverWebhook } from "../services/webhookDeliveryService";

function formatStatus(messageAck: any): WhatsAppStatus {
  const acks: {
    [key: number]: "sent" | "delivered" | "read" | "failed" | "deleted";
  } = {
    [0]: "failed",
    [1]: "sent",
    [2]: "sent",
    [3]: "delivered",
    [4]: "read",
    [5]: "read",
  };
  return {
    id: messageAck.key.id || "",
    status: acks[messageAck.update.status ?? 0],
    timestamp: Math.floor(Date.now()).toString(),
    recipient_id: messageAck.key.remoteJid || "",
  };
}

/** Acima disto o arquivo não é baixado: o backend só registra que ele existiu. */
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

const MEDIA_LABELS = {
  image: "[Imagem]",
  video: "[Vídeo]",
  document: "[Documento]",
  sticker: "[Figurinha]",
  audio: "[Áudio]",
} as const;

type MediaKind = keyof typeof MEDIA_LABELS;

/** Arquivo da mensagem, já sem os envelopes (efêmera, documento com legenda). */
function mediaOf(message: WAMessage) {
  const raw = message.message;
  // Mídia de visualização única não é guardada.
  if (raw?.viewOnceMessage || raw?.viewOnceMessageV2) return null;
  const content = normalizeMessageContent(raw);
  if (!content) return null;
  for (const kind of Object.keys(MEDIA_LABELS) as MediaKind[]) {
    const media = content[`${kind}Message`];
    // Quem recebe o upsert já desembrulhou a mensagem: a marca fica na própria mídia.
    if (media) {
      return (media as any).viewOnce
        ? null
        : { kind, content, media: media as any };
    }
  }
  return null;
}

/** Falha no download não derruba o webhook: a mensagem segue sem o arquivo. */
async function downloadMedia(message: WAMessage) {
  const found = mediaOf(message)!;
  const file = {
    data: "",
    mimetype: (found.media.mimetype as string) || "application/octet-stream",
    filesize: Number(found.media.fileLength ?? 0),
    filename: (found.media.fileName as string) || "",
  };
  if (file.filesize > MAX_MEDIA_BYTES) return file;
  try {
    const buffer = await downloadMediaMessage(
      { ...message, message: found.content },
      "buffer",
      {},
    );
    file.data = buffer.toString("base64");
    file.filesize = buffer.length;
  } catch (error) {
    log.warn(`Não foi possível baixar a mídia ${message.key.id}:`, error);
  }
  return file;
}

/**
 * Jid "cru" (com domínio) usado para identificar o remetente de uma mensagem,
 * antes de qualquer resolução de lid -> telefone. Pode vir como número real
 * (`@s.whatsapp.net`) ou como lid (`@lid`), dependendo do addressingMode.
 */
function getRawSenderJid(message: WAMessage): string {
  const isGroup = message.key.remoteJid?.includes("@g.us") ?? false;
  return message.key.addressingMode == "pn"
    ? (message.key.remoteJid ?? "")
    : !isGroup
      ? (message.key.remoteJidAlt ?? message.key.remoteJid ?? "")
      : (message.key.participantAlt ?? message.key.participant ?? "");
}

async function formatMessage(
  message: WAMessage,
  sender: ResolvedSender,
): Promise<WhatsAppMessage> {
  const found = mediaOf(message);
  const contextInfo =
    message.message?.extendedTextMessage?.contextInfo ??
    found?.media.contextInfo;
  const from = revWhatsAppId((contextInfo?.participant ?? "").split("@")[0]);
  const quote = contextInfo?.stanzaId
    ? { from: from, id: contextInfo.stanzaId as string }
    : undefined;
  const isAudio = found?.kind === "audio";
  const isGroup = message.key.remoteJid?.includes("@g.us") ?? false;
  logger.debug("message", message);
  return {
    from: sender.resolved ? revWhatsAppId(sender.phone) : "",
    lid: sender.resolved ? undefined : jidToPhoneDigits(sender.lid),
    pushName: message.pushName || undefined,
    id: message.key.id ?? "",
    timestamp: Math.floor(Number(message.messageTimestamp)).toString(),
    type: isAudio ? "audio64" : (found?.kind ?? "text"),
    from_me: message.key.fromMe ?? false,
    text: isAudio
      ? {
          audio: await downloadMedia(message),
        }
      : {
          body: found
            ? ((found.media.caption as string) ?? "")
            : (message.message?.extendedTextMessage?.text ??
              message.message?.conversation ??
              ""),
        },
    media: found && !isAudio ? await downloadMedia(message) : undefined,
    context:
      isGroup || quote
        ? {
            ...(quote ?? {}),
            group_id: isGroup ? (message.key.remoteJid ?? "") : undefined,
          }
        : undefined,
    fullBody: JSON.stringify(message),
  };
}

/**
 * Resolve o remetente de cada mensagem (telefone real ou, na falta dele,
 * o lid cru). Nada é segurado: a mensagem sempre vai pro webhook, só que
 * marcada como lid quando o telefone ainda não é conhecido — quem decide o
 * que fazer com isso (ex: não criar lead com "telefone" inválido) é o
 * backend consumidor.
 */
async function resolveMessages(
  waService: WhatsappService,
  messages: WAMessage[],
): Promise<{ message: WAMessage; sender: ResolvedSender }[]> {
  const results: { message: WAMessage; sender: ResolvedSender }[] = [];
  for (const message of messages) {
    const rawJid = getRawSenderJid(message);
    const sender = await waService.resolveSenderJid(rawJid);
    if (!sender.resolved) {
      logger.warn(
        `Mensagem de lid ainda não resolvido, enviando marcada: ${rawJid}`,
      );
      await waService.requestPhoneNumber(rawJid);
    }
    results.push({ message, sender });
  }
  return results;
}

async function buildMessageChange(
  client: Model<any, any>,
  waService: WhatsappService,
  messages: WAMessage[],
): Promise<WhatsAppChange | null> {
  const resolved = await resolveMessages(waService, messages);
  if (resolved.length === 0) return null;

  const contacts = resolved.map(({ message, sender }) => ({
    profile: {
      name: message.pushName ?? "",
      lid: message.key.participant ?? message.key.remoteJid ?? "",
    },
    wa_id: sender.resolved ? sender.phone : "",
    lid: sender.resolved ? undefined : jidToPhoneDigits(sender.lid),
  }));
  return {
    value: {
      messaging_product: "whatsapp",
      metadata: {
        display_phone_number: client.get("name") as string,
        phone_number_id: client.get("clientId") as string,
      },
      contacts: contacts,
      messages: await Promise.all(
        resolved.map(({ message, sender }) => formatMessage(message, sender)),
      ),
    },
    field: "messages",
  };
}
async function buildStatusChange(
  client: Model<any, any>,
  messageAcks: WAMessage[],
): Promise<WhatsAppChange> {
  return {
    value: {
      messaging_product: "whatsapp",
      metadata: {
        display_phone_number: client.get("name") as string,
        phone_number_id: client.get("clientId") as string,
      },
      statuses: messageAcks?.map(formatStatus),
    },
    field: "message_status",
  };
}

/** Texto e arquivos viram webhook; grupos e status ficam de fora. */
export function isForwardable(message: WAMessage): boolean {
  if (
    message.status === 0 ||
    !message.key.remoteJid ||
    !message.key.id ||
    message.key.remoteJid === "status@broadcast"
  )
    return false;
  return !!(
    mediaOf(message) ||
    message.message?.extendedTextMessage?.text ||
    message.message?.conversation
  );
}

const HISTORY_BATCH_SIZE = 50;

const HISTORY_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

async function discardOldHistory() {
  await SyncedHistory.destroy({
    where: {
      messageTimestamp: {
        [Op.lt]: Math.floor(Date.now() / 1000) - HISTORY_MAX_AGE_SECONDS,
      },
    },
  });
}

/**
 * Guarda o histórico que o celular mandou, sem avisar o backend: ele pede uma
 * vez, um tempo depois do pareamento (ver `sendStoredHistory`). Arquivo antigo
 * fica só como marcador, sem baixar.
 */
export async function storeHistory(
  client: Model<any, any>,
  messages: WAMessage[],
) {
  const clientId = client.get("clientId") as string;
  const rows = messages
    .filter(isForwardable)
    .filter((message) => !message.key.remoteJid?.endsWith("@g.us"))
    .map((message) => {
      const found = mediaOf(message);
      const caption = found?.media.caption as string | undefined;
      const messageTimestamp = Number(message.messageTimestamp);
      return {
        clientId,
        messageId: message.key.id as string,
        messageTimestamp,
        message: JSON.stringify({
          key: message.key,
          pushName: message.pushName,
          messageTimestamp,
          message: found
            ? {
                conversation: [MEDIA_LABELS[found.kind], caption]
                  .filter(Boolean)
                  .join(" "),
              }
            : message.message,
        }),
      };
    });
  await discardOldHistory();
  if (rows.length) {
    await SyncedHistory.bulkCreate(rows, { ignoreDuplicates: true });
  }
}

/**
 * Manda ao webhook o histórico guardado, marcado com `history: true` para o
 * backend só registrar (sem responder). Não se pede telefone de lid: seria uma
 * mensagem nova para uma conversa velha. Devolve quantas mensagens foram.
 */
export async function sendStoredHistory(
  client: Model<any, any>,
  waService: WhatsappService,
): Promise<number> {
  await client.reload();
  const webhookUrl = client.get("webHook") as string | null;
  if (!webhookUrl) return 0;
  const clientId = client.get("clientId") as string;
  await discardOldHistory();
  const rows = await SyncedHistory.findAll({
    where: { clientId },
    order: [["messageTimestamp", "ASC"]],
  });
  const stored = rows.map(
    (row) => JSON.parse(row.get("message") as string) as WAMessage,
  );

  for (let start = 0; start < stored.length; start += HISTORY_BATCH_SIZE) {
    try {
      const batch = [];
      for (const message of stored.slice(start, start + HISTORY_BATCH_SIZE)) {
        const sender = await waService.resolveSenderJid(
          getRawSenderJid(message),
        );
        batch.push({
          ...(await formatMessage(message, sender)),
          history: true,
        });
      }
      await deliverWebhook(clientId, webhookUrl, {
        object: "whatsapp_web_account",
        entry: [
          {
            id: clientId,
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: {
                    display_phone_number: client.get("name") as string,
                    phone_number_id: clientId,
                  },
                  messages: batch,
                },
              },
            ],
          },
        ],
      });
      // Carregado uma vez só: a fila de entrega passa a ser a dona do lote.
      await SyncedHistory.destroy({
        where: {
          clientId,
          messageId: batch.map((message) => message.id),
        },
      });
    } catch (error) {
      log.warn("Failed to notify webhook of history:", error);
    }
  }
  return stored.length;
}

/** Avisa que um QR code foi lido: é quando o backend agenda a carga do histórico. */
export async function notifyPaired(client: Model<any, any>) {
  const webhookUrl = client.get("webHook") as string | null;
  if (!webhookUrl) return;
  const clientId = client.get("clientId") as string;
  await deliverWebhook(clientId, webhookUrl, {
    object: "whatsapp_web_account",
    entry: [
      {
        id: clientId,
        changes: [
          {
            field: "whatsapp_web_paired",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: client.get("name") as string,
                phone_number_id: clientId,
              },
            },
          },
        ],
      },
    ],
  });
}

export async function webhookHandler(
  client: Model<any, any>,
  waService: WhatsappService,
  messages: WAMessage[],
  messageAcks: WAMessage[],
) {
  if (messages.length == 0 && messageAcks.length == 0) return true;
  await client.reload();
  const webhookUrl = client.get("webHook") as string | null;
  try {
    const payload: WhatsAppWebhookPayload = {
      object: "whatsapp_web_account",
      entry: [
        {
          id: client.get("clientId") as string,
          changes: [] as any[],
        },
      ],
    };
    if (messages.length > 0) {
      const change = await buildMessageChange(client, waService, messages);
      if (change) payload.entry[0].changes.push(change);
    }
    if (messageAcks.length > 0) {
      payload.entry[0].changes.push(
        await buildStatusChange(client, messageAcks),
      );
    }
    if (payload.entry[0].changes.length === 0) return true;
    // O conteúdo dos arquivos vai em base64: fora do log.
    log.debug("Payload webhook: ", {
      entry: JSON.parse(
        JSON.stringify(payload.entry[0].changes, (key, value) =>
          key === "data" ? "[omitido]" : value,
        ),
      ),
      url: webhookUrl,
    });
    if (webhookUrl) {
      await deliverWebhook(
        client.get("clientId") as string,
        webhookUrl,
        payload,
      );
    }
  } catch (error) {
    log.warn("Failed to notify webhook of message:", error);
    return false;
  }
  return true;
}

/**
 * Chamado quando o Baileys resolve um par lid/telefone (`lid-mapping.update`),
 * por exemplo depois que o contato aceita compartilhar o número após um
 * `requestPhoneNumber`. Grava no mapeamento global e avisa o backend com um
 * evento dedicado (`lid_resolved`) para que ele troque as referências ao lid
 * pelo telefone real e continue o fluxo normalmente.
 */
export async function handleLidMappingUpdate(
  client: Model<any, any>,
  mapping: { lid: string; pn: string },
) {
  const lid = jidToPhoneDigits(mapping.lid);
  const phone = jidToPhoneDigits(mapping.pn);
  await storeLidMapping(mapping.lid, phone);

  const webhookUrl = client.get("webHook") as string | null;
  if (!webhookUrl) return;

  const payload: WhatsAppWebhookPayload = {
    object: "whatsapp_web_account",
    entry: [
      {
        id: client.get("clientId") as string,
        changes: [
          {
            field: "lid_resolved",
            value: {
              phone_number_id: client.get("clientId") as string,
              lid,
              phone,
            },
          },
        ],
      },
    ],
  };
  try {
    log.debug("Payload webhook (lid_resolved): ", {
      entry: payload.entry[0].changes,
      url: webhookUrl,
    });
    await deliverWebhook(client.get("clientId") as string, webhookUrl, payload);
  } catch (error) {
    log.warn("Failed to notify webhook of lid_resolved:", error);
  }
}
