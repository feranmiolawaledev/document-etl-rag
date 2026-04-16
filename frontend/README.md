# Frontend — Equity Documents RAG Pipeline

Next.js 15 (App Router) chat interface for the Equity Documents RAG Pipeline.

See the [root README](../README.md) for the full project overview, architecture, and setup instructions.

## Development

```bash
npm install
cp .env.local.example .env.local   # fill in your values
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Environment Variables

| Variable | Description |
|---|---|
| `FASTAPI_URL` | Cloud Run backend URL (server-side only) |
| `GCS_BUCKET_NAME` | GCS bucket for PDF uploads |
| `GCP_SERVICE_ACCOUNT_KEY` | Service account JSON for GCS access |
| `BACKEND_API_SECRET` | Shared secret for backend API key header |

## Key Routes

| Route | Purpose |
|---|---|
| `app/page.tsx` | Main chat + PDF viewer UI |
| `app/api/upload/` | Uploads PDFs directly to GCS |
| `app/api/chat/` | Proxies SSE stream from FastAPI `/chat` |
| `app/api/status/[documentId]/` | Polls ingestion readiness |
| `app/api/document/` | Serves PDFs from GCS with ownership check |
