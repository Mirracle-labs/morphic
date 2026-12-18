'use client';

import { useState } from 'react';
import { Copy, Check } from 'lucide-react';
import { useTranslation } from '@/lib/i18n';
import { API_BASE_URL, CHAT_COMPLETIONS_URL } from '@/lib/utils';

export const BASE_URL = API_BASE_URL;

// Installer scripts live next to /v1 on the gateway. The commands use this fixed URL rather than
// a $BASE_URL variable: generic names like BASE_URL are often already set by other tools.
export const QUICKSTART_URL = `${BASE_URL.replace(/\/v1\/?$/, '')}/quickstart`;

export const CHAT_URL = CHAT_COMPLETIONS_URL;

export type IdeKey = 'opencode' | 'claudecode' | 'hermes' | 'vscode' | 'cursor' | 'windsurf' | 'aider';

export type SdkKey = 'ts' | 'python' | 'curl';

export type OsKey = 'windows' | 'macos' | 'linux';

export type WindowsShell = 'powershell' | 'cmd';

export function WindowsIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.949-1.801" />
    </svg>
  );
}

export function AppleIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.37c.61-.75 1.04-1.8 1.01-2.87-.96.04-2.15.65-2.81 1.43-.58.68-.99 1.74-.95 2.81 1.08.08 2.14-.61 2.75-1.37z" />
    </svg>
  );
}

export function LinuxIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12.003 2c-2.228 0-4.033 1.792-4.033 4.004 0 .548.11 1.07.31 1.55C6.012 8.448 4.5 10.536 4.5 13.003c0 2.222 1.22 4.159 3.026 5.18-.017.26-.026.525-.026.793 0 1.67.667 3.024 3.002 3.024h3.001c2.335 0 3.002-1.354 3.002-3.024 0-.268-.009-.533-.026-.793 1.806-1.021 3.026-2.958 3.026-5.18 0-2.467-1.512-4.555-3.78-5.449.2-.48.31-1.002.31-1.55C16.036 3.792 14.231 2 12.003 2zm-1.501 4.502a.75.75 0 110-1.5.75.75 0 010 1.5zm3.002 0a.75.75 0 110-1.5.75.75 0 010 1.5z" />
    </svg>
  );
}

