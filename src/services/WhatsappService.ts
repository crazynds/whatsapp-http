import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  WASocket,
  BaileysEventMap,
  AuthenticationState,
  BufferJSON,
  AnyMessageContent,
  normalizeMessageContent,
} from "baileys";
import { Boom } from "@hapi/boom";
import * as path from "path";
import logger from "../lib/logger";
import { ILogger } from "baileys/lib/Utils/logger";
import fs from "fs";
import { useSQLiteAuthState } from "./sqlite-state";
import {
  resolveSenderJid,
  ResolvedSender,
  shouldRequestPhoneNumber,
  queueLidMappingImport,
} from "./lidMappingService";
import { isLidUser } from "baileys";
import { findOrCreateClient } from "../models/client";
import { getOrCreateFingerprint } from "./browserFingerprint";

interface ChatInfo {
  id: string;
  name: string;
  isGroup: boolean;
}

// Cacheia a versão resolvida em memória: buscar de novo a cada reconexão
// só adiciona latência e mais um ponto de falha externo bem na hora em
// que já se está tentando se recuperar de uma queda de conexão. Não é
// randomizada por client: precisa ser uma versão de protocolo realmente
// suportada pelos servidores do WhatsApp, então "variar" aqui vem de forma
// natural apenas pelo momento em que cada client se conectou pela primeira vez.
let cachedVersion: any | null = null;

const resolveWaVersion = async (): Promise<any> => {
  if (cachedVersion) return cachedVersion;
  const waVersion = await fetchLatestWaConnectVersion();
  const { version: baileysVersion } = await fetchLatestBaileysVersion();
  cachedVersion = waVersion ? waVersion.version : baileysVersion;
  return cachedVersion;
};

const fetchLatestWaConnectVersion = async (options = {}) => {
  try {
    const response = await fetch("https://wppconnect.io/whatsapp-versions/", {
      method: "GET",
    });
    if (!response.ok) {
      throw new Boom(`Failed to fetch sw.js: ${response.statusText}`, {
        statusCode: response.status,
      });
    }
    const data = await response.text();
    const regex = /(\d+)\.(\d+)\.(\d+)-alpha/g;
    const match = regex.exec(data);
    if (!match) {
      return false;
    }
    const [full, major, minor, patch] = match;
    return {
      version: [Number(major), Number(minor), Number(patch)],
      isLatest: true,
    };
  } catch (error) {
    return false;
  }
};

export class WhatsappService {
  private sock: WASocket | null = null;
  private sessionId: string;
  private callbacks: { [key: string]: CallableFunction } = {};
  private status = "off";
  private removeCreds: (() => Promise<void>) | null = null;
  private reconnectAttempts = 0;
  /** Recusas seguidas do servidor do WhatsApp; zera quando a conexão abre. */
  private serverFailures = 0;
  private lidImportQueued = false;
  /** Renovação do "digitando..." por conversa, enquanto o backend gera a resposta. */
  private typingTimers = new Map<string, NodeJS.Timeout>();

