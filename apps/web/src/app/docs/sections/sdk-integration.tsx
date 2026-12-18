'use client';

import { CodeBlock, OsSelector, type DocsCtx } from '../docs-parts';

export function SdkIntegrationSection({ ctx }: { ctx: DocsCtx }) {
  const { activeSdk, curlSdkSnippet, isId, pythonCode, selectedOs, selectedWinShell, setActiveSdk, setSelectedOs, setSelectedWinShell, tsCode } = ctx;
  return (
    <section id="sdk-integration" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'SDK & Kode Bahasa Pemrograman' : 'Libraries & Language SDKs'}
            </h2>

            <p className="text-sm text-neutral-600 leading-relaxed">
              {isId
                ? 'Gunakan library resmi OpenAI di TypeScript atau Python tanpa library proprietary pihak ketiga:'
                : 'Use official OpenAI libraries in TypeScript or Python without third-party proprietary wrappers:'}
            </p>

            <div className="border border-neutral-200 rounded-2xl overflow-hidden">
              <div className="flex items-center gap-1 p-2 bg-neutral-50 border-b border-neutral-200 overflow-x-auto">
                <button
                  type="button"
                  onClick={() => setActiveSdk('ts')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                    activeSdk === 'ts'
                      ? 'bg-white text-neutral-950 shadow-2xs font-bold'
                      : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
                  }`}
                >
                  TypeScript / Node.js
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSdk('python')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                    activeSdk === 'python'
                      ? 'bg-white text-neutral-950 shadow-2xs font-bold'
                      : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
                  }`}
                >
                  Python (openai)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSdk('curl')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                    activeSdk === 'curl'
                      ? 'bg-white text-neutral-950 shadow-2xs font-bold'
                      : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
                  }`}
                >
                  cURL / Raw HTTP
                </button>
              </div>

              <div className="p-5">
                {activeSdk === 'ts' && (
                  <div className="space-y-2">
                    <div className="p-2 rounded-lg bg-neutral-100 font-mono text-xs text-neutral-800">
                      npm install openai
                    </div>
                    <CodeBlock
                      filename="gateway-client.ts"
                      language="typescript"
                      code={tsCode}
                    />
                  </div>
                )}

                {activeSdk === 'python' && (
                  <div className="space-y-2">
                    <div className="p-2 rounded-lg bg-neutral-100 font-mono text-xs text-neutral-800 flex items-center justify-between">
                      <span>{selectedOs === 'windows' ? 'pip install openai' : 'pip3 install openai'}</span>
                      <span className="text-[10px] text-neutral-400 font-sans">{selectedOs === 'windows' ? 'Windows' : 'macOS / Linux'}</span>
                    </div>
                    <CodeBlock
                      filename="quickstart.py"
                      language="python"
                      code={pythonCode}
                    />
                  </div>
                )}

                {activeSdk === 'curl' && (
                  <div className="space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <span className="text-xs text-neutral-600 font-medium">
                        {isId ? 'Format terminal sesuai sistem operasi Anda:' : 'Select terminal syntax for your OS:'}
                      </span>
                      <OsSelector
                        selectedOs={selectedOs}
                        onSelectOs={setSelectedOs}
                        selectedWinShell={selectedWinShell}
                        onSelectWinShell={setSelectedWinShell}
                        isId={isId}
                      />
                    </div>
                    <CodeBlock
                      filename={curlSdkSnippet.filename}
                      language={curlSdkSnippet.language}
                      code={curlSdkSnippet.code}
                    />
                  </div>
                )}
              </div>
            </div>
          </section>
  );
}
