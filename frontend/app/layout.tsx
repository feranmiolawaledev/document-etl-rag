import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

export const metadata: Metadata = {
  title: "CapTable Copilot — Equity Document AI",
  description: "Ask questions about your equity and term sheet documents, powered by Gemini and LlamaIndex RAG.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={inter.variable}>
      <body className={`${inter.className} antialiased bg-[#0f1117]`}>
        {children}
      </body>
    </html>
  );
}
