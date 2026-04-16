"use client";

import React, { useCallback, useState, useEffect, useRef } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

// Configure Next.js-compatible PDF worker
pdfjs.GlobalWorkerOptions.workerSrc = `//unpkg.com/pdfjs-dist@${pdfjs.version}/build/pdf.worker.min.mjs`;

interface PDFViewerProps {
  documentName: string;
  activePage: number;
  searchText: string;
  setNumPages: (num: number) => void;
  deviceId?: string | null;
}

export default function PDFViewer({ documentName, activePage, searchText, setNumPages, deviceId }: PDFViewerProps) {
  const [containerWidth, setContainerWidth] = useState<number>(800);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const updateWidth = () => {
      // Predict the exact final width of the flex container based on breakpoint
      const isDesktop = window.innerWidth >= 1024;
      // Subtract padding (approx 32px to 64px) to fit cleanly
      const finalWidth = isDesktop ? (window.innerWidth / 2) - 48 : window.innerWidth - 32;
      setContainerWidth(finalWidth);
    };

    // Pre-render exactly to the final CSS flex target
    updateWidth();

    // Only recalculate if user physically resizes the browser window
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }, []);
  // Native DOM Highlights to bypass react-pdf text layer React 18 rendering bugs.
  React.useEffect(() => {
    let intervalId: NodeJS.Timeout;

    const applyHighlights = () => {
      const textLayer = document.querySelector('.react-pdf__Page__textContent');
      if (!textLayer) return;

      const spans = textLayer.querySelectorAll('span');
      if (spans.length === 0) return; // Wait for the text layer to actually paint the text

      // Clear previous highlights
      spans.forEach(span => {
        span.style.backgroundColor = 'transparent';
        span.style.borderRadius = '0';
      });

      if (!searchText || searchText.length < 5) {
        clearInterval(intervalId);
        return;
      }

      // Expanded legal and frequency stop-words to prevent structural over-highlighting 
      // of generic terms. We force the algorithm to seek out strictly unique nouns/identifiers.
      const stopWords = new Set([
        "this", "that", "with", "from", "your", "have", "they", "will", "what", "which", 
        "there", "their", "would", "about", "could", "these", "those", "company", "shares", 
        "stock", "board", "directors", "shall", "under", "agrees", "agreement", "party",
        "parties", "hereby", "pursuant", "section", "article", "including"
      ]);
      const searchWords = Array.from(new Set(searchText
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, "")
        .split(/\s+/)
        .filter(w => w.length > 5 && !stopWords.has(w)) // Strict 6+ letter requirement
      ));

      if (searchWords.length === 0) {
        clearInterval(intervalId);
        return;
      }

      let matchedCount = 0;
      spans.forEach(span => {
        const text = (span.textContent || '').toLowerCase();
        let isMatch = false;

        for (const word of searchWords) {
          if (text.includes(word)) {
            isMatch = true;
            break;
          }
        }

        if (isMatch) {
          matchedCount++;
          // High opacity neon yellow background 
          span.style.backgroundColor = 'rgba(250, 204, 21, 0.6)'; 
          span.style.borderRadius = '2px';
        }
      });

      if (matchedCount > 0) {
        console.log(`✨ [Native DOM Highlighter] Painted ${matchedCount} yellow spans for: "${searchText}"`);
      }

      // DOM is fully painted and highlighted, safe to stop polling
      clearInterval(intervalId);
    };

    // Poll every 100ms until the PDF canvas completely renders its text layer strings
    intervalId = setInterval(applyHighlights, 100);

    return () => clearInterval(intervalId);
  }, [searchText, activePage]);

  return (
    <div className="w-full flex justify-center" ref={containerRef}>
      <Document
      file={`/api/document?name=${encodeURIComponent(documentName)}&deviceId=${encodeURIComponent(deviceId || "")}`}
      onLoadSuccess={({ numPages }) => setNumPages(numPages)}
      loading={
        <div className="flex flex-col items-center justify-center pt-24 gap-3 text-white/40">
          <svg className="w-6 h-6 animate-spin text-violet-500" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="text-sm font-medium">Loading Document...</p>
        </div>
      }
      error={
        <div className="flex flex-col items-center justify-center pt-32 text-center px-6">
          <div className="w-16 h-16 rounded-2xl bg-red-500/10 flex items-center justify-center mb-4 border border-red-500/20">
            <svg className="w-8 h-8 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m6.75 12H9m1.5-12H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
            </svg>
          </div>
          <h3 className="text-white/90 font-medium mb-2">Document Unavailable</h3>
          <p className="text-white/50 text-sm max-w-[280px] leading-relaxed mb-6">
            This document exists in your local session but has been purged from securely isolated cloud storage.
          </p>
          <button 
             onClick={() => { localStorage.clear(); window.location.reload(); }}
             className="px-4 py-2 text-xs font-medium bg-red-500/10 hover:bg-red-500/20 border border-red-500/20 rounded-lg text-red-300 transition-all hover:text-red-200"
          >
             Clear Local Session
          </button>
        </div>
      }
    >
      <Page
        key={`${documentName}-${activePage}-${searchText}`}
        pageNumber={activePage}
        className="shadow-xl rounded overflow-hidden border border-white/5 pdf-white-bg"
        renderAnnotationLayer={false}
        renderTextLayer={true}
        width={containerWidth}
      />
    </Document>
    </div>
  );
}
