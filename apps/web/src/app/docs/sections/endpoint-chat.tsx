'use client';

import { BASE_URL, CodeBlock, type DocsCtx } from '../docs-parts';

export function EndpointChatSection({ ctx }: { ctx: DocsCtx }) {
  const { MODEL, MODEL_2, isId, sampleModels } = ctx;
  return (
    <section id="endpoint-chat" className="scroll-mt-32 sm:scroll-mt-36 space-y-6">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Referensi API Endpoint' : 'API Reference'}
            </h2>

            {/* Route 1: POST /v1/chat/completions */}
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded text-xs font-mono font-bold bg-emerald-100 text-emerald-800">
                  POST
                </span>
                <span className="font-mono text-sm font-bold text-neutral-950">
                  /v1/chat/completions
                </span>
              </div>

              <p className="text-xs sm:text-sm text-neutral-600 leading-relaxed">
                {isId
                  ? 'Membuat respon chat completion dari model AI. Mendukung konteks percakapan multi-turn, SSE streaming, dan parameter sampling standar.'
                  : 'Creates a model response for the given chat conversation. Supports multi-turn context, SSE streaming, and sampling parameters.'}
              </p>

              {/* Headers Table */}
              <div id="chat-headers" className="scroll-mt-36 space-y-2">
                <div className="text-[11px] font-mono font-bold text-neutral-500 uppercase tracking-wider">
                  Request Headers
                </div>
                <div className="border border-neutral-200 rounded-xl overflow-hidden text-xs">
                  <table className="w-full text-left">
                    <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold">
                      <tr>
                        <th className="p-3">Header</th>
                        <th className="p-3">Tipe</th>
                        <th className="p-3">Keterangan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 text-neutral-700">
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">Authorization</td>
                        <td className="p-3 font-mono text-neutral-500">string</td>
                        <td className="p-3">Format wajib: <code className="font-mono bg-neutral-100 px-1 rounded">Bearer mp-live-xxxx</code></td>
                      </tr>
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">Content-Type</td>
                        <td className="p-3 font-mono text-neutral-500">string</td>
                        <td className="p-3">Wajib: <code className="font-mono bg-neutral-100 px-1 rounded">application/json</code></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Body Parameters Table */}
              <div id="chat-params" className="scroll-mt-36 space-y-2 pt-2">
                <div className="text-[11px] font-mono font-bold text-neutral-500 uppercase tracking-wider">
                  Request Body Parameters
                </div>
                <div className="border border-neutral-200 rounded-xl overflow-hidden text-xs">
                  <table className="w-full text-left">
                    <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold">
                      <tr>
                        <th className="p-3">Field</th>
                        <th className="p-3">Tipe</th>
                        <th className="p-3">Status</th>
                        <th className="p-3">Deskripsi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 text-neutral-700">
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">model</td>
                        <td className="p-3 font-mono text-neutral-500">string</td>
                        <td className="p-3 text-red-600 font-bold">Required</td>
                        <td className="p-3">ID Model resmi (misal: <code className="font-mono bg-neutral-100 px-1 rounded">{MODEL}</code>{MODEL_2 !== MODEL && <>, <code className="font-mono bg-neutral-100 px-1 rounded">{MODEL_2}</code></>}).</td>
                      </tr>
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">messages</td>
                        <td className="p-3 font-mono text-neutral-500">array</td>
                        <td className="p-3 text-red-600 font-bold">Required</td>
                        <td className="p-3">Array objek pesan percakapan dengan properti <code className="font-mono bg-neutral-100 px-1 rounded">role</code> dan <code className="font-mono bg-neutral-100 px-1 rounded">content</code>.</td>
                      </tr>
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">stream</td>
                        <td className="p-3 font-mono text-neutral-500">boolean</td>
                        <td className="p-3 text-neutral-500">Optional</td>
                        <td className="p-3">Jika true, gateway mengirim token chunks via Server-Sent Events (SSE). Default: false.</td>
                      </tr>
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">temperature</td>
                        <td className="p-3 font-mono text-neutral-500">number</td>
                        <td className="p-3 text-neutral-500">Optional</td>
                        <td className="p-3">Tingkat variasi respon (0.0 sampai 2.0). Disarankan 0.0 - 0.3 untuk tugas coding presisi.</td>
                      </tr>
                      <tr>
                        <td className="p-3 font-mono font-bold text-neutral-950">max_tokens</td>
                        <td className="p-3 font-mono text-neutral-500">integer</td>
                        <td className="p-3 text-neutral-500">Optional</td>
                        <td className="p-3">Batas maksimum output token yang digenerasikan oleh model.</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Route 2: GET /v1/models */}
            <div id="endpoint-models" className="scroll-mt-36 space-y-3 pt-6 border-t border-neutral-100">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded text-xs font-mono font-bold bg-blue-100 text-blue-800">
                  GET
                </span>
                <span className="font-mono text-sm font-bold text-neutral-950">
                  /v1/models
                </span>
              </div>

              <p className="text-xs sm:text-sm text-neutral-600 leading-relaxed">
                {isId
                  ? 'Menampilkan daftar seluruh model AI aktif yang didukung oleh Morphic AI Gateway.'
                  : 'Lists all available models currently supported and routed by Morphic AI Gateway.'}
              </p>

              <div id="models-spec" className="scroll-mt-36">
                <CodeBlock
                  filename="models_response.json"
                  language="json"
                  code={`// GET ${BASE_URL}/models
// Header: Authorization: Bearer mp-live-xxxx

{
  "object": "list",
  "data": [
${sampleModels.map((m) => `    {\n      "id": ${JSON.stringify(m.id)},\n      "object": "model",\n      "created": 1740000000,\n      "owned_by": "morphic"\n    }`).join(',\n')}
  ]
}`}
                />
              </div>
            </div>
          </section>
  );
}
