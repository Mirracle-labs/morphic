'use client';

import Link from 'next/link';
import { CodeBlock, OsSelector, type DocsCtx } from '../docs-parts';

export function QuickstartSection({ ctx }: { ctx: DocsCtx }) {
  const { MODEL, isId, quickstartSnippet, selectedOs, selectedWinShell, setSelectedOs, setSelectedWinShell } = ctx;
  return (
    <section id="quickstart" className="scroll-mt-32 sm:scroll-mt-36 space-y-5">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Mulai Cepat (< 30 Detik)' : 'Quickstart (< 30 Seconds)'}
            </h2>

            <p className="text-sm text-neutral-600 leading-relaxed">
              {isId
                ? 'Jalankan chat completion pertama Anda melalui terminal dalam dua langkah ringkas:'
                : 'Send your first chat completion through Morphic Gateway directly from your terminal in two steps:'}
            </p>

            {/* Step 1 */}
            <div id="qs-key" className="scroll-mt-36 space-y-2">
              <div className="flex items-center gap-2 text-sm font-bold text-neutral-950">
                <span className="w-5 h-5 rounded-full bg-neutral-900 text-white flex items-center justify-center text-xs font-mono">1</span>
                <span>{isId ? 'Dapatkan Kunci API dari Dashboard' : 'Obtain Your API Key'}</span>
              </div>
              <p className="text-xs text-neutral-600 pl-7">
                {isId ? 'Kunci diawali prefix' : 'Keys start with prefix'}{' '}
                <code className="font-mono bg-neutral-100 px-1 py-0.5 rounded text-neutral-900">mp-live-xxxxxxxxxxxxxxxxxxxx</code>.{' '}
                <Link href="/dashboard/keys" className="font-semibold text-neutral-950 hover:underline">
                  {isId ? 'Buka tab API Keys →' : 'Go to API Keys →'}
                </Link>
              </p>
            </div>

            {/* Step 2 */}
            <div id="qs-curl" className="scroll-mt-36 space-y-3 pt-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm font-bold text-neutral-950">
                  <span className="w-5 h-5 rounded-full bg-neutral-900 text-white flex items-center justify-center text-xs font-mono">2</span>
                  <span>{isId ? 'Kirim Permintaan Pertama via Terminal' : 'Execute First Terminal Request'}</span>
                </div>
                <OsSelector
                  selectedOs={selectedOs}
                  onSelectOs={setSelectedOs}
                  selectedWinShell={selectedWinShell}
                  onSelectWinShell={setSelectedWinShell}
                  isId={isId}
                />
              </div>

              <div className="pl-0 sm:pl-7 space-y-3">
                <CodeBlock
                  filename={quickstartSnippet.filename}
                  language={quickstartSnippet.language}
                  code={quickstartSnippet.code}
                />

                {selectedOs === 'windows' && (
                  <div className="p-2.5 rounded-lg bg-neutral-50 border border-neutral-200/80 text-[11px] text-neutral-600 space-y-1">
                    <p className="font-semibold text-neutral-900">
                      {isId ? 'Catatan Pengguna Windows:' : 'Windows Usage Note:'}
                    </p>
                    <p>
                      {selectedWinShell === 'powershell'
                        ? (isId
                            ? 'Pada Windows 10/11, gunakan curl.exe (dengan .exe eksplisit) agar tidak bertabrakan dengan alias PowerShell bawaan, atau jalankan skrip Invoke-RestMethod native di atas.'
                            : 'On Windows 10/11, run curl.exe explicitly to bypass the PowerShell alias, or run the native Invoke-RestMethod script above.')
                        : (isId
                            ? 'Pada Command Prompt (CMD), sambungan baris menggunakan simbol caret (^) dan tanda petik ganda JSON di-escape dengan backslash (\").'
                            : 'In Command Prompt (CMD), multi-line breaks use caret (^) and JSON double-quotes are escaped with backslash (\").')}
                    </p>
                  </div>
                )}

                <div id="qs-response" className="scroll-mt-36 text-[11px] font-semibold text-neutral-500 uppercase tracking-wider pt-1">
                  {isId ? 'Contoh Respon Server (HTTP 200 OK):' : 'Expected Server Response (HTTP 200 OK):'}
                </div>
                <CodeBlock
                  filename="response_200.json"
                  language="json"
                  code={`{
  "id": "chatcmpl-morph-98f2b314d",
  "object": "chat.completion",
  "created": 1741628400,
  "model": "${MODEL}",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "Hello! How can I help you build today?"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 18,
    "completion_tokens": 24,
    "total_tokens": 42
  }
}`}
                />
              </div>
            </div>
          </section>
  );
}
