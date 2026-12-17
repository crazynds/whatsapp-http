import express, { Request, Response } from "express";
import {
  checkNumber,
  getChat,
  getChats,
  profilePictureUrl,
  sendMessage,
  setTyping,
} from "../whatsapp_api";
import multer from "multer";
import path from "path";
import fs from "fs";
import { clients } from "../whatsapp_api";
import ClientModel from "../models/client";
import log from "../lib/logger";
import { getWhatsAppId } from "../whatsapp_api/formatNumbers";
import { sendStoredHistory } from "../whatsapp_api/webhook";

const uploadDir = path.join(process.cwd(), "data/uploads");
const upload = multer({ dest: uploadDir });
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Rede de segurança: a rota apaga o upload ao terminar, mas um restart no meio
 * do envio (ou uma falha antiga) deixaria o arquivo para sempre no disco.
 * Nenhum envio leva uma hora, então o que passou disso é lixo.
 */
async function sweepUploads() {
  try {
    const now = Date.now();
    for (const name of await fs.promises.readdir(uploadDir)) {
      const file = path.join(uploadDir, name);
      const stat = await fs.promises.stat(file);
      if (stat.isFile() && now - stat.mtimeMs > UPLOAD_MAX_AGE_MS) {
        await fs.promises.unlink(file);
      }
    }
  } catch (err) {
    log.error(`Failed to sweep uploads: ${err}`);
  }
}
void sweepUploads();
setInterval(sweepUploads, UPLOAD_MAX_AGE_MS).unref();

const router = express.Router();

/**
 * Busca o client e garante que ele está conectado ao WhatsApp agora. Se não
 * estiver, já responde com o erro adequado e retorna null.
 *
 * Não usa findClient: ele sobe uma sessão nova sob demanda e, se ela não
 * estiver pronta, apaga o client do banco.
 */
async function getConnectedClient(clientId: unknown, res: Response) {
  const model =
    typeof clientId === "string" && clientId
      ? await ClientModel.findByPk(clientId)
      : null;
  if (!model) {
    res.status(404).json({ code: "client_not_found", error: "Client not found" });
    return null;
  }

  const waService = clients[clientId as string];
  if (waService?.isConnected()) return model;

  const status = waService?.getStatus();
  if (!model.get("ready") || status === "qrCode" || status === "closed") {
    res.status(409).json({
      code: "device_disconnected",
      error:
        "Device is disconnected from WhatsApp, the QR code must be scanned again",
    });
  } else {
    res.status(503).json({
      code: "device_offline",
      error:
        "Device is not connected to WhatsApp right now (reconnecting), try again in a few seconds",
    });
  }
  return null;
}

// /**
//  * @swagger
//  * /api/message/chat:
//  *   get:
//  *     tags: [Messages]
//  *     summary: Get all chats for a client
//  *     parameters:
//  *       - in: query
//  *         name: clientId
//  *         required: true
//  *         schema:
//  *           type: string
//  *         description: The client ID
//  *     responses:
//  *       200:
//  *         description: List of chats retrieved successfully
//  *         content:
//  *           application/json:
//  *             schema:
//  *               type: array
//  *               items:
//  *                 $ref: '#/components/schemas/Chat'
//  *       400:
//  *         description: Client not ready
//  *       404:
//  *         description: Client not found
//  */
// router.get("/chat", async (req: Request, res: Response) => {
//   const id = req.query.clientId;
//   const client = await findClient(id);

//   if (!client) return res.status(404).send("Client not found");
//   if (!client.get("ready")) return res.status(400).send("Client not ready");

//   try {
//     const chats = await getChats(client);
//     res.json(chats);
//   } catch (err) {
//     res.status(500).json({ error: `error getting chats: ${err}` });
//   }
// });