  /**
   * O WhatsApp apaga o "digitando..." do destinatário depois de alguns
   * segundos sem novo sinal, então ele é renovado nesse intervalo.
   */
  private static readonly TYPING_REFRESH_MS = 8_000;
  /** Teto de segurança: se o backend nunca mandar parar, o indicador some sozinho. */
  private static readonly TYPING_MAX_MS = 120_000;
  /**
   * Limite de recusas seguidas do servidor do WhatsApp sem nenhuma conexão
   * bem-sucedida no meio. Ao atingir, a sessão é tratada como deslogada, em
   * vez de ficar tentando para sempre (já houve sessão com 838 tentativas em
   * 40h). Falhas de rede ou locais não contam: sem chegar ao servidor não dá
   * para saber se a sessão é válida, então elas só seguem com o backoff.
   */
  private static readonly MAX_SERVER_FAILURES = 30;
  /**
   * Ciclos seguidos de QR expirado (408 "QR refs attempts ended", ~2,5 min
   * cada) numa sessão ainda não pareada antes de parar. Sem isso a sessão
   * gerava QR para sempre (já houve 149 tentativas seguidas); a próxima
   * chamada de /client/qrCode cria uma sessão nova e volta a gerar QR.
   */
  private static readonly MAX_QR_CYCLES = 3;
  private qrCycles = 0;
  /** Até quanto para trás o histórico sincronizado é repassado ao webhook. */
  private static readonly HISTORY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  /**
   * Encerra o socket anterior (sem deslogar/apagar credenciais) antes de
   * abrir um novo, para não deixar listeners e a conexão WS antiga
   * penduradas em memória.
   */
  private teardownSocket() {
    this.clearAllTypingTimers();
    if (!this.sock) return;
    try {
      const events: (keyof BaileysEventMap)[] = [
        "creds.update",
        "connection.update",
        "messages.upsert",
        "messaging-history.set",
        "messages.update",
        "lid-mapping.update",
      ];
      for (const event of events) this.sock.ev.removeAllListeners(event);
      this.sock.end(new Error("reconnecting"));
    } catch (e) {}
    this.sock = null;
  }

