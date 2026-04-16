import asyncio
import base64
import hmac
import json
import logging
import os
import re
import tempfile
import concurrent.futures
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from google.cloud import storage
from google.oauth2 import id_token as google_id_token
from google.auth.transport import requests as google_auth_requests
from pydantic import BaseModel, Field
from google.api_core import exceptions as google_exc
from sqlalchemy import create_engine, text


import vertexai
import google.auth
from llama_index.core import Document, Settings, VectorStoreIndex
from llama_index.core.ingestion import IngestionPipeline
from llama_index.core.node_parser import SentenceSplitter
from llama_index.core.vector_stores.types import (
    MetadataFilters,
    ExactMatchFilter,
    FilterOperator,
    FilterCondition,
)
from llama_index.embeddings.vertex import VertexTextEmbedding
from llama_index.llms.vertex import Vertex as LlamaVertex
from llama_index.readers.file import PyMuPDFReader
from llama_index.vector_stores.postgres import PGVectorStore

from langchain.agents import AgentExecutor, create_tool_calling_agent
from langchain.tools import tool
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_google_vertexai import ChatVertexAI


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] etl-worker — %(message)s",
)
logger = logging.getLogger("etl-worker")

GCP_PROJECT_ID: str = os.environ.get("GCP_PROJECT_ID", "")

DOCAI_LOCATION: str = os.environ.get("DOCAI_LOCATION", "us")
VERTEX_LOCATION: str = os.environ.get("VERTEX_LOCATION", "us-central1")
EMBEDDING_MODEL_NAME: str = os.environ.get("EMBEDDING_MODEL_NAME", "text-embedding-004")
LLM_MODEL_NAME: str = os.environ.get("LLM_MODEL_NAME", "gemini-2.5-flash")

DB_HOST: str = os.environ.get("DB_HOST", "127.0.0.1")
DB_PORT: str = os.environ.get("DB_PORT", "5432")
DB_NAME: str = os.environ.get("DB_NAME", "rag_db")
DB_USER: str = os.environ.get("DB_USER", "postgres")
DB_PASS: str = os.environ.get("DB_PASS", "postgres")
# On Cloud Run, DB_HOST is set to the Unix socket path:
# /cloudsql/PROJECT:REGION:INSTANCE
# psycopg2 treats any host starting with '/' as a Unix socket directory.
# The Cloud SQL Auth Proxy sidecar (--add-cloudsql-instances) creates this socket.

# SEC-002: Pub/Sub push authentication
# Set PUBSUB_SA_EMAIL to the service account email configured on your GCP Push subscription.
# Set PUBSUB_VERIFY_TOKEN=false to skip verification in local development.
PUBSUB_SA_EMAIL: str = os.environ.get("PUBSUB_SA_EMAIL", "")
PUBSUB_VERIFY_TOKEN: bool = os.environ.get("PUBSUB_VERIFY_TOKEN", "true").lower() == "true"

# ---------------------------------------------------------------------------
# Global LlamaIndex Setup
# ---------------------------------------------------------------------------

logger.info("Initializing Vertex AI & LlamaIndex Settings...")

# Load standard application default credentials explicitly
credentials, gcp_project = google.auth.default()
tenant_project_id = GCP_PROJECT_ID or gcp_project

vertexai.init(project=tenant_project_id, location=VERTEX_LOCATION, credentials=credentials)

# PERF-002: embed_batch_size batches node embeddings (up to 250 supported by Vertex)
# Default is 1 (node-by-node), which exhausts QPM limits on large documents.
embed_model = VertexTextEmbedding(
    model_name=EMBEDDING_MODEL_NAME,
    project=tenant_project_id,
    location=VERTEX_LOCATION,
    credentials=credentials,
    embed_batch_size=100,
)

Settings.embed_model = embed_model

# ---------------------------------------------------------------------------
# LangChain LLM (used by the Agent in /chat)
# ---------------------------------------------------------------------------
chat_llm = ChatVertexAI(
    model_name=LLM_MODEL_NAME,
    project=tenant_project_id,
    location=VERTEX_LOCATION,
    temperature=0,
    streaming=True,
)