export function OsSelector({
  selectedOs,
  onSelectOs,
  selectedWinShell,
  onSelectWinShell,
  isId,
  className = '',
}: {
  selectedOs: OsKey;
  onSelectOs: (os: OsKey) => void;
  selectedWinShell: WindowsShell;
  onSelectWinShell: (shell: WindowsShell) => void;
  isId: boolean;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <div className="inline-flex items-center gap-1 p-1 bg-neutral-100 rounded-xl border border-neutral-200/80 text-xs">
        <button
          type="button"
          onClick={() => onSelectOs('windows')}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
            selectedOs === 'windows'
              ? 'bg-white text-neutral-950 shadow-2xs font-bold'
              : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
          }`}
        >
          <WindowsIcon className="w-3.5 h-3.5" />
          <span>Windows</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectOs('macos')}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
            selectedOs === 'macos'
              ? 'bg-white text-neutral-950 shadow-2xs font-bold'
              : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
          }`}
        >
          <AppleIcon className="w-3.5 h-3.5" />
          <span>macOS</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectOs('linux')}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
            selectedOs === 'linux'
              ? 'bg-white text-neutral-950 shadow-2xs font-bold'
              : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/50'
          }`}
        >
          <LinuxIcon className="w-3.5 h-3.5" />
          <span>Linux</span>
        </button>
      </div>

      {selectedOs === 'windows' && (
        <div className="inline-flex items-center gap-1 p-1 bg-neutral-100/90 rounded-xl border border-neutral-200/80 text-xs">
          <button
            type="button"
            onClick={() => onSelectWinShell('powershell')}
            className={`px-2 py-0.5 rounded-md text-[11px] font-mono transition cursor-pointer ${
              selectedWinShell === 'powershell'
                ? 'bg-neutral-900 text-white font-bold shadow-2xs'
                : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/40 font-medium'
            }`}
          >
            PowerShell
          </button>
          <button
            type="button"
            onClick={() => onSelectWinShell('cmd')}
            className={`px-2 py-0.5 rounded-md text-[11px] font-mono transition cursor-pointer ${
              selectedWinShell === 'cmd'
                ? 'bg-neutral-900 text-white font-bold shadow-2xs'
                : 'text-neutral-600 hover:text-neutral-950 hover:bg-neutral-200/40 font-medium'
            }`}
          >
            CMD
          </button>
        </div>
      )}
    </div>
  );
}

export function CopyButton({
  text,
  label,
  compactOnMobile = true,
}: {
  text: string;
  label?: string;
  compactOnMobile?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const { locale } = useTranslation();
  const isId = locale === 'id';

  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const defaultFullLabel = isId ? 'Salin Semua' : 'Copy All';
  const defaultShortLabel = isId ? 'Salin' : 'Copy';
  const displayFullLabel = label || defaultFullLabel;
  const displayShortLabel = label || defaultShortLabel;

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={displayFullLabel}
      className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-700/80 bg-neutral-800 px-2 py-1 text-[11px] font-semibold text-neutral-300 transition-colors hover:bg-neutral-700 hover:text-white cursor-pointer shrink-0"
    >
      {copied ? (
        <Check className="h-3 w-3 text-emerald-400 shrink-0" />
      ) : (
        <Copy className="h-3 w-3 shrink-0" />
      )}
      {compactOnMobile ? (
        <>
          <span className="hidden sm:inline">
            {copied ? (isId ? 'Tersalin' : 'Copied') : displayFullLabel}
          </span>
          <span className="sm:hidden">
            {copied ? (isId ? 'Tersalin' : 'Copied') : displayShortLabel}
          </span>
        </>
      ) : (
        <span>{copied ? (isId ? 'Tersalin' : 'Copied') : displayFullLabel}</span>
      )}
    </button>
  );
}

export function CodeBlock({
  code,
  filename,
  language,
}: {
  code: string;
  filename?: string;
  language?: string;
}) {
  const { locale } = useTranslation();
  const isId = locale === 'id';
  const isShell = ['bash', 'sh', 'shell', 'zsh', 'powershell', 'cmd'].includes((language ?? '').toLowerCase());

  return (
    <div className="rounded-xl bg-neutral-950 border border-neutral-800/90 overflow-hidden text-neutral-200 shadow-2xs my-3 group/block">
      <div className="flex items-center justify-between gap-2 px-3 sm:px-3.5 py-2 border-b border-neutral-800/80 bg-neutral-900/60 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <div className="flex gap-1.5 shrink-0" aria-hidden="true">
            <div className="w-2.5 h-2.5 rounded-full bg-[#ff5f56] border border-[#e0443e]/50" />
            <div className="w-2.5 h-2.5 rounded-full bg-[#ffbd2e] border border-[#dea123]/50" />
            <div className="w-2.5 h-2.5 rounded-full bg-[#27c93f] border border-[#1aab29]/50" />
          </div>
          {filename && (
            <span
              title={filename}
              className="font-mono text-[11px] text-neutral-400 font-medium ml-1 truncate max-w-[150px] xs:max-w-[200px] sm:max-w-xs md:max-w-md block"
            >
              {filename}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {language && (
            <span className="text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold hidden sm:inline">
              {language}
            </span>
          )}
          <CopyButton text={code} label={isId ? 'Salin Semua' : 'Copy All'} />
        </div>
      </div>
      <pre
        className={`p-3.5 sm:p-4 font-mono text-xs leading-relaxed text-neutral-200 selection:bg-white/20 selection:text-white select-text m-0 ${
          isShell ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto'
        }`}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

export interface DocsModel {
  id: string;
  name: string;
  maker: string;
  contextLength: number;
}

export interface DocsSnippet {
  filename: string;
  language: string;
  code: string;
}

export interface IdeConfig {
  name: string;
  title: string;
  desc: string;
  descEn: string;
  menuPath: string;
  file: string;
  language?: string;
  code: string;
  // A second block for setups that need a file AND a command (opencode / hermes / vscode).
  extraCode?: string;
  extraFile?: string;
  extraLanguage?: string;
}

/** Everything the docs sections read from DocsView: state, derived samples and copy helpers. */
export interface DocsCtx {
  isId: boolean;
  session?: unknown;
  models: DocsModel[];
  sampleModels: DocsModel[];
  makerNames: string[];
  MODEL: string;
  MODEL_2: string;
  selectedOs: OsKey;
  setSelectedOs: (os: OsKey) => void;
  selectedWinShell: WindowsShell;
  setSelectedWinShell: (shell: WindowsShell) => void;
  activeIde: IdeKey;
  setActiveIde: (ide: IdeKey) => void;
  activeSdk: SdkKey;
  setActiveSdk: (sdk: SdkKey) => void;
  copiedBaseUrl: boolean;
  copyBaseUrl: () => void;
  ideConfigs: Record<IdeKey, IdeConfig>;
  quickstartSnippet: DocsSnippet;
  curlSdkSnippet: DocsSnippet;
  tsCode: string;
  pythonCode: string;
}
