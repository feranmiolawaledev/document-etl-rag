"use client";

import { useState, useRef, useEffect } from "react";
import { useChat } from "ai/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import dynamic from "next/dynamic";

const PDFViewer = dynamic<{
  documentName: string;
  activePage: number;
  searchText: string;
  setNumPages: (num: number) => void;
  deviceId?: string | null;
}>(() => import("./components/PDFViewer"), {
  ssr: false,
  loading: () => <div className="text-white/40 text-center pt-24 text-sm font-medium">Booting Document Engine...</div>
});

interface DocumentMeta {
  id: string;
  name: string;
}

const INITIAL_DOCUMENTS: DocumentMeta[] = [
  // Hardcoding mock UUIDs for the dummy UI state if they want them, but best to start empty or clean
];

// Helper to preprocess markdown string and inject custom links for [Page X]
const processCitations = (content: string) => {
  // Matches variations like [Page 4], [Pages 4, 5], [Page 1, Page 2], [1, 2]
  // We capture the preceding text so the highlighter has context of what to look for on those pages
  return content.replace(/(.{15,80}?)\s*\[(?:Pages?|Page)?\s*([^\]]+)\]/gi, (match, precedingText, pageGroup) => {
    // Extract all individual numbers safely out of the varied grouping string ("1, 2", "1, Page 2", "1-2" etc)
    const pageNumbers = Array.from(pageGroup.matchAll(/\d+/g)).map((m: any) => m[0]);

    // If we didn't capture any actual numbers inside the bracket, abort the pill formatting
    if (pageNumbers.length === 0) return match;

    const cleanSearch = precedingText.replace(/[\n*`_]/g, "").trim();

    // Generate an independent clickable Pill for every page number found inside that single bracket
    const pills = pageNumbers.map((p: any) => `[Page ${p}](#page-${p}-search-${encodeURIComponent(cleanSearch)})`).join(" ");

    return `${precedingText} ${pills}`;
  });
};

export default function ChatPage() {
  const [documents, setDocuments] = useState<DocumentMeta[]>(INITIAL_DOCUMENTS);
  const [selectedDocument, setSelectedDocument] = useState<DocumentMeta | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingProgress, setProcessingProgress] = useState("");

  // PDF Viewer State
  const [activePage, setActivePage] = useState(1);
  const [numPages, setNumPages] = useState<number | null>(null);
  const [searchText, setSearchText] = useState("");
  const [isPdfOpen, setIsPdfOpen] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);

  const { messages, input, handleInputChange, handleSubmit, isLoading, error } =
    useChat({
      api: "/api/chat",
      body: { document_id: selectedDocument?.id, device_id: deviceId },
      onResponse: async (response) => {
        console.log(`📡 [Chat UI] Received response stream from backend. Status: ${response.status}`);
        if (!response.ok) {
          console.error("❌ [Chat UI] error:", response.status);
        }
      },
      onFinish: (message) => {
        console.log("✅ [Chat UI] Stream finished successfully. Final message length:", message.content.length);
      }
    });

  const bottomRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Establish Anonymous Session Hydration 
  useEffect(() => {
    if (typeof window !== "undefined") {
      // 1. Device ID Generation & Sync
      let storedDeviceId = localStorage.getItem("rag_device_id");
      if (!storedDeviceId) {
        storedDeviceId = crypto.randomUUID();
        localStorage.setItem("rag_device_id", storedDeviceId);
      }
      setDeviceId(storedDeviceId);

      // 2. React Hydration: Populate Sidebar from Storage Cache
      const storedDocsRaw = localStorage.getItem("rag_uploaded_documents");
      if (storedDocsRaw) {
        try {
          const storedDocs = JSON.parse(storedDocsRaw) as DocumentMeta[];
          if (Array.isArray(storedDocs) && storedDocs.length > 0) {
            setDocuments(storedDocs);
            setSelectedDocument(storedDocs[0]); // Auto-open the most recent upload
          }
        } catch (e) {
          console.error("❌ [Browser Storage] Failed to parse document session", e);
        }
      }
    }
  }, []);

  const pollDocumentStatus = async (
    documentId: string,
    documentName: string,
    onComplete?: (timedOut: boolean) => void,
  ): Promise<void> => {
    const FASTAPI_URL = process.env.NEXT_PUBLIC_FASTAPI_URL ?? "";
    const statusUrl = FASTAPI_URL
      ? `${FASTAPI_URL}/status/${documentId}`
      : `/api/status/${documentId}`;

    const MAX_POLLS = 36; // 3 minutes max (36 × 5s)
    let polls = 0;
    setIsProcessing(true);

    return new Promise((resolve) => {
      const interval = setInterval(async () => {
        polls++;
        setProcessingProgress(`Processing "${documentName}"… (${polls * 5}s)`);
        try {
          const res = await fetch(statusUrl);
          if (res.ok) {
            const data = await res.json();
            if (data.status === "ready") {
              clearInterval(interval);
              setIsProcessing(false);
              setProcessingProgress("");
              console.log(`✅ [Status] Document ready with ${data.chunks} chunks.`);
              onComplete?.(false);
              resolve();
              return;
            }
          }
        } catch (e) {
          console.warn("[Status] Poll failed, will retry:", e);
        }
        if (polls >= MAX_POLLS) {
          clearInterval(interval);
          setIsProcessing(false);
          setProcessingProgress("");
          console.warn("[Status] Polling timed out — document may still be processing.");
          onComplete?.(true);
          resolve();
        }
      }, 5000);
    });
  };


  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.type !== "application/pdf") {
      alert("Please upload a PDF file.");
      return;
    }

    const MAX_SIZE_MB = 10;
    if (file.size > MAX_SIZE_MB * 1024 * 1024) {
      alert(`File is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Please upload a PDF under ${MAX_SIZE_MB} MB.`);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setIsUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      if (deviceId) {
        formData.append("device_id", deviceId);
      }

      const res = await fetch("/api/upload", {
        method: "POST",
        body: formData,
      });

      if (!res.ok) {
        throw new Error("Failed to upload document");
      }

      console.log(`✅ [Upload UI] Successfully uploaded '${file.name}'. Switching active document.`);

      const data = await res.json();
      const newDoc: DocumentMeta = {
        id: data.id,
        name: data.originalName,
      };

      // Show doc in sidebar immediately so the user can view the PDF while it processes.
      // We deliberately do NOT persist to localStorage yet — that happens only after
      // ingestion is confirmed complete, so stale entries never accumulate.
      setDocuments((prev) => [newDoc, ...prev]);
      setSelectedDocument(newDoc);
      setActivePage(1);
      setSearchText("");
      setIsPdfOpen(true);

      // Poll until ready, then persist
      await pollDocumentStatus(newDoc.id, newDoc.name, (timedOut) => {
        // Persist regardless — timeout is treated as optimistic success
        setDocuments((prev) => {
          const updatedDocs = prev.some(d => d.id === newDoc.id) ? prev : [newDoc, ...prev];
          if (typeof window !== "undefined") {
            localStorage.setItem("rag_uploaded_documents", JSON.stringify(updatedDocs));
          }
          return updatedDocs;
        });
        if (!timedOut) {
          console.log(`💾 [Upload UI] '${newDoc.name}' persisted to localStorage after successful ingestion.`);
        } else {
          console.warn(`💾 [Upload UI] '${newDoc.name}' persisted after poll timeout — ingestion may still be running.`);
        }
      });
    } catch (err: any) {
      console.error("❌ [Upload UI] Upload failed:", err);
      alert(err.message || "Upload failed. Check console.");
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  return (
    <div className="flex flex-col lg:flex-row h-[100dvh] bg-[#0f1117] text-white font-sans overflow-hidden">

      {/* ── Left Pane: Chat UI ─────────────────────────────────────── */}
      <div
        className={`flex flex-col h-full relative z-10 transition-all duration-300 ease-in-out ${isPdfOpen ? "w-full lg:w-1/2 lg:border-r border-white/5" : "w-full max-w-4xl mx-auto lg:border-x border-white/5"
          }`}
      >
        {/* Header */}
        <header className="flex items-center justify-between px-6 py-4 border-b border-white/10 bg-[#0f1117]/95 backdrop-blur-md sticky top-0 z-20">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-violet-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-violet-500/30">
              <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
            </div>
            <div className={isPdfOpen ? "hidden" : ""}>
              <h1 className="text-sm font-semibold leading-none">Equity Document AI</h1>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs text-white/40 hidden sm:block">Document:</span>
              <select
                value={selectedDocument?.id || ""}
                onChange={(e) => {
                  const doc = documents.find(d => d.id === e.target.value);
                  if (doc) setSelectedDocument(doc);
                  setActivePage(1);
                  setSearchText("");
                }}
                disabled={isLoading || isUploading || isProcessing || documents.length === 0}
                className="min-h-[44px] min-w-[44px] text-xs bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-white/80 focus:outline-none focus:ring-1 focus:ring-violet-500 disabled:opacity-40 disabled:cursor-not-allowed transition-all max-w-[140px] sm:max-w-[200px] truncate"
              >
                <option value="" disabled className="bg-[#1a1d27]">
                  {documents.length === 0 ? "No documents uploaded" : "Select a document..."}
                </option>
                {documents.map((doc) => (
                  <option key={doc.id} value={doc.id} className="bg-[#1a1d27]">
                    {doc.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="h-6 w-px bg-white/10 hidden sm:block"></div>

            <button
              onClick={() => setIsPdfOpen(!isPdfOpen)}
              className="flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] px-3 py-2 text-xs font-medium bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-white/80 transition-all"
            >
              <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              <span className="hidden lg:inline">{isPdfOpen ? "Close Viewer" : "View PDF"}</span>
            </button>

            <div>
              <input
                type="file"
                accept=".pdf,application/pdf"
                className="hidden"
                ref={fileInputRef}
                onChange={handleFileUpload}
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploading || isProcessing || isLoading}
                className="flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] px-3 py-2 text-xs font-medium bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-white/80 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isUploading ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin text-violet-400" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    <span className="hidden sm:inline">Uploading...</span>
                  </>
                ) : isProcessing ? (
                  <>
                    <svg className="w-3.5 h-3.5 animate-spin text-amber-400" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                    <span className="hidden sm:inline">Processing...</span>
                  </>
                ) : (
                  <>
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                    </svg>
                    <span className="hidden sm:inline">Upload PDF</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </header>

        {/* Message List */}
        <main className="flex-1 overflow-y-auto px-4 py-8 pb-32 md:pb-8 space-y-6">
          {messages.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full text-center gap-4 opacity-60">
              <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-violet-500/20 to-indigo-600/20 border border-white/10 flex items-center justify-center">
                <svg className="w-8 h-8 text-violet-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8.625 12a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H8.25m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0H12m4.125 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm0 0h-.375M21 12c0 4.556-4.03 8.25-9 8.25a9.764 9.764 0 01-2.555-.337A5.972 5.972 0 015.41 20.97a5.969 5.969 0 01-.474-.065 4.48 4.48 0 00.978-2.025c.09-.457-.133-.901-.467-1.226C3.93 16.178 3 14.189 3 12c0-4.556 4.03-8.25 9-8.25s9 3.694 9 8.25z" />
                </svg>
              </div>
              <div>
                <p className="text-white/60 text-sm font-medium">Ask anything about your document</p>
                <p className="text-white/30 text-xs mt-1">Powered by Gemini + LlamaIndex RAG</p>
              </div>
            </div>
          )}

          <div className="max-w-3xl mx-auto space-y-5 w-full">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex gap-3 ${m.role === "user" ? "justify-end" : "justify-start"}`}
              >
                {m.role === "assistant" && (
                  <div className="w-7 h-7 rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 flex-shrink-0 flex items-center justify-center mt-0.5 shadow-md shadow-violet-500/20">
                    <svg className="w-3.5 h-3.5 text-white" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14H9V8h2v8zm4 0h-2V8h2v8z" />
                    </svg>
                  </div>
                )}

                <div
                  className={`max-w-[88%] rounded-2xl px-5 py-3.5 text-sm leading-relaxed shadow-sm ${m.role === "user"
                    ? "bg-violet-600 text-white rounded-br-sm"
                    : "bg-white/5 border border-white/8 rounded-bl-sm"
                    }`}
                >
                  <div
                    className={`prose prose-sm max-w-none break-words ${m.role === "user"
                      ? "prose-invert text-white prose-p:leading-relaxed prose-pre:bg-black/20"
                      : "prose-invert text-white/85 prose-p:leading-relaxed prose-pre:bg-black/40"
                      }`}
                  >
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a: ({ node, href, children, ...props }) => {
                          if (href?.startsWith("#page-")) {
                            const [pageStr, searchStr] = href.replace("#page-", "").split("-search-");
                            const pageNum = parseInt(pageStr);
                            const decodedSearch = searchStr ? decodeURIComponent(searchStr) : "";

                            return (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  setActivePage(pageNum);
                                  if (decodedSearch) setSearchText(decodedSearch);
                                  setIsPdfOpen(true);
                                }}
                                className="inline-flex items-center justify-center px-1.5 py-[1px] ml-1 text-[10px] font-bold uppercase tracking-wider bg-violet-500/20 text-violet-300 border border-violet-500/40 rounded transition-all hover:bg-violet-500 hover:text-white cursor-pointer select-none ring-offset-[#1a1d27] focus:outline-none focus:ring-2 focus:ring-violet-500 ring-offset-2"
                              >
                                {children}
                              </button>
                            );
                          }
                          return (
                            <a href={href} target="_blank" rel="noopener noreferrer" className="text-violet-400 hover:underline" {...props}>
                              {children}
                            </a>
                          );
                        }
                      }}
                    >
                      {processCitations(m.content)}
                    </ReactMarkdown>
                  </div>
                </div>

                {m.role === "user" && (
                  <div className="w-7 h-7 rounded-full bg-white/10 flex-shrink-0 flex items-center justify-center mt-0.5 border border-white/10">
                    <svg className="w-3.5 h-3.5 text-white/60" fill="currentColor" viewBox="0 0 24 24">
                      <path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z" />
                    </svg>
                  </div>
                )}
              </div>
            ))}

            {isLoading && (
              <div className="flex gap-3 justify-start">
                <div className="w-7 h-7 rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 flex-shrink-0 flex items-center justify-center mt-0.5 shadow-md shadow-violet-500/20">
                  <svg className="w-3.5 h-3.5 text-white" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 14H9V8h2v8zm4 0h-2V8h2v8z" />
                  </svg>
                </div>
                <div className="bg-white/5 border border-white/8 rounded-2xl rounded-bl-sm px-4 py-3 flex items-center gap-1.5">
                  {[0, 0.2, 0.4].map((delay, i) => (
                    <span
                      key={i}
                      className="w-1.5 h-1.5 bg-violet-400 rounded-full animate-bounce"
                      style={{ animationDelay: `${delay}s` }}
                    />
                  ))}
                </div>
              </div>
            )}

            {error && (
              <div className="flex gap-3 justify-start">
                <div className="w-7 h-7 rounded-full bg-red-500/20 flex-shrink-0 flex items-center justify-center mt-0.5 border border-red-500/30">
                  <svg className="w-3.5 h-3.5 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M12 3a9 9 0 100 18A9 9 0 0012 3z" />
                  </svg>
                </div>
                <div className="bg-red-500/10 border border-red-500/20 rounded-2xl rounded-bl-sm px-4 py-3 max-w-[85%]">
                  <p className="text-red-300 text-sm font-medium mb-1">Something went wrong</p>
                  <p className="text-red-400/70 text-xs leading-relaxed">
                    {error.message && error.message !== 'undefined'
                      ? error.message
                      : "Couldn't reach the AI backend. Please check that the server is running and try again."}
                  </p>
                </div>
              </div>
            )}
          </div>

          <div ref={bottomRef} />
        </main>

        {/* Input Bar */}
        <footer className="fixed bottom-0 w-full md:sticky md:w-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-4 bg-gradient-to-t from-[#0f1117] via-[#0f1117]/95 to-transparent z-20">
          {/* Processing banner */}
          {isProcessing && processingProgress && (
            <div className="max-w-3xl mx-auto mb-2 flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs">
              <svg className="w-3.5 h-3.5 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              <span>{processingProgress} — chat will unlock when ready.</span>
            </div>
          )}
          <form
            onSubmit={handleSubmit}
            className="max-w-3xl mx-auto flex items-center gap-3 md:pr-0 pr-4"
          >
            <div className="flex-1 relative">
              <textarea
                id="chat-input"
                value={input}
                onChange={handleInputChange}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    // Flush searchText when user asks new question
                    setSearchText("");
                    handleSubmit(e as unknown as React.FormEvent<HTMLFormElement>);
                  }
                }}
                placeholder="Ask about your equity document…"
                rows={1}
                disabled={isLoading || isProcessing}
                className="w-full resize-none bg-white/5 border border-white/10 rounded-2xl px-5 py-3.5 pr-14 text-sm text-white placeholder:text-white/30 focus:outline-none focus:ring-1 focus:ring-violet-500 focus:border-violet-500/50 disabled:opacity-50 disabled:cursor-not-allowed transition-all min-h-[52px] max-h-40 leading-relaxed"
                style={{
                  height: "auto",
                  overflowY: input.split("\n").length > 4 ? "auto" : "hidden",
                }}
              />
            </div>
            <button
              type="submit"
              disabled={isLoading || isProcessing || !input.trim()}
              onClick={() => setSearchText("")} // Clear highlights on new chat
              className="flex-shrink-0 w-[52px] h-[52px] rounded-2xl bg-gradient-to-br from-violet-500 to-indigo-600 flex items-center justify-center shadow-lg shadow-violet-500/25 hover:shadow-violet-500/40 hover:scale-105 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:scale-100 disabled:shadow-none"
            >
              {isLoading ? (
                <svg className="w-4 h-4 text-white animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
              ) : (
                <svg className="w-4 h-4 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
                </svg>
              )}
            </button>
          </form>
          <p className="text-center text-white/20 text-[10px] mt-3">
            Ask any questions specifically about <span className="text-violet-400/60">{selectedDocument?.name || "your document"}</span>
          </p>
        </footer>
      </div>

      {/* ── Right Pane: PDF Viewer ─────────────────────────────────── */}
      <div
        className={`fixed inset-0 z-50 md:static md:z-auto flex flex-col bg-[#161922] h-full transition-all duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] overflow-hidden border-white/5 ${isPdfOpen
          ? "translate-y-0 opacity-100 pointer-events-auto w-full lg:w-1/2 lg:border-l"
          : "translate-y-full md:translate-y-0 opacity-0 pointer-events-none md:pointer-events-auto w-full md:w-0 md:border-none"
          }`}
      >
        {/* PDF Toolbar */}
        <div className="flex items-center justify-between px-4 py-4 border-b border-white/5 bg-[#161922] sticky top-0 z-10 shadow-sm whitespace-nowrap min-w-[300px]">
          <div className="flex items-center gap-3 overflow-hidden">
            <button
              onClick={() => setIsPdfOpen(false)}
              className="flex items-center justify-center min-h-[44px] min-w-[44px] rounded-md hover:bg-white/10 text-white/50 hover:text-white transition-colors flex-shrink-0"
              title="Close Viewer"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <div className="h-4 w-px bg-white/10 flex-shrink-0"></div>
            <svg className="w-4 h-4 text-white/40 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            <span className="text-sm font-medium text-white/70 truncate" title={selectedDocument?.name || "Document Viewer"}>
              {selectedDocument?.name || "No document selected"}
            </span>
          </div>

          <div className="flex items-center gap-1 bg-black/20 rounded-lg p-1 border border-white/5">
            <button
              disabled={activePage <= 1}
              onClick={() => {
                setActivePage((prev) => prev - 1);
                setSearchText("");
              }}
              className="p-1 text-white/50 hover:text-white hover:bg-white/10 rounded transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
            <span className="text-xs font-medium text-white/70 px-2 select-none min-w-[3rem] text-center">
              {numPages ? `${activePage} / ${numPages}` : "--"}
            </span>
            <button
              disabled={numPages === null || activePage >= numPages}
              onClick={() => {
                setActivePage((prev) => prev + 1);
                setSearchText("");
              }}
              className="p-1 text-white/50 hover:text-white hover:bg-white/10 rounded transition-colors disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>
        </div>

        {/* PDF Document Container */}
        <div className="flex-1 overflow-y-auto w-full relative group">
          <div className="absolute inset-0 flex justify-center py-6 w-full min-w-max px-2">
            {selectedDocument ? (
              <PDFViewer
                documentName={`${selectedDocument.id}.pdf`}
                activePage={activePage}
                searchText={searchText}
                setNumPages={setNumPages}
                deviceId={deviceId}
              />
            ) : (
              <div className="flex flex-col items-center justify-center h-full text-white/40 gap-3">
                <svg className="w-12 h-12 text-white/20" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M9 13h6m-3-3v6m5 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                <p className="text-sm">Upload a document to view</p>
              </div>
            )}
          </div>

          {searchText && (
            <div className="absolute bottom-6 right-6 z-20">
              <button
                onClick={() => setSearchText("")}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[#1a1d27] border border-white/10 shadow-xl rounded-full text-[10px] font-bold uppercase tracking-wide text-white/60 hover:text-white hover:border-white/20 transition-all opacity-0 group-hover:opacity-100"
              >
                <span>Clear Highlight</span>
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>

    </div>
  );
}
