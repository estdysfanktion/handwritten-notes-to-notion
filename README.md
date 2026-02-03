# Journal to Notion

A small local web app that lets you upload a photo of a handwritten journal entry and creates a Notion page with:
- Summary bullets
- Action points
- Full transcription
- Original image (if a public URL is available)

## Setup

1) Install dependencies:

```bash
npm install
```

2) Create a `.env` file from `.env.example` and fill in values:

```bash
cp .env.example .env
```

### Notion setup

- Create a Notion integration in your Notion workspace.
- Copy the integration token into `NOTION_TOKEN`.
- Open your `Notes [BETA]` database, click **Share**, and add the integration.
- Copy the database ID into `NOTION_DATABASE_ID`.
  - The database ID is the long string in the URL after the workspace domain and before any `?` query.

### Image attachment note

The Notion API can only display an image if it’s hosted at a public URL. This app will use `PUBLIC_BASE_URL` if set, otherwise it will infer the base URL from the request (so a tunnel URL works automatically). If no public URL is available, the image block is skipped but the summary, actions, and transcription are still created.

## Run

```bash
npm start
```

Open `http://localhost:3000` and upload one or more photos.

### Using it from your phone

- Make sure your phone and computer are on the same network.
- Open the page from your phone using your computer’s local IP, e.g. `http://192.168.1.10:3000`.
- For the Notion image attachment to work from the phone, use a public URL (a tunnel is easiest).

### Cloudflare Tunnel (recommended)

1) Install `cloudflared` (Homebrew: `brew install cloudflared`).
2) Run both server + tunnel: `npm run dev:tunnel`
3) Open the `https://*.trycloudflare.com` URL it prints on your phone.

That public URL will be used automatically for image attachments.

## Notes

- Max image size is 10MB per image.
- The web app resizes images on-device to speed up uploads.
- If JSON parsing fails, the server returns the raw model output for troubleshooting.
