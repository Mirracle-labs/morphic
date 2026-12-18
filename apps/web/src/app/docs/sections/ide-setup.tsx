'use client';

import { CodeBlock, IdeKey, OsSelector, type DocsCtx } from '../docs-parts';

export function IdeSetupSection({ ctx }: { ctx: DocsCtx }) {
  const { activeIde, ideConfigs, isId, selectedOs, selectedWinShell, setActiveIde, setSelectedOs, setSelectedWinShell } = ctx;
  return (
    <section id="ide-setup" className="scroll-mt-32 sm:scroll-mt-36 space-y-4">
            <h2 className="text-xl sm:text-2xl font-heading font-bold text-neutral-950 pb-2 border-b border-neutral-100">
              {isId ? 'Integrasi Editor & Agent Coding' : 'IDE & Coding Agents Setup'}
            </h2>

            <p className="text-sm text-neutral-600 leading-relaxed">
              {isId
                ? 'Pilih editor atau platform CLI agent Anda di bawah ini untuk melihat jalur pengaturan dan snippet konfigurasi instan:'
                : 'Select your coding editor or CLI agent platform below for instant setup instructions and configuration snippets:'}
            </p>

            {/* Apple/shadcn segmented tab bar */}
            <div className="border border-neutral-200 rounded-2xl overflow-hidden">
              <div className="flex items-center gap-1 p-2 bg-neutral-50 border-b border-neutral-200 overflow-x-auto">
                {(Object.keys(ideConfigs) as IdeKey[]).map((key) => {
                  const cfg = ideConfigs[key];
                  const isActive = activeIde === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setActiveIde(key)}
                      className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                        isActive
                          ? 'bg-white text-neutral-950 shadow-2xs font-bold'
                          : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
                      }`}
                    >
                      {cfg.name}
                    </button>
                  );
                })}
              </div>

              <div className="p-5 space-y-3">
                <div className="space-y-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <h3 className="font-bold text-sm sm:text-base text-neutral-950">
                      {ideConfigs[activeIde].title}
                    </h3>
                    <OsSelector
                      selectedOs={selectedOs}
                      onSelectOs={setSelectedOs}
                      selectedWinShell={selectedWinShell}
                      onSelectWinShell={setSelectedWinShell}
                      isId={isId}
                    />
                  </div>
                  <p className="text-xs text-neutral-600">
                    {isId ? ideConfigs[activeIde].desc : ideConfigs[activeIde].descEn}
                  </p>
                </div>

                <div className="p-2.5 rounded-lg bg-neutral-100/80 font-mono text-xs text-neutral-700 flex items-center gap-2">
                  <span className="text-neutral-500 font-bold uppercase text-[10px]">Path:</span>
                  <span className="truncate">{ideConfigs[activeIde].menuPath}</span>
                </div>

                <CodeBlock
                  filename={ideConfigs[activeIde].file}
                  language={ideConfigs[activeIde].language || 'json'}
                  code={ideConfigs[activeIde].code}
                />

                {ideConfigs[activeIde].extraCode && (
                  <CodeBlock
                    filename={ideConfigs[activeIde].extraFile}
                    language={ideConfigs[activeIde].extraLanguage}
                    code={ideConfigs[activeIde].extraCode!}
                  />
                )}
              </div>
            </div>
          </section>
  );
}