// /**
//  * @swagger
//  * /api/message/chat/{chatId}:
//  *   get:
//  *     tags: [Messages]
//  *     summary: Get a specific chat
//  *     parameters:
//  *       - in: query
//  *         name: clientId
//  *         required: true
//  *         schema:
//  *           type: string
//  *         description: The client ID
//  *       - in: path
//  *         name: chatId
//  *         required: true
//  *         schema:
//  *           type: string
//  *         description: The chat ID (without @c.us or @g.us suffix)
//  *       - in: query
//  *         name: group
//  *         schema:
//  *           type: string
//  *         description: Set to 'true' if this is a group chat
//  *     responses:
//  *       200:
//  *         description: Chat details retrieved successfully
//  *         content:
//  *           application/json:
//  *             schema:
//  *               $ref: '#/components/schemas/Chat'
//  *       400:
//  *         description: Client not ready
//  *       404:
//  *         description: Client or chat not found
//  */
// router.get("/chat/:chatId", async (req: Request, res: Response) => {
//   const client = await findClient(req.query.clientId);
//   if (!client) return res.status(404).send("Client not found");
//   if (!client.get("ready")) return res.status(400).send("Client not ready");

//   const chatId = normalizeChatId(
//     req.params.chatId,
//     req.query.group as string | undefined
//   );

//   try {
//     const chat = await getChat(client, chatId);
//     res.json(chat);
//   } catch (err) {
//     res.status(500).json({ error: `error getting chat: ${err}` });
//   }
// });

/**
 * @swagger
 * /api/message/chat/{chatId}:
 *   post:
 *     tags: [Messages]
 *     summary: Send a message to a chat
 *     description: |
 *       Send a text message or media to a chat. For media messages, use multipart/form-data.
 *       The chatId can be provided without @c.us or @g.us suffix.
 *     parameters:
 *       - in: query
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *         description: The client ID
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *         description: The chat ID (send with @g.us suffix to send to a group chat)
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               message:
 *                 type: string
 *                 description: The text message to send
 *               media:
 *                 type: string
 *                 format: binary
 *                 description: Media file to send (image, video, document, etc.)
 *               response_to_id:
 *                 type: string
 *                 description: ID of the message to reply to (optional)
 *               simulate_typing:
 *                 type: boolean
 *                 description: |
 *                   If true, shows "typing..." (or "recording audio..." for voice
 *                   messages) and waits a delay proportional to the text length
 *                   before sending. Can also be passed as a query parameter.
 *     responses:
 *       200:
 *         description: '{ id }' of the sent message, used by delivery/read statuses (responds only after the send completes)
 *       404:
 *         description: Client not found (code client_not_found)
 *       409:
 *         description: Device disconnected, the QR code must be scanned again (code device_disconnected)
 *       500:
 *         description: WhatsApp rejected or failed to send the message (code send_failed)
 *       503:
 *         description: Device temporarily offline / reconnecting, try again later (code device_offline)
 */
router.post(
  "/chat/:chatId",
  upload.single("media"),
  async (req: Request, res: Response) => {
    const client = await getConnectedClient(req.query.clientId, res);
    if (!client) {
      if (req.file) fs.promises.unlink(req.file.path).catch(() => {});
      return;
    }

    const chatId = getWhatsAppId(req.params.chatId);

    const { message, response_to_id } = req.body;
    const simulateTyping =
      req.query.simulate_typing === "true" ||
      req.body?.simulate_typing === "true" ||
      req.body?.simulate_typing === true;

    let finalMediaPath: string | null = null;
    let mimetype: string | null = null;
    let fileName: string | null = null;

    try {
      let isVoice: boolean = false;
      if (req.file) {
        isVoice = req.query.voice === "true";
        mimetype = req.file.mimetype ?? null;
        fileName = req.file.originalname ?? null;

        // Usa o arquivo onde o multer o gravou. Mover para outra pasta com
        // rename falha (EXDEV) quando uploads e media são volumes diferentes,
        // e o nome que o destinatário vê já vem de `fileName`.
        finalMediaPath = req.file.path;
      }

      // Aguarda o envio para que quem chamou saiba se a mensagem saiu
      const id = await sendMessage(
        client,
        chatId,
        message ?? null,
        finalMediaPath,
        mimetype,
        response_to_id ?? null,
        isVoice,
        simulateTyping,
        fileName
      );
      res.status(200).json({ id: id ?? null });
    } catch (err) {
      log.error(`Failed to send message: ${err}`);
      res
        .status(500)
        .json({ code: "send_failed", error: `error sending message: ${err}` });
    } finally {
      if (finalMediaPath) {
        try {
          await fs.promises.unlink(finalMediaPath);
        } catch (unlinkErr) {
          log.error(`Failed to delete media file: ${finalMediaPath}`, unlinkErr);
        }
      }
    }
  }
);