# ---------------------------------------------------------------------------

# Database / VectorStore Connection
# ---------------------------------------------------------------------------
# Locally:   DB_HOST=127.0.0.1  → plain TCP
# Cloud Run: DB_HOST=/cloudsql/PROJECT:REGION:INSTANCE  → Unix socket
#   psycopg2 treats 'host' in connect_args as a Unix socket *directory*
#   when it starts with '/'. We can't embed the path in the SQLAlchemy URL
#   directly (it breaks URL parsing), so we use 'localhost' as a placeholder
#   in the URL and override via connect_args — psycopg2 kwargs win over DSN.
is_unix_socket = DB_HOST.startswith("/")

if is_unix_socket:
    _engine_kwargs = {
        "pool_size": 10,
        "max_overflow": 20,
        "pool_timeout": 30,
        "pool_pre_ping": True,
        "connect_args": {
            "host": DB_HOST,   # Unix socket directory, e.g. /cloudsql/PROJECT:REGION:INSTANCE
        },
    }
    _url_host = "localhost"  # placeholder — overridden by connect_args at runtime
    logger.info("🔌 DB will connect via Unix socket: %s", DB_HOST)
else:
    _engine_kwargs = {
        "pool_size": 10,
        "max_overflow": 20,
        "pool_timeout": 30,
        "pool_pre_ping": True,
        "connect_args": {"connect_timeout": 10},
    }
    _url_host = DB_HOST
    logger.info("🔌 DB will connect via TCP: %s:%s", DB_HOST, DB_PORT)

vector_store = PGVectorStore.from_params(
    database=DB_NAME,
    host=_url_host,
    password=DB_PASS,
    port=DB_PORT,
    user=DB_USER,
    table_name="document_chunks",
    embed_dim=768,
    perform_setup=True,
    create_engine_kwargs=_engine_kwargs,
)
logger.info("✅ PGVectorStore initialised")

# Connect a VectorStoreIndex to our store for `/retrieve` and `/chat`
index = VectorStoreIndex.from_vector_store(vector_store=vector_store)

# PERF-004: Shared module-level executor prevents OS thread thrash on every tool call
_retrieval_executor = concurrent.futures.ThreadPoolExecutor(
    max_workers=20,  # match pool_size + max_overflow
    thread_name_prefix="llamaindex-retriever",
)

# ---------------------------------------------------------------------------
# LangChain @tool factory — tenant IDs are closed over from HTTP context,
# making them structurally invisible to the LLM's tool schema (SEC-001).
# ---------------------------------------------------------------------------

def create_tenant_tool(secure_file_id: str, secure_device_id: str):
    """
    Returns a LangChain tool with file_id and device_id captured in the closure.
    The LLM can ONLY influence the 'query' argument — it has zero ability to
    override or inspect the tenant identifiers.
    """
    import concurrent.futures as cf

    # ARCH-001: Instantiate the retriever strictly ONCE per request closure
    filters = MetadataFilters(
        filters=[
            ExactMatchFilter(key="file_id", value=secure_file_id),
            ExactMatchFilter(key="device_id", value=secure_device_id),
        ],
        condition=FilterCondition.AND,
    )
    request_retriever = index.as_retriever(similarity_top_k=5, filters=filters)

    @tool
    def search_document_context(query: str) -> str:
        """
        MANDATORY TOOL for any query relating to the user's specific startup, equity, cap table, 
        vesting schedule, or uploaded financial documents. 
        
        Use this tool to fetch exact clauses, numerical figures, and terms from the vector database.
        Input MUST be a highly specific search query or keyword phrase (e.g., 'Acceleration clause upon termination' or 'cliff period'). 
        Do NOT pass conversational text or full sentences.
        """
        logger.info(
            "🔍 [Document Retrieval] Tool invoked | file_id='%s' device_id='%s' query='%s'",
            secure_file_id, secure_device_id, query,
        )
        try:
            # PERF-004: The @tool is called synchronously by LangChain; use a hard timeout
            # and a shared thread pool rather than spinning up a new thread per request.
            fut = _retrieval_executor.submit(request_retriever.retrieve, query)
            try:
                nodes = fut.result(timeout=20)
                formatted_context = [
                    f"[Page {n.node.metadata.get('page_label') or n.node.metadata.get('source', 'Unknown')}]: "
                    f"{n.node.get_content().strip()}"
                    for n in nodes
                ]
                return "\n\n---\n\n".join(formatted_context)
            except concurrent.futures.TimeoutError:
                logger.warning("search_document_context: DB query timed out after 20 s")
                return "Search timed out — the database may be unreachable."
        except Exception as exc:
            logger.error("search_document_context tool failed: %s", exc)
            return f"Error searching document: {exc}"

    return search_document_context

