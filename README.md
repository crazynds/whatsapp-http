# WhatsApp HTTP API

A Docker container that provides a RESTful API for WhatsApp Web, enabling easy integration with WhatsApp for messaging automation and other services.

![WhatsApp API](https://img.shields.io/badge/WhatsApp-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2CA5E0?style=for-the-badge&logo=docker&logoColor=white)

## ✨ Features

- 💬 Send and receive WhatsApp messages
- 📁 Media support (images, documents, audio, video)
- 🔄 Multiple client sessions support
- 📊 Webhook notifications for incoming messages
- 🕘 Recent history (last 7 days), delivered to the webhook only when requested
- 📝 Fully documented REST API with Swagger
- 🐳 Easy Docker deployment
- 🔒 Session persistence
- 🚀 Built with TypeScript for type safety

## 🚀 Getting Started

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) installed on your system
- Node.js 16+ (for development)

### Quick Start

1. **Run with Docker** (recommended):
   ```bash
   docker run -d \
     --name whatshttp \
     -p 3000:3000 \
     -v whatsapp-sessions:/app/data \
     crazynds/whatshttp:latest
   ```

2. **Access the API documentation**:
   Open your browser and navigate to `http://localhost:3000/docs`

## 📚 Documentation

### API Reference

Detailed API documentation is available at `/docs` when the server is running. The documentation includes:

- Available endpoints
- Request/response schemas
- Example requests
- Authentication requirements

### Webhook Payload Format

When a webhook URL is configured, the server will send HTTP POST requests with the following JSON structure for each event:

#### Message Received
```json
{
  "object": "whatsapp_web_account",
  "entry": [
    {
      "id": $clientId,
      "changes": [
        {
          "value": {
            "messaging_product": "whatsapp",
            "metadata": {
              "display_phone_number": $whatsappWebName,
              "phone_number_id": $clientId
            },
            "contacts"
            "messages": [
              {
                "from": $senderPhoneNumber,
                "lid": $senderLid,
                "pushName": $senderDisplayName,
                "id": $messageId,
                "timestamp": $timestamp,
                "from_me": $sentByThisAccount,
                "history": true, // only on history or very late deliveries
                "type": "text|image|video|document|sticker|audio64",
                "text": {
                  "body": $message_content_or_caption,
                  "audio": { // only when type is "audio64" (no "body" then)
                    "data": $base64_audio,
                    "mimetype": $mime_type,
                    "filesize": $filesize,
                    "filename": $filename
                  }
                },
                "media": { // only for image, video, document and sticker
                  "data": $base64_file,
                  "mimetype": $mime_type,
                  "filesize": $filesize,
                  "filename": $filename
                },
                "context": {
                  "group_id": $group_id,
                  "id": $replied_message_id,
                  "from": $id_user_replied
                }
              },
              ...
            ]
          },
          "field": "messages"
        },
        {
          "value": {
            "messaging_product": "whatsapp",
            "metadata": {
              "display_phone_number": $whatsappWebName,
              "phone_number_id": $clientId
            },
            "statuses": [
              {
                "id": $messageId,
                "status": "sent|delivered|read|error",
                "timestamp": $timestamp,
                "recipient_id": $recipientPhoneNumber
              },
              ...
            ]
          },
          "field": "message_status"
        }
      ]
    },
    ...
  ]
}
```

#### Media

Images, videos, documents and stickers come in `media`, with the caption (if
any) in `text.body`. Audio comes in `text.audio` with `type: "audio64"`.

- `data` is empty when the file is larger than 16 MB or the download fails; the
  message is still delivered.
- `filename` is empty when WhatsApp does not provide one.
- View-once media is never downloaded or stored.

#### History

WhatsApp sends part of the chat history when a device is paired (and on some
reconnections). The server **only keeps it** (messages from the last 7 days) and
sends nothing on its own. When a QR code is scanned, the webhook receives a
`whatsapp_web_paired` change (never on a plain reconnection). Wait for WhatsApp to
finish handing over the history (PCare waits one hour) and then call:

```
POST /api/message/history?clientId=<clientId>
```

It returns `{ "messages": <count> }` and delivers the messages to the webhook with
`history: true`, so your backend can store them **without replying**. Only what
WhatsApp handed over since this version was running is available, and what is
delivered is removed from the server.

- Sent in batches of up to 50 messages, oldest first.
- Group chats and status updates are not included.
- Files are not downloaded: they arrive as `type: "text"` with a marker
  (`[Imagem]`, `[Vídeo]`, `[Documento]`, `[Figurinha]` or `[Áudio]`) followed by
  the caption.
- The same message may arrive more than once: deduplicate by `id`.

#### Delivery retries

If the webhook call fails, it is stored and retried after 5, 15, 30, 60 and then
every 180 minutes.

- Payloads with messages are kept for 7 days. After 6 hours of delay they are
  delivered with `history: true`.
- Other events are dropped after 3 attempts.