/**
 * @swagger
 * /api/message/chat/{chatId}/typing:
 *   post:
 *     tags: [Messages]
 *     summary: Turn the "typing..." indicator on or off for a chat
 *     description: |
 *       While on, the indicator is refreshed automatically until it is turned
 *       off, a message is sent to the same chat, or a safety limit is reached.
 *     parameters:
 *       - in: query
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *         description: The client ID
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *         description: The chat ID (send with @g.us suffix for a group chat)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               typing:
 *                 type: boolean
 *                 description: true to show "typing...", false to clear it
 *     responses:
 *       200:
 *         description: Presence updated
 *       404:
 *         description: Client not found (code client_not_found)
 *       409:
 *         description: Device disconnected, the QR code must be scanned again (code device_disconnected)
 *       503:
 *         description: Device temporarily offline / reconnecting, try again later (code device_offline)
 */
router.post("/chat/:chatId/typing", async (req: Request, res: Response) => {
  const client = await getConnectedClient(req.query.clientId, res);
  if (!client) return;

  const chatId = getWhatsAppId(req.params.chatId);
  const typing = req.body?.typing !== false;

  try {
    await setTyping(client, chatId, typing);
    res.status(200).send("OK");
  } catch (err) {
    res.status(500).json({ error: `error updating typing state: ${err}` });
  }
});

/**
 * @swagger
 * /api/message/chat/{chatId}/picture:
 *   get:
 *     tags: [Messages]
 *     summary: Get the profile picture URL of a contact
 *     parameters:
 *       - in: query
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: '{ url }, url is empty when there is no visible picture'
 *       404:
 *         description: Client not found (code client_not_found)
 *       409:
 *         description: Device disconnected (code device_disconnected)
 *       503:
 *         description: Device temporarily offline (code device_offline)
 */
router.get("/chat/:chatId/picture", async (req: Request, res: Response) => {
  const client = await getConnectedClient(req.query.clientId, res);
  if (!client) return;

  try {
    const url = await profilePictureUrl(
      client,
      getWhatsAppId(req.params.chatId),
    );
    res.status(200).json({ url });
  } catch (err) {
    res.status(500).json({ error: `error getting profile picture: ${err}` });
  }
});

/**
 * @swagger
 * /api/message/history:
 *   post:
 *     tags: [Messages]
 *     summary: Send the stored history of the last 7 days to the webhook
 *     description: History is only delivered when requested here.
 *     parameters:
 *       - in: query
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: '{ messages }, how many stored messages were sent'
 *       404:
 *         description: Client not found (code client_not_found)
 *       409:
 *         description: Device disconnected (code device_disconnected)
 *       503:
 *         description: Device temporarily offline (code device_offline)
 */
router.post("/history", async (req: Request, res: Response) => {
  const client = await getConnectedClient(req.query.clientId, res);
  if (!client) return;

  try {
    const messages = await sendStoredHistory(
      client,
      clients[req.query.clientId as string],
    );
    res.status(200).json({ messages });
  } catch (err) {
    log.error(`Failed to send history: ${err}`);
    res.status(500).json({ error: `error sending history: ${err}` });
  }
});

export default router;