# Initialize FastAPI
app = FastAPI(
    title="Equity Documents ETL & Query API (LlamaIndex)",
    description="Enterprise document processing using full LlamaIndex stack.",
    version="4.0.0",
)


# ---------------------------------------------------------------------------
# SEC-002: Pub/Sub OIDC Token Verification
# Google Cloud Pub/Sub push subscriptions attach a signed OIDC JWT in the
# Authorization header. We verify it before allowing any ingestion work.
# ---------------------------------------------------------------------------

async def verify_pubsub_token(request: Request) -> None:
    """FastAPI dependency that asserts the request originates from our GCP Pub/Sub push subscription."""
    if not PUBSUB_VERIFY_TOKEN:
        logger.warning("[SEC-002] Pub/Sub token verification DISABLED — only safe for local dev.")
        return

    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        logger.error("[SEC-002] Missing or malformed Authorization header on /process-pdf")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header. Expected a GCP Pub/Sub OIDC token.",
        )

    token = auth_header.split(" ", 1)[1]
    try:
        # Verifies the token was signed by Google and hasn't expired
        claim = google_id_token.verify_oauth2_token(
            token,
            google_auth_requests.Request(),
        )
        # Verify the token was issued to our specific Pub/Sub service account
        if PUBSUB_SA_EMAIL and claim.get("email") != PUBSUB_SA_EMAIL:
            logger.error(
                "[SEC-002] Token SA mismatch: expected '%s', got '%s'",
                PUBSUB_SA_EMAIL, claim.get("email")
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Unauthorized service account.",
            )
    except ValueError as exc:
        logger.error("[SEC-002] Invalid or expired Pub/Sub OIDC token: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid or expired Pub/Sub token.",
        ) from exc


# ---------------------------------------------------------------------------
# SEC-003: Shared API Key Verification (Vercel → Cloud Run)
# ---------------------------------------------------------------------------

_BACKEND_API_SECRET: str | None = os.environ.get("BACKEND_API_SECRET")

def verify_api_key(x_api_key: str | None = Header(default=None, alias="X-Api-Key")) -> None:
    """
    Validates the shared secret sent by the Next.js proxy routes.
    Uses hmac.compare_digest to prevent timing-based side-channel attacks.
    Set BACKEND_API_SECRET env var in both Cloud Run and Vercel.
    If the env var is not set (local dev with no secret), the check is skipped.
    """
    if not _BACKEND_API_SECRET:
        return  # Local dev — no secret configured, allow through
    if not x_api_key or not hmac.compare_digest(
        x_api_key.encode("utf-8"), _BACKEND_API_SECRET.encode("utf-8")
    ):
        logger.warning("[SEC-003] Rejected request — missing or invalid X-Api-Key.")
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Forbidden: invalid or missing API key.",
        )


# ---------------------------------------------------------------------------
# Pydantic Models
# ---------------------------------------------------------------------------

class RetrieveRequest(BaseModel):
    query: str = Field(..., description="User's natural language question")
    file_id: str = Field(..., description="UUID of the equity document")
    device_id: str = Field(..., description="UUID of the tenant's device")

class ChunkResult(BaseModel):
    chunk_content: str
    chunk_metadata: str
    distance: float

class MessageModel(BaseModel):
    role: str
    content: str

