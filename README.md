# Equity Documents RAG Pipeline

> A focused exploration module extracted from **[CapTable Copilot](https://captable-copilot.com)** — an AI-powered equity modeling assistant where founders, investors, and employees analyze cap tables, simulate financing outcomes, and query legal documents through a chat interface backed by deterministic finance engines.

This repo isolates and documents the **document ingestion + RAG query pipeline** that powers the legal document querying feature of CapTable Copilot. It is a micro-project / proof-of-concept built to validate the GCP-native RAG architecture before integrating it into the main product.

[![Frontend](https://img.shields.io/badge/Frontend-Vercel-black?logo=vercel)](https://vercel.com)
[![Backend](https://img.shields.io/badge/Backend-Cloud%20Run-4285F4?logo=google-cloud)](https://cloud.google.com/run)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue)](LICENSE)

---

## What It Does

Upload a PDF equity document and ask natural language questions:

- *"What is the post-money valuation?"*
- *"Who are the lead investors and what are their pro-rata rights?"*
- *"What are the liquidation preferences for Series B preferred?"*
- *"Summarise the anti-dilution provisions in this term sheet."*

Every answer is grounded in the exact chunks retrieved from **your** document — not general LLM knowledge. Tenant-level isolation ensures no user can access another's documents.

---

## Scope & Limitations

### ✅ In Scope

- **PDF upload → GCS → event-driven ingestion** via Pub/Sub push subscription
- **Semantic chunking** of text-based PDFs using PyMuPDF + LlamaIndex `SentenceSplitter`
- **Dense vector embeddings** via Vertex AI `text-embedding-004` stored in Cloud SQL pgvector
- **Streaming RAG chat** using a LangChain tool-calling agent backed by Gemini 2.5 Flash
- **Tenant isolation** — every document is scoped to a `device_id`; retrieval is filtered at the query level
- **Ingestion status polling** — frontend waits for processing to complete before enabling chat
- **File size enforcement** — 10 MB upload limit applied client-side and server-side

### ❌ Out of Scope

- **Document type enforcement** — the system does not validate that uploaded PDFs are equity-related. Any PDF can be uploaded; the quality of answers for non-equity documents is simply lower.
- **OCR for scanned / image-based PDFs** — PyMuPDF extracts embedded text only. Scanned documents without a text layer will produce poor or empty extractions. Cloud Document AI (layout-aware OCR) was evaluated but excluded from this PoC to keep infra complexity low.
- **Multi-document querying** — each chat session is scoped to a single document. Cross-document comparison ("compare Series A terms to Series B") is out of scope here but is a first-class feature in CapTable Copilot.
- **User authentication** — this PoC uses a client-generated `device_id` stored in `localStorage` as a lightweight tenant identifier. It is not a substitute for real auth. Production auth (Clerk/Auth.js) lives in the main CapTable Copilot codebase.
- **Document persistence across devices** — document references are stored in browser `localStorage` only. Clearing the browser or switching devices loses the document list.
- **Equity data calculations** — cap table math, dilution modeling, and vesting simulations are not handled here. Those deterministic finance engines are in the private CapTable Copilot repo.

---

## Architecture

```
Browser (Next.js / Vercel)
        │
        │  1. Upload PDF (≤ 10 MB)
        ▼
Google Cloud Storage (GCS)
        │
        │  2. GCS Object Finalize → Pub/Sub notification
        ▼
Cloud Pub/Sub Topic
        │
        │  3. OIDC-authenticated push subscription
        ▼
Cloud Run (FastAPI ETL Worker)
        │
        ├── PyMuPDF → text extraction
        ├── LlamaIndex SentenceSplitter → chunking
        ├── Vertex AI text-embedding-004 → dense vectors
        └── pgvector (Cloud SQL) → persisted embeddings
                │
                │  4. /status polling confirms readiness
                ▼
Browser (chat unlocked)
        │
        │  5. User sends message
        ▼
Cloud Run (FastAPI Chat API)
        │
        ├── LangChain tool-calling agent (Gemini 2.5 Flash)
        ├── Factory-bound retrieval tool (tenant-isolated)
        └── LlamaIndex VectorStore → pgvector similarity search
                │
                │  6. SSE stream
                ▼
Browser (streaming response)
```

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js 15 (App Router), TypeScript |
| **Deployment** | Vercel (frontend) · Cloud Run (backend) |
| **PDF Parsing** | PyMuPDF (`fitz`) |
| **RAG Orchestration** | LlamaIndex + LangChain |
| **Embeddings** | Vertex AI `text-embedding-004` |
| **LLM** | Gemini 2.5 Flash (via Vertex AI) |
| **Vector Store** | Cloud SQL for PostgreSQL + `pgvector` |
| **Object Storage** | Google Cloud Storage |
| **Event Bus** | Cloud Pub/Sub (push subscription) |
| **CI/CD** | Cloud Build → Artifact Registry → Cloud Run |

---

## Security Model

| Threat | Mitigation |
|---|---|
| Cross-tenant document access | `device_id` bound at upload; `ExactMatchFilter` on every retrieval query |
| Prompt injection → tool hijacking | Retrieval tool factory closes over `file_id`/`device_id` from HTTP context — LLM cannot override them |
| Unauthenticated Pub/Sub trigger | OIDC JWT verification on `/process-pdf` via `google.oauth2.id_token` |
| Arbitrary backend access | `X-Api-Key` shared secret on `/chat`, `/status`, `/retrieve` using `hmac.compare_digest` |
| Oversized uploads | 10 MB enforced client-side and in the upload route |
| IDOR on PDF serving | GCS metadata `device_id` matched against request before download |

---

## Project Structure

```
equity-documents-etl/
├── backend/                  # FastAPI ETL + Chat API (Cloud Run)
│   ├── main.py               # All endpoints: /process-pdf, /chat, /status, /retrieve
│   ├── requirements.txt
│   ├── Dockerfile
│   ├── cloudbuild.yaml       # CI/CD pipeline
│   ├── .env.example          # Environment variable reference
│   └── test/                 # Test utilities
├── frontend/                 # Next.js application (Vercel)
│   ├── app/
│   │   ├── page.tsx          # Main chat + PDF viewer interface
│   │   ├── api/
│   │   │   ├── upload/       # Uploads PDF → GCS
│   │   │   ├── chat/         # Proxies to FastAPI SSE stream
│   │   │   ├── status/       # Polls ingestion readiness
│   │   │   └── document/     # Serves PDFs from GCS with ownership check
│   │   └── components/
│   │       └── PDFViewer.tsx
│   └── .env.local.example    # Environment variable reference
├── documentation/
│   └── architecture.md
├── cloudbuild.yaml           # Mirror of backend/cloudbuild.yaml
└── LICENSE                   # Apache 2.0
```

---

## Local Development

### Prerequisites

- Node.js 20+, Python 3.11+
- GCP project with Cloud SQL (pgvector), GCS, Vertex AI, and Pub/Sub enabled
- `gcloud` CLI authenticated

### Backend

```bash
cd backend
python -m venv venv && source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # fill in your values
uvicorn main:app --reload --port 8000
```

### Frontend

```bash
cd frontend
npm install
cp .env.local.example .env.local   # fill in your values
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

---

## Related

**[CapTable Copilot](https://captable-copilot.com)** — the full product this pipeline was extracted from. Includes real-time cap table modeling, financing round simulation, vesting calculators, and multi-persona equity analysis (founder / investor / employee views), all backed by deterministic finance engines and a conversational AI interface.

---

## License

MIT — see [LICENSE](LICENSE).