  /**
   * Reconecta com backoff exponencial (1s, 2s, 4s... até 30s) para não
   * entrar em loop apertado de reconexões quando a rede está instável.
   */
  private scheduleReconnect(sessionDir: string, error?: unknown) {
    const reason = WhatsappService.describeError(error);
    if (WhatsappService.isServerRejection(error)) {
      this.serverFailures += 1;
      if (this.serverFailures >= WhatsappService.MAX_SERVER_FAILURES) {
        logger.error(
          `${this.sessionId} - servidor do WhatsApp recusou ${this.serverFailures} conexões seguidas, sessão será deslogada (último motivo: ${reason})`,
        );
        this.logoutPermanently();
        return;
      }
    }
    this.status = "reconnecting";
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30_000, 1000 * 2 ** (this.reconnectAttempts - 1));
    logger.warn(
      `${this.sessionId} - reconectando em ${delayMs}ms (tentativa ${this.reconnectAttempts}, recusas do servidor ${this.serverFailures}/${WhatsappService.MAX_SERVER_FAILURES}, motivo: ${reason})`,
    );
    setTimeout(() => {
      this.connect(sessionDir);
    }, delayMs);
  }

  /**
   * Inicializa a sessão do WhatsApp. Nunca rejeita: se a abertura falhar
   * (ex: banco travado com ConnectionAcquireTimeoutError), agenda outra
   * tentativa. Antes a falha virava uma rejeição solta e a sessão ficava
   * parada para sempre, sem socket e sem nova tentativa.
   */
  public async connect(sessionDir: string): Promise<void> {
    try {
      await this.openSocket(sessionDir);
    } catch (error) {
      if (this.status === "closed") return;
      logger.error(`${this.sessionId} - falha ao conectar`, error);
      this.scheduleReconnect(sessionDir, error);
    }
  }

  private async openSocket(sessionDir: string): Promise<void> {
    this.teardownSocket();
    const oldSessionDir = path.join(sessionDir, `${this.sessionId}`);
    const oldState = await useMultiFileAuthState(oldSessionDir);
    const old = false;
    var state: AuthenticationState,
      saveCreds: (newCreds: any) => Promise<void>,
      removeCreds: (() => Promise<void>) | undefined,
      dbState: Awaited<ReturnType<typeof useSQLiteAuthState>> | undefined;
    if (old) {
      state = oldState.state;
      saveCreds = oldState.saveCreds;
    } else {
      dbState = await await useSQLiteAuthState({
        filename: "data/session.db",
        sessionId: this.sessionId,
      });
      state = dbState.state;
      saveCreds = dbState.saveCreds;
      removeCreds = dbState.removeCreds;
      if (oldState.state.creds.me?.id) {
        await dbState.setCreds(oldState.state.creds);
        dbState = await await useSQLiteAuthState({
          filename: "data/session.db",
          sessionId: this.sessionId,
        });
        state = dbState.state;
        saveCreds = dbState.saveCreds;
        removeCreds = dbState.removeCreds;

        if (fs.existsSync(oldSessionDir)) {
          fs.rmSync(oldSessionDir, { recursive: true });
        }
      }
    }
    this.removeCreds = removeCreds ?? null;

    // Só na primeira conexão: reconexões não trazem mapeamentos novos no auth
    // state e a importação varre milhares de linhas a cada vez.
    if (dbState?.db && !this.lidImportQueued) {
      this.lidImportQueued = true;
      queueLidMappingImport(dbState.db, this.sessionId);
    }

    const [clientModel] = await findOrCreateClient(this.sessionId);
    const browser = await getOrCreateFingerprint(clientModel);
    const version = await resolveWaVersion();
    const sessionId = this.sessionId;
    const customLogger = {
      level: logger.level,
      child(obj: Record<string, any>) {
        return customLogger;
      },
      trace(obj: any, msg?: string) {
        return null;
      },
      debug(obj: any, msg?: string) {
        // Só vai para o log completo em arquivo (o console fica em http)
        if (typeof obj === "string") logger.debug(sessionId + " - " + obj);
        else if (msg) logger.debug(sessionId + " - " + msg, { dados: obj });
      },
      // O Baileys chama tanto logger.x(obj, "msg") quanto logger.x("msg");
      // antes a segunda forma era descartada e sumiam linhas como
      // "handled N offline messages".
      info(obj: any, msg?: string) {
        if (typeof obj === "string") {
          logger.info(sessionId + " - " + obj);
          return;
        }
        if (!msg) {
          logger.debug(sessionId + " - info", { dados: obj });
          return;
        }
        switch (msg) {
          case "connected to WA":
          case "not logged in, attempting registration...":
            logger.debug(sessionId + " - " + msg, { dados: obj });
            break;
          default:
            logger.info(sessionId + " - " + msg);
            // Detalhes só no log completo em arquivo
            if (obj && Object.keys(obj).length)
              logger.debug(sessionId + " - " + msg + " (detalhes)", {
                dados: obj,
              });
        }
      },
      warn(obj: any, msg?: string) {
        if (typeof obj === "string") logger.warn(sessionId + " - " + obj);
        else if (msg) logger.warn(sessionId + " - " + msg, obj);
      },
      error(obj: any, msg?: string) {
        if (typeof obj === "string") logger.error(sessionId + " - " + obj);
        else if (msg) logger.error(sessionId + " - " + msg, obj);
      },
    } as ILogger;
    this.sock = makeWASocket({
      version,
      auth: state,
      browser,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Sem isto o Baileys reemite como upsert "append" cada mensagem enviada
      // pela API, e ela voltaria como webhook (ver handler de messages.upsert).
      emitOwnEvents: false,
      logger: customLogger,
    });

    this.status = "started";
    this.drainOfflineQueue(this.sock);

    this.sock.ev.on("creds.update", saveCreds);

    this.sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        this.status = "qrCode";
        if ("qrCode" in this.callbacks) this.callbacks["qrCode"](qr);
      }
      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        // Só logout (sessão revogada pelo usuário) é permanente; qualquer outro
        // motivo (rede, timeout, restart, status desconhecido/não-Boom, etc.)
        // deve reconectar, senão blips transitórios acabam apagando a sessão
        // como se fosse logout. badSession NÃO entra aqui: ele vale 500, o
        // mesmo código que o Baileys usa como default para qualquer
        // stream:error desconhecido (ex: <stream:error><ack/></stream:error>),
        // então tratar 500 como permanente apaga sessões saudáveis.
        const isPermanent = statusCode === DisconnectReason.loggedOut;
        const qrExpired =
          !state.creds.me?.id && statusCode === DisconnectReason.timedOut;
        if (qrExpired) {
          this.qrCycles += 1;
          if (this.qrCycles >= WhatsappService.MAX_QR_CYCLES) {
            this.stopQrCode();
            return;
          }
        }

        if (!isPermanent) {
          this.scheduleReconnect(sessionDir, lastDisconnect?.error);
        } else {
          logger.error("Disconected, reason: ", lastDisconnect?.error);
          this.logoutPermanently();
        }
      } else if (connection === "open") {
        this.reconnectAttempts = 0;
        this.serverFailures = 0;
        this.qrCycles = 0;
        this.status = "opened";
        if ("open" in this.callbacks) this.callbacks["open"]();
      }
    });

    this.sock.ev.on("messages.upsert", async (m) => {
      // Registro de tudo que chega, antes de qualquer filtro: resumo no
      // console e a mensagem inteira no log completo em arquivo.
      for (const msg of m.messages) {
        logger.http(
          `${this.sessionId} - recebida (${m.type}) from=${msg.key.remoteJid} alt=${msg.key.remoteJidAlt ?? "-"} fromMe=${msg.key.fromMe} id=${msg.key.id} tipo=${Object.keys(msg.message ?? {}).join(",") || "vazio"}`,
        );
        logger.debug(`${this.sessionId} - recebida (conteúdo)`, {
          dados: { type: m.type, mensagem: msg },
        });
      }
      // "append" não é histórico: é como o Baileys entrega as mensagens que
      // chegaram enquanto a sessão estava desconectada (fila offline). Ignorar
      // esse tipo descartava tudo que chegou durante reconexões e restarts, e
      // enquanto a fila não esvazia até as mensagens novas vêm por ela.
      // Newsletters também chegam como "append" e não interessam.
      const messages =
        m.type === "notify"
          ? m.messages
          : m.messages.filter(
              (msg) => !msg.key.remoteJid?.endsWith("@newsletter"),
            );
      // Conversas com mensagens temporárias, visualização única, edições etc.
      // chegam embrulhadas (ex: ephemeralMessage.message.conversation). Sem
      // desembrulhar, o filtro de texto/áudio descartava essas mensagens.
      for (const msg of messages) {
        const content = normalizeMessageContent(msg.message);
        if (content) msg.message = content;
      }
      if (messages.length && "message" in this.callbacks)
        this.callbacks["message"]({ ...m, messages });
    });
    this.sock.ev.on(
      "messaging-history.set",
      ({
        chats: newChats,
        contacts: newContacts,
        messages: newMessages,
        syncType,
      }) => {
        // Histórico que o celular manda ao parear (e em algumas reconexões):
        // cobre o que se perdeu enquanto a sessão não existia.
        const since = Date.now() / 1000 - WhatsappService.HISTORY_WINDOW_SECONDS;
        const recent = newMessages.filter(
          (msg) => Number(msg.messageTimestamp) >= since,
        );
        if (!recent.length) return;
        for (const msg of recent) {
          const content = normalizeMessageContent(msg.message);
          if (content) msg.message = content;
        }
        logger.info(
          `${this.sessionId} - histórico: ${recent.length} mensagem(ns) da última semana (tipo ${syncType})`,
        );
        if ("history" in this.callbacks) this.callbacks["history"](recent);
      },
    );
    this.sock.ev.on("creds.update", (creds) => {
      if ("credentials" in this.callbacks) this.callbacks["credentials"](creds);
    });
    this.sock.ev.on("messages.update", (m) => {
      if ("update" in this.callbacks) this.callbacks["update"](m);
    });
    this.sock.ev.on("lid-mapping.update", (mapping) => {
      if ("lidMapping" in this.callbacks) this.callbacks["lidMapping"](mapping);
    });
  }

  /**
   * Ao conectar, o Baileys pede ao WhatsApp só o primeiro lote (100 itens) da
   * fila de mensagens recebidas enquanto a sessão estava fora e nunca pede o
   * resto. Com uma fila maior que isso, o restante fica parado no servidor e as
   * mensagens novas entram atrás dele: a sessão aparece conectada, mas não
   * recebe nada até a próxima reconexão puxar mais 100. Aqui pedimos o próximo
   * lote sempre que o anterior chega inteiro, até o servidor avisar o fim.
   */
  private drainOfflineQueue(sock: WASocket) {
    const BATCH_SIZE = 100;
    let receivedInBatch = 0;
    let batches = 1;
    let done = false;
    const onNode = (node: { attrs?: { offline?: string } }) => {
      if (done || !node?.attrs?.offline) return;
      receivedInBatch += 1;
      if (receivedInBatch < BATCH_SIZE) return;
      receivedInBatch = 0;
      batches += 1;
      logger.info(
        `${this.sessionId} - pedindo lote ${batches} da fila offline`,
      );
      sock
        .sendNode({
          tag: "ib",
          attrs: {},
          content: [
            { tag: "offline_batch", attrs: { count: String(BATCH_SIZE) } },
          ],
        })
        .catch((error) =>
          logger.warn(`${this.sessionId} - falha ao pedir lote offline`, error),
        );
    };
    for (const tag of ["message", "receipt", "notification", "call"])
      sock.ws.on(`CB:${tag}`, onNode);
    sock.ws.on("CB:ib,,offline", () => {
      if (!done && batches > 1)
        logger.info(
          `${this.sessionId} - fila offline esvaziada em ${batches} lotes`,
        );
      done = true;
    });
  }

  public on(event: keyof BaileysEventMap, callback: any) {
    if (!this.sock) throw new Error("Socket não inicializado");
    this.sock.ev.on(event, callback);
  }

  public onQrCode(callback: CallableFunction) {
    this.callbacks["qrCode"] = callback;
  }
  public onOpen(callback: CallableFunction) {
    this.callbacks["open"] = callback;
  }
  public onClose(callback: CallableFunction) {
    this.callbacks["close"] = callback;
  }
  public onUpdate(callback: (arg: BaileysEventMap["messages.update"]) => void) {
    this.callbacks["update"] = callback;
  }
  public onCredentials(
    callback: (arg: BaileysEventMap["creds.update"]) => void,
  ) {
    this.callbacks["credentials"] = callback;
  }
  public onMessage(
    callback: (arg: BaileysEventMap["messages.upsert"]) => void,
  ) {
    this.callbacks["message"] = callback;
  }
  public onHistory(
    callback: (messages: BaileysEventMap["messaging-history.set"]["messages"]) => void,
  ) {
    this.callbacks["history"] = callback;
  }
  public onLidMapping(
    callback: (arg: BaileysEventMap["lid-mapping.update"]) => void,
  ) {
    this.callbacks["lidMapping"] = callback;
  }

  /**
   * Resolve um jid de remetente (telefone ou lid) para o telefone real,
   * usando o mapeamento global e o lidMapping nativo do Baileys.
   */
  public async resolveSenderJid(jid: string): Promise<ResolvedSender> {
    if (!this.sock) throw new Error("Socket não inicializado");
    return resolveSenderJid(this.sock, jid);
  }

  /**
   * Envia uma mensagem para um número (ou lid, quando o telefone real ainda
   * não é conhecido pelo backend).
   */
  public async sendMessage(
    to: string,
    message: string | null = null,
    mediaPath: string | null = null,
    mimetype: string | null = null,
    isVoice: boolean = false,
    simulateTyping: boolean = false,
    fileName: string | null = null,
  ) {
    if (!this.sock) throw new Error("Socket não inicializado");
    if (!message && !mediaPath)
      throw new Error("Nada para enviar: sem texto nem mídia");
    const jid = to.includes("@") ? to : `${to}@s.whatsapp.net`;
    // A mensagem assume o controle da presença: sem isto a renovação do
    // "digitando..." ainda ligada reacenderia o indicador depois do envio.
    this.clearTypingTimer(jid);

    if (simulateTyping) {
      this.sock.sendPresenceUpdate("available");
      this.sock.sendPresenceUpdate(mediaPath && isVoice ? "recording" : "composing", jid);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.log2((message?.length ?? 0) + 10) * 700),
      );
      this.sock.sendPresenceUpdate("available", jid);
    }

    const content = this.buildMessageContent(message, mediaPath, mimetype, isVoice, fileName);
    const sent = await this.sock.sendMessage(jid, content);
    if (simulateTyping) this.sock.sendPresenceUpdate("unavailable");
    // É o id que os recibos de entrega e leitura citam depois.
    return sent?.key.id ?? null;
  }

  /**
   * Liga ou desliga o "digitando..." para um contato.
   *
   * Ligado, o indicador é renovado a cada `TYPING_REFRESH_MS` até receber o
   * pedido para parar, enviar uma mensagem para o mesmo contato ou chegar em
   * `TYPING_MAX_MS`. Quem chama só precisa avisar o início e o fim.
   */
  public async setTyping(to: string, typing: boolean) {
    if (!this.sock) throw new Error("Socket não inicializado");
    const jid = to.includes("@") ? to : `${to}@s.whatsapp.net`;
    this.clearTypingTimer(jid);

    if (!typing) {
      await this.sock.sendPresenceUpdate("paused", jid);
      return;
    }

    await this.sock.sendPresenceUpdate("available");
    await this.sock.sendPresenceUpdate("composing", jid);

    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (
        !this.sock ||
        Date.now() - startedAt >= WhatsappService.TYPING_MAX_MS
      ) {
        this.clearTypingTimer(jid);
        this.sock?.sendPresenceUpdate("paused", jid).catch(() => {});
        return;
      }
      this.sock.sendPresenceUpdate("composing", jid).catch(() => {});
    }, WhatsappService.TYPING_REFRESH_MS);
    this.typingTimers.set(jid, timer);
  }

  private clearTypingTimer(jid: string) {
    const timer = this.typingTimers.get(jid);
    if (!timer) return;
    clearInterval(timer);
    this.typingTimers.delete(jid);
  }

  private clearAllTypingTimers() {
    for (const timer of this.typingTimers.values()) clearInterval(timer);
    this.typingTimers.clear();
  }

  /**
   * Pede (via prompt nativo do WhatsApp) que o dono do lid compartilhe seu
   * telefone real. Chamado ao receber uma mensagem cujo remetente ainda não
   * foi resolvido — a resposta chega depois pelo evento `lid-mapping.update`.
   * Respeita um cooldown para não repetir o pedido a cada mensagem.
   */
  public async requestPhoneNumber(lid: string): Promise<void> {
    if (!this.sock) throw new Error("Socket não inicializado");
    if (!isLidUser(lid)) return;
    if (!shouldRequestPhoneNumber(lid)) return;
    logger.info(`Solicitando telefone real para lid ${lid}`);
    await this.sock.sendMessage(lid, { requestPhoneNumber: true });
  }

  /**
   * Monta o conteúdo da mensagem do Baileys de acordo com o tipo de mídia.
   */
  private buildMessageContent(
    message: string | null,
    mediaPath: string | null,
    mimetype: string | null,
    isVoice: boolean,
    fileName: string | null = null,
  ): AnyMessageContent {
    if (!mediaPath) {
      return { text: message ?? "" };
    }
    const mime = mimetype ?? "application/octet-stream";
    const caption = message ?? undefined;
    if (mime.startsWith("image/")) {
      return { image: { url: mediaPath }, mimetype: mime, caption };
    }
    if (mime.startsWith("video/")) {
      return { video: { url: mediaPath }, mimetype: mime, caption };
    }
    if (mime.startsWith("audio/")) {
      // Nota de voz só toca no WhatsApp como "audio/ogg; codecs=opus"; com
      // "audio/ogg" puro a mensagem sai, mas o destinatário não consegue ouvir.
      const audioMime =
        isVoice && /^audio\/(ogg|opus)\b/.test(mime)
          ? "audio/ogg; codecs=opus"
          : mime;
      return { audio: { url: mediaPath }, mimetype: audioMime, ptt: isVoice };
    }
    return {
      document: { url: mediaPath },
      mimetype: mime,
      // O arquivo em disco ganha um prefixo de timestamp; quem recebe deve ver o nome enviado.
      fileName: fileName ?? path.basename(mediaPath),
      caption,
    };
  }

  // /**
  //  * Retorna a lista de contatos
  //  */
  // public getContacts() {
  //   if (!this.sock) throw new Error("Socket não inicializado");
  //   return this.sock.store?.contacts || {};
  // }

  // /**
  //  * Retorna os chats
  //  */
  // public async listActiveChats(): Promise<ChatInfo[]> {

  // }

  /**
   * URL (temporária, no CDN do WhatsApp) da foto de perfil do contato. "" quando
   * não há foto ou a privacidade dele não deixa ver.
   */
  public async profilePictureUrl(to: string): Promise<string> {
    if (!this.sock) throw new Error("Socket não inicializado");
    const jid = to.includes("@") ? to : `${to}@s.whatsapp.net`;
    try {
      return (await this.sock.profilePictureUrl(jid, "preview", 5_000)) ?? "";
    } catch (error) {
      const status = (error as Boom)?.output?.statusCode ?? (error as any)?.data;
      if (status === 401 || status === 404) return "";
      throw error;
    }
  }

  public async checkNumber(number: string) {
    if (!this.sock) throw new Error("Socket não inicializado");
    const resp = await this.sock.onWhatsApp(number);
    if (!resp || resp?.length <= 0 || !resp[0]) return false;
    return resp[0].exists;
  }

  /**
   * Desloga e encerra a sessão
   */
  public async logout() {
    try {
      if (!this.sock) throw new Error("Socket não inicializado");
      await this.sock.logout();
    } catch (e) {}
  }

  public async destroy() {
    try {
      await this.logout();
    } catch (e) {}
    // Remove session credentials from SQLite
    if (this.removeCreds) await this.removeCreds();
  }

  /**
   * Se o erro veio de um nó enviado pelo próprio servidor do WhatsApp
   * (<failure> ou <stream:error>). Só nesses casos a conexão de fato chegou
   * ao servidor e foi recusada; queda de rede, timeout, socket fechado sem
   * resposta ou erro local (ex: banco travado) não entram.
   */
  private static isServerRejection(error: unknown): boolean {
    if (!WhatsappService.isBoom(error)) return false;
    return (
      error.message === "Connection Failure" ||
      error.message.startsWith("Stream Errored")
    );
  }

  /** Pelo campo isBoom: o Baileys pode trazer outra cópia do @hapi/boom. */
  private static isBoom(error: unknown): error is Boom {
    return error instanceof Error && (error as Boom).isBoom === true;
  }

  private static describeError(error: unknown): string {
    if (!error) return "desconhecido";
    if (WhatsappService.isBoom(error))
      return `${error.output?.statusCode ?? "?"} ${error.message}`;
    if (error instanceof Error) return error.message;
    return String(error);
  }

  /**
   * Sessão perdida de vez (logout pelo usuário ou limite de reconexões):
   * apaga as credenciais e avisa o findClient, que manda o webhook de
   * desconexão e remove o client.
   */
  private logoutPermanently() {
    this.status = "closed";
    this.teardownSocket();
    if (this.removeCreds) this.removeCreds().catch(() => {});
    if ("close" in this.callbacks) this.callbacks["close"]();
  }

  /**
   * QR expirou várias vezes sem ser lido: para de gerar QR. Não há
   * credenciais para apagar (a sessão nunca foi pareada) e o cadastro do
   * client continua; o findClient só tira a sessão da memória.
   */
  private stopQrCode() {
    logger.warn(
      `${this.sessionId} - QR code não foi lido em ${this.qrCycles} ciclos seguidos, parando até um novo pedido de QR`,
    );
    this.status = "qrExpired";
    this.teardownSocket();
    if ("qrExpired" in this.callbacks) this.callbacks["qrExpired"]();
  }

  public onQrExpired(callback: CallableFunction) {
    this.callbacks["qrExpired"] = callback;
  }

  public getStatus() {
    return this.status;
  }

  public isConnected() {
    return this.status === "opened" && !!this.sock;
  }
}