class ChatRequest(BaseModel):
    messages: list[MessageModel] = Field(..., min_length=1)
    file_id: str = Field(..., description="UUID of the equity document")
    device_id: str = Field(..., description="UUID of the tenant's device")


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@app.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "healthy", "version": "5.0.0", "engine": "LangChain + LlamaIndex"}


@app.get("/status/{document_id}", dependencies=[Depends(verify_api_key)])
async def document_status(document_id: str) -> dict[str, Any]:
    """
    Polls ingestion readiness for a given document UUID.
    Returns {status: 'ready'|'processing', chunks: int}.
    The frontend calls this after upload and waits for 'ready' before enabling chat.
    """
    # SEC: validate format is UUID v4 to prevent SQL injection via path param
    import re
    _UUID_RE = re.compile(
        r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
        re.IGNORECASE,
    )
    if not _UUID_RE.match(document_id):
        raise HTTPException(status_code=400, detail="Invalid document ID format.")

    try:
        engine = vector_store._engine  # reuse the existing SQLAlchemy engine
        with engine.connect() as conn:
            result = conn.execute(
                text(
                    "SELECT COUNT(*) FROM data_document_chunks "
                    "WHERE (metadata_->>'file_id') = :fid"
                ),
                {"fid": document_id},
            )
            count = result.scalar() or 0
        status_str = "ready" if count > 0 else "processing"
        logger.info("⏳ [Status] document_id=%s → %s (%d chunks)", document_id, status_str, count)
        return {"status": status_str, "chunks": count}
    except Exception as exc:
        logger.warning("⏳ [Status] DB check failed for %s: %s", document_id, exc)
        return {"status": "processing", "chunks": 0}


