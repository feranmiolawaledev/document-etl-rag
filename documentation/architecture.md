# Equity Documents ETL & RAG API — Architecture Overview

## Project Summary

A FastAPI-based backend that ingests equity documents (PDFs) from Google Cloud Storage, stores vectorised chunks in Cloud SQL PostgreSQL, and exposes retrieval and streaming chat endpoints powered by a LangChain tool-calling agent backed by LlamaIndex.

---

## Part 1 — Document Ingestion (`/process-pdf`)

**Trigger:** Google Cloud Pub/Sub push message (contains GCS bucket + filename)

| Tool | Role |
|---|---|
| `google-cloud-storage` | Downloads the PDF from the GCS bucket |
| **LlamaIndex** `PyMuPDFReader` | Parses the PDF into text, page by page |
| **LlamaIndex** `SentenceSplitter` | Chunks text into 512-token segments with 50-token overlap |
| **LlamaIndex** `IngestionPipeline` | Orchestrates chunking → embedding → storage |
| **Vertex AI** `text-embedding-004` (via `VertexTextEmbedding`) | Generates 768-dimensional vector embeddings per chunk |
| **LlamaIndex** `PGVectorStore` | Persists nodes + embeddings in Cloud SQL PostgreSQL |

**Key design decisions:**
- Metadata (`document_name`) is injected onto every document node for downstream tenant filtering.
- Pipeline runs synchronously via `asyncio.to_thread` to avoid blocking the async event loop.

---

## Part 2 — Vector Retrieval (`/retrieve`)

**Input:** `{ "query": str, "document_name": str | null }`

| Tool | Role |
|---|---|
| **LlamaIndex** `VectorStoreIndex` | Wraps the `PGVectorStore` for querying |
| **LlamaIndex** `MetadataFilters` + `ExactMatchFilter` | Tenant-scoped filtering by `document_name` |
| **Vertex AI** `text-embedding-004` | Embeds the incoming query for ANN similarity search |

**Returns:** Top-5 matching chunks with `chunk_content`, `chunk_metadata`, and cosine `distance`.

---

## Part 3 — Streaming RAG Chat (`/chat`)

**Input:** `{ "messages": [{role, content}], "document_name": str | null }`

| Tool | Role |
|---|---|
| **LangChain** `ChatVertexAI` (`gemini-2.5-flash`) | Conversational LLM powering the agent |
| **LangChain** `create_tool_calling_agent` + `AgentExecutor` | Orchestrates tool-use decisions |
| **LangChain** `@tool` (`search_document_context`) | Bridges the LangChain agent ↔ LlamaIndex retrieval |
| **LlamaIndex** `VectorStoreIndex.as_query_engine()` | Executes vector search + synthesises a context response inside the tool |
| **LlamaIndex** `LlamaVertex` (`gemini-2.5-flash`) | LLM used *inside the tool* for query response synthesis |
| **FastAPI** `StreamingResponse` | Streams SSE chunks back to the client |
| **LangChain** `.astream_events(version="v2")` | Surfaces only `on_chat_model_stream` token events for clean SSE output |

**Key design decisions:**
- The agent is given the `document_name` in both the system prompt and enriched user input so it always calls the tool without asking the user.
- `search_document_context` uses a `ThreadPoolExecutor` with a 20-second hard timeout to prevent DB connection hangs from blocking the event loop.

---

## Part 4 — Infrastructure

| Component | Tool / Service |
|---|---|
| API Framework | **FastAPI** + **Uvicorn** |
| Database | **Google Cloud SQL** — PostgreSQL with `pgvector` extension |
| Vector Table | `document_chunks` — managed by LlamaIndex `PGVectorStore` |
| Authentication | **Google Application Default Credentials** (`google.auth.default()`) |
| PDF Storage | **Google Cloud Storage** |
| Embedding Model | **Vertex AI** `text-embedding-004` (768 dimensions) |
| LLM | **Vertex AI** `gemini-2.5-flash` |
| Deployment Target | **Google Cloud Run** (containerised via Docker) |
| Local Config | `.env` via `python-dotenv` |
| Cloud Config | Environment variables injected natively by Cloud Run |

---

## Data Flow Diagram

```
[GCS Bucket]
     │  (Pub/Sub trigger)
     ▼
[/process-pdf]
  PyMuPDF → SentenceSplitter → VertexTextEmbedding → PGVectorStore
                                                           │
                                                  [Cloud SQL PostgreSQL]
                                                           │
                                      ┌────────────────────┤
                                      │                    │
                                [/retrieve]            [/chat]
                              LlamaIndex retriever   LangChain Agent
                              (direct vector search)  → @tool → LlamaIndex
                                                             → Gemini LLM
                                                             → SSE stream
```