#### LID (unknown phone number)

WhatsApp sometimes hides a contact's real phone number, addressing them only by
a **LID** (an internal, opaque WhatsApp id — not a phone number) instead of a
regular JID. This typically happens with contacts that have phone-number
privacy enabled, and is very common for `click-to-WhatsApp` ads (Instagram/
Facebook ads that open a WhatsApp chat), where the number may never be exposed
unless the user explicitly shares it.

When this happens, the server does **not** invent a fake phone number. Instead:

- Any message from that contact is still sent to the webhook normally, but
  `from` comes empty (`""`) and a `lid` field is set instead (see the
  `messages` payload above) — the same applies to each entry in `contacts`
  (`wa_id: ""`, `lid: $contactLid`).
- The server automatically nudges WhatsApp's native "share phone number"
  prompt to that contact (equivalent to sending a message with
  `{ "requestPhoneNumber": true }`), throttled to at most once every 6h per
  lid, so you don't need to do anything to trigger it.
- If/when the contact accepts and the real phone number becomes known, the
  server sends a **dedicated** webhook event, `field: "lid_resolved"`, so your
  backend can swap its internal references from the lid to the real phone and
  move on:

```json
{
  "object": "whatsapp_web_account",
  "entry": [
    {
      "id": $clientId,
      "changes": [
        {
          "value": {
            "phone_number_id": $clientId,
            "lid": $contactLid,
            "phone": $resolvedPhoneNumber
          },
          "field": "lid_resolved"
        }
      ]
    }
  ]
}
```

The server does not retry resolving a lid — a lid that
never resolves simply keeps sending messages marked with `lid` (and `from`
empty) indefinitely; it's up to the consumer to decide how to handle that
(e.g. not creating a "phone number" record until it's resolved).

**Sending a message to a lid-only contact:** if you don't have a phone number
for a contact yet, send to `{lid}@lid` as the `chatId` (e.g.
`POST /api/message/chat/131451903279212@lid?clientId=...`) instead of a bare
phone number — the server accepts an explicit domain suffix on the chat id.

#### Whatsapp Web Disconnected

```json
{
  "object": "whatsapp_web_account",
  "entry": [
    {
      "id": $clientId,
      "changes": [
        {
          "value": {
            "messaging_product": "whatsapp",
            "metadata": {
              "display_phone_number": $whatsappWebName,
              "phone_number_id": $clientId
            },
          },
          "field": "whatsapp_web_disconected"
        }
      ]
    },
    ...
  ]
}
```

If you are familiar with the Meta API, you will notice that the payload is very similar, but with some differences like the `object` field contains the value `whatsapp_web_account` instead of `whatsapp_business_account` and the disconected event has not an equivalent in the Meta API.

We will try to maintain compatibility with the Meta API in the future updates so you don't have to worry about.

#### Status Values

Statuses are only reported for messages sent by this account.

- `sent`: Message was sent by the server.
- `delivered`: Message was delivered to the recipient's device.
- `read`: Message was read by the recipient.
- `error`: There was an error when sending the message.


### Sending a message

`POST /api/message/chat/{chatId}?clientId=...` responds with `{ "id": $messageId }`
(`null` if WhatsApp returned none). Delivery and read statuses refer to this id.

### Profile picture

`GET /api/message/chat/{chatId}/picture?clientId=...` responds with
`{ "url": $url }`. The URL is temporary (hosted on WhatsApp's CDN) and empty when
there is no picture or the contact's privacy settings hide it.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Port the server will listen on |
| `DB_PATH` | `./data/db.sqlite` | Path to SQLite database file (use `:memory:` for in-memory) |
| `LOG_LEVEL` | `http` | Logging level (error, warn, info, http, debug) |

### Volumes

| Path | Description |
|------|-------------|
| `/app/data` | Directory where the data files are stored and the database are stored |

## 🔧 Development

### Prerequisites

- Node.js 22+
- npm
- Docker (for containerized development)

### Setup

1. Clone the repository:
   ```bash
   git clone https://github.com/crazynds/whatshttp.git
   cd whatshttp
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Start the development server:
   ```bash
   npm run dev
   ```

4. The API docs will be available at `http://localhost:3000/docs` 

> **Note:**
> If you are using an OS other than Linux, you will need to comment or change the `executablePath` in the `puppeteer` options to the path of your Google Chrome installation. 

### Building for Production

```bash
# Build the Docker image
docker build -t whatshttp .

# Run the container
docker run -d -p 3000:3000 whatshttp
```

## 🤝 Contributing

We welcome contributions from the community!


## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## 📬 Contact

- [Crazynds](https://github.com/crazynds)
- [ArturCSegat](https://github.com/ArturCSegat)

## 🔗 Links

- [GitHub Repository](https://github.com/crazynds/whatshttp)
- [Docker Hub](https://hub.docker.com/r/crazynds/whatshttp)
- [Report Bug](https://github.com/crazynds/whatshttp/issues)