@app.post("/process-pdf", status_code=status.HTTP_200_OK, dependencies=[Depends(verify_pubsub_token)])
async def process_pdf(request: Request) -> dict[str, Any]:
    """
    Receives Pub/Sub push message, downloads PDF, parses with PyMuPDFReader,
    injects tenant metadata, and runs IngestionPipeline to embed & store.
    """
    try:
        envelope: dict = await request.json()
        pubsub_msg: dict = envelope.get("message", {})
        data_b64: str = pubsub_msg.get("data", "")
        if not data_b64:
            raise ValueError("Empty Pub/Sub data field")
        payload: dict = json.loads(base64.b64decode(data_b64))
        bucket_name: str = payload["bucket"]
        file_name: str = payload["name"]
        original_name: str = payload.get("originalName", file_name)

        # SEC-004: Strict UUID v4 format validation (prevents SQL injection /
        # path traversal payloads from reaching the vector store metadata).
        _UUID_PDF_RE = re.compile(
            r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.pdf$",
            re.IGNORECASE,
        )
        if not _UUID_PDF_RE.match(file_name):
            raise ValueError(f"Invalid file name format (expected UUID v4 .pdf): '{file_name}'")

        document_id: str = file_name[:-4]  # safe strip — guaranteed .pdf suffix
    except (KeyError, json.JSONDecodeError, ValueError) as exc:
        logger.error("Malformed Pub/Sub message: %s", exc)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    logger.info("📥 [Document Uploaded] Processing bucket=%s  file=%s", bucket_name, file_name)
    device_id = "anonymous"

    # Temporary directory ensures local files are swept up securely
    with tempfile.TemporaryDirectory() as temp_dir:
        temp_pdf_path = os.path.join(temp_dir, os.path.basename(file_name))
        
        # 1. Download PDF from GCS
        try:
            storage_client = storage.Client(project=GCP_PROJECT_ID)
            bucket = storage_client.bucket(bucket_name)
            blob = bucket.blob(file_name)
            
            # Safely fetch structurally bound Next.js Custom Metadata
            blob.reload()
            custom_metadata = blob.metadata or {}
            device_id = custom_metadata.get("device_id", "anonymous")
            
            blob.download_to_filename(temp_pdf_path)
            logger.info("Downloaded %s structurally bound to device_id: %s to local temp file.", file_name, device_id)
        except google_exc.NotFound as exc:
            logger.error("[ARCH-003] GCS file not found: %s", exc)
            raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Uploaded file not found in GCS.") from exc
        except google_exc.GoogleAPIError as exc:
            logger.error("[ARCH-003] GCS API error: %s", exc)
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail="Upstream GCS failure") from exc
        except ValueError as exc:
            logger.error("[ARCH-003] Missing Tenant ID: %s", exc)
            raise HTTPException(status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

        # 2. Use LlamaIndex PyMuPDFReader to natively load Document text/layouts
        try:
            reader = PyMuPDFReader()
            docs: list[Document] = reader.load_data(file_path=temp_pdf_path)
            logger.info("Read %d pages from %s", len(docs), file_name)
        except (ValueError, RuntimeError) as exc:
            logger.error("[ARCH-003] PyMuPDFReader failed to parse document: %s", exc)
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"PDF parsing error: {exc}") from exc
        except Exception as exc:
            logger.error("[ARCH-003] Unexpected parser failure: %s", exc)
            raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Unexpected internal error reading PDF") from exc

        # 3. Metadata Injection for Tenant Filtering & Page Citations
        # This is CRITICAL. LlamaIndex will persist this in its metadata_ JSONB column
        for i, doc in enumerate(docs):
            doc.metadata["file_id"] = document_id
            doc.metadata["device_id"] = device_id
            doc.metadata["document_name"] = original_name
            # PyMuPDFReader usually reads page-by-page. Forcing the page_label here guarantees it exists.
            doc.metadata["page_label"] = str(i + 1)

        # 4. Construct and Execute Ingestion Pipeline
        try:
            logger.info("Configuring IngestionPipeline...")
            pipeline = IngestionPipeline(
                transformations=[
                    SentenceSplitter(chunk_size=512, chunk_overlap=50),
                    embed_model,
                ],
                vector_store=vector_store,
            )
            
            # PERF-002: Retry wrapper handles Vertex AI 429 rate-limit errors
            # with exponential backoff rather than failing the entire ingestion.
            async def _run_pipeline_with_retry(pl, documents, max_retries: int = 3):
                for attempt in range(max_retries):
                    try:
                        return await asyncio.to_thread(pl.run, documents=documents)
                    except google_exc.ResourceExhausted as exc:
                        if attempt < max_retries - 1:
                            wait = 2 ** attempt
                            logger.warning(
                                "Vertex rate limit hit (attempt %d/%d) — retrying in %ds",
                                attempt + 1, max_retries, wait,
                            )
                            await asyncio.sleep(wait)
                            continue
                        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, detail="Vertex embeddings quota exhausted") from exc

            logger.info("⚙️ [Ingestion Commences] Executing pipeline for %s...", file_name)
            nodes = await _run_pipeline_with_retry(pipeline, docs)
            logger.info("✅ [ETL Completion] Successfully processed and stored %d embedding nodes.", len(nodes))
            
        except Exception as exc:
            logger.error("IngestionPipeline failed: %s", exc)
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail=f"Pipeline error: {exc}") from exc

    return {
        "status": "success",
        "file": file_name,
        "nodes_processed": len(nodes)
    }


@app.post("/retrieve", dependencies=[Depends(verify_api_key)])
async def retrieve(body: RetrieveRequest) -> list[ChunkResult]:
    """Retrieve top-K matching nodes using LlamaIndex VectorStore retriever."""
    logger.info("🔍 [Document Retrieval] Target: '%s', Device: '%s', Query: '%s'", body.file_id, body.device_id, body.query)
    try:
        filters = None
        if body.file_id and body.device_id:
            filters = MetadataFilters(
                filters=[
                    ExactMatchFilter(key="file_id", value=body.file_id),
                    ExactMatchFilter(key="device_id", value=body.device_id)
                ],
                condition=FilterOperator.AND
            )
        
        retriever = index.as_retriever(similarity_top_k=5, filters=filters)
        nodes = await retriever.aretrieve(body.query)
        
        return [
            ChunkResult(
                chunk_content=n.node.get_content(),
                chunk_metadata=json.dumps(n.node.metadata),
                # LlamaIndex score is cosine similarity typically, we map it accordingly
                distance=1.0 - n.score if n.score else 0.0
            ) 
            for n in nodes
        ]
    except Exception as exc:
        logger.error("LlamaIndex retrieval failed: %s", exc)
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@app.post("/chat", dependencies=[Depends(verify_api_key)])
async def chat(body: ChatRequest) -> StreamingResponse:
    """Streaming RAG chat using a LangChain tool-calling agent backed by LlamaIndex PGVectorStore."""
    if not body.messages:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, detail="Messages cannot be empty")

    file_id = body.file_id
    device_id = body.device_id
    latest_query = body.messages[-1].content
    
    logger.info("💬 [Chat] Conversation invoked for file_id: '%s', device_id: '%s'. Latest msg: '%s'", file_id, device_id, latest_query)

    # ── Build a strongly-typed system prompt ──────────────────────────
    # SEC-001: file_id and device_id are intentionally OMITTED from the prompt.
    # The LLM has no knowledge of these values and cannot be tricked into
    # substituting attacker-supplied IDs — they live only in the tool closure.
    system_prompt = (
        "You are a strict, highly precise Senior Financial and Legal AI assistant analyzing equity documents.\n\n"
        "CORE DIRECTIVES:\n"
        "1. ZERO HALLUCINATION: You must NEVER answer questions about the user's company, equity, or vesting terms from your general knowledge. You MUST use the `search_document_context` tool.\n"
        "2. GROUNDING: If the tool returns context, synthesize your answer STRICTLY using only the provided text. Do not infer or assume standard industry terms (e.g., standard 4-year vesting) unless explicitly printed in the text.\n"
        "3. CITATIONS: Every single claim, number, or clause you output MUST end with the exact source citation format provided in the tool output (e.g., [Page 4]). Provide citations at the end of the relevant sentence, not grouped at the end of the response.\n"
        "4. MISSING DATA: If the tool returns chunks but the answer is not contained within them, or if the tool times out, you must state: 'I could not find the exact terms in the provided document context.'\n"
    )

    # The user's raw query — no IDs injected (removes prompt injection surface)
    user_input = latest_query

    # ── Reconstruct chat history for LangChain ─────────────────────────
    lc_history: list[HumanMessage | AIMessage] = []
    for msg in body.messages[:-1]:  # everything except the latest message
        if msg.role == "user":
            lc_history.append(HumanMessage(content=msg.content))
        elif msg.role == "assistant":
            lc_history.append(AIMessage(content=msg.content))

    # ── Prompt template ───────────────────────────────────────────────
    prompt = ChatPromptTemplate.from_messages([
        ("system", "{system_prompt}"),
        MessagesPlaceholder(variable_name="chat_history"),
        ("human", "{input}"),
        MessagesPlaceholder(variable_name="agent_scratchpad"),
    ])

    # ── Build agent with per-request tenant-bound tool (SEC-001) ──────
    # create_tenant_tool() captures file_id and device_id in a closure so
    # the LLM schema only exposes 'query'. Tenant IDs are server-side only.
    agent_tools = [create_tenant_tool(file_id, device_id)]
    agent = create_tool_calling_agent(chat_llm, agent_tools, prompt)
    agent_executor = AgentExecutor(agent=agent, tools=agent_tools, verbose=False)

    async def event_generator():
        try:
            # PERF-003: include_types narrows the event stream before JSON deserialization,
            # drastically reducing SSE initial latency on complex analytical chains.
            async for event in agent_executor.astream_events(
                {
                    "input": user_input,
                    "chat_history": lc_history,
                    "system_prompt": system_prompt,
                },
                version="v2",
                include_types=["chat_model"],
            ):
                # Only yield token chunks from the LLM; skip tool call noise
                if event["event"] == "on_chat_model_stream":
                    chunk = event.get("data", {}).get("chunk")
                    chunk_content = chunk.content if chunk is not None else ""
                    if chunk_content:
                        yield f"data: {json.dumps({'text': chunk_content})}\n\n"
            yield "data: [DONE]\n\n"
        except Exception as exc:
            logger.error("Agent stream error: %s", exc)
            yield f"data: {json.dumps({'error': str(exc)})}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )
