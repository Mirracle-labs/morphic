'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { motion } from 'framer-motion';
import { Copy, Check, KeyRound, Menu, X } from 'lucide-react';
import { useTranslation } from '@/lib/i18n';
import { formatContext } from '@/lib/utils';
import { BASE_URL, CHAT_URL, QUICKSTART_URL, type DocsCtx, type DocsModel, type IdeConfig, type IdeKey, type OsKey, type SdkKey, type WindowsShell } from './docs-parts';
import { OverviewSection } from './sections/overview';
import { QuickstartSection } from './sections/quickstart';
import { BaseUrlSection } from './sections/base-url';
import { IdeSetupSection } from './sections/ide-setup';
import { SdkIntegrationSection } from './sections/sdk-integration';
import { EndpointChatSection } from './sections/endpoint-chat';
import { ModelIdsSection } from './sections/model-ids';
import { ErrorCodesSection } from './sections/error-codes';
import { SecuritySection } from './sections/security';

interface DocsViewProps {
  session?: any;
  /** Active models from the database, by name. Samples use these ids. */
  models: DocsModel[];
}

export default function DocsView({ session, models }: DocsViewProps) {
  const { locale } = useTranslation();
  const isId = locale === 'id';
  // Samples name a real model; MODEL_ID only when the catalogue could not be read.
  const MODEL = models[0]?.id ?? 'MODEL_ID';
  const MODEL_2 = models[1]?.id ?? MODEL;
  const sampleModels = models.length ? models.slice(0, 3) : [{ id: MODEL, name: MODEL, maker: '', contextLength: 0 }];
  const makerNames = [...new Set(models.map((m) => m.maker))].filter((m) => m !== 'Other');

  const [activeIde, setActiveIde] = useState<IdeKey>('opencode');
  const [activeSdk, setActiveSdk] = useState<SdkKey>('ts');
  const [selectedOs, setSelectedOs] = useState<OsKey>('windows');
  const [selectedWinShell, setSelectedWinShell] = useState<WindowsShell>('powershell');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [copiedBaseUrl, setCopiedBaseUrl] = useState(false);
  const [activeSection, setActiveSection] = useState('overview');

  useEffect(() => {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
    const detected: OsKey | null = ua.includes('win')
      ? 'windows'
      : ua.includes('mac')
        ? 'macos'
        : ua.includes('linux') || ua.includes('x11')
          ? 'linux'
          : null;
    // The OS tab is seeded from the user agent, which does not exist until after mount, so
    // this one-shot sync has no render-time equivalent.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (detected) setSelectedOs(detected);
  }, []);

  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileSidebarOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileSidebarOpen]);

  useEffect(() => {
    const mainSectionIds = [
      'overview',
      'quickstart',
      'base-url',
      'ide-setup',
      'sdk-integration',
      'endpoint-chat',
      'endpoint-models',
      'model-ids',
      'error-codes',
      'security',
    ];

    const handleScroll = () => {
      // Dynamic reading threshold: comfortable eye-level reading zone
      const readingLine = Math.min(280, window.innerHeight * 0.4);

      // Check if near bottom of document
      const isNearBottom =
        window.innerHeight + window.scrollY >=
        document.documentElement.scrollHeight - 300;

      if (isNearBottom) {
        // Prioritize bottom sections when they are visible in viewport
        const secEl = document.getElementById('security');
        if (secEl) {
          const secRect = secEl.getBoundingClientRect();
          if (secRect.top <= window.innerHeight * 0.75) {
            setActiveSection('security');
            return;
          }
        }

        const errEl = document.getElementById('error-codes');
        if (errEl) {
          const errRect = errEl.getBoundingClientRect();
          if (errRect.top <= window.innerHeight * 0.75) {
            setActiveSection('error-codes');
            return;
          }
        }
      }

      let currentSection = mainSectionIds[0];
      for (const id of mainSectionIds) {
        const el = document.getElementById(id);
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.top <= readingLine) {
            currentSection = id;
          }
        }
      }
      setActiveSection(currentSection);
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();

    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const copyBaseUrl = () => {
    navigator.clipboard.writeText(BASE_URL);
    setCopiedBaseUrl(true);
    setTimeout(() => setCopiedBaseUrl(false), 2000);
  };

  const getClaudeCodeSnippet = (os: OsKey, winShell: WindowsShell) => {
    if (os === 'macos') {
      return {
        file: 'claude_macos.sh',
        language: 'bash',
        menuPath: 'macOS Terminal (zsh / bash)',
        code: `export ANTHROPIC_BASE_URL="${BASE_URL}"
export ANTHROPIC_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

claude "Analyze this repository architecture"`,
      };
    }
    if (os === 'linux') {
      return {
        file: 'claude_linux.sh',
        language: 'bash',
        menuPath: 'Linux Terminal (bash)',
        code: `export ANTHROPIC_BASE_URL="${BASE_URL}"
export ANTHROPIC_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

claude "Analyze this repository architecture"`,
      };
    }
    if (winShell === 'cmd') {
      return {
        file: 'claude_cmd.cmd',
        language: 'cmd',
        menuPath: 'Windows Command Prompt (CMD)',
        code: `set ANTHROPIC_BASE_URL=${BASE_URL}
set ANTHROPIC_API_KEY=mp-live-xxxxxxxxxxxxxxxxxxxx

claude "Analyze this repository architecture"`,
      };
    }
    return {
      file: 'claude_powershell.ps1',
      language: 'powershell',
      menuPath: 'Windows PowerShell Terminal',
      code: `$env:ANTHROPIC_BASE_URL="${BASE_URL}"
$env:ANTHROPIC_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

claude "Analyze this repository architecture"`,
    };
  };

  // opencode takes its provider from a JSON file, so the first block is that file verbatim
  // (paste it, nothing to edit but the key) and the second is the one command that exports
  // the key it refers to. Schema: https://opencode.ai/docs/config
  const getOpencodeSnippet = (os: OsKey, winShell: WindowsShell) => {
    const config = `{
  "$schema": "https://opencode.ai/config.json",

  "provider": {
    "morphic": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Morphic AI",
      "options": {
        "baseURL": "${BASE_URL}",
        "apiKey": "{env:MORPHIC_API_KEY}"
      },
      "models": {
${sampleModels.map((m) => `        ${JSON.stringify(m.id)}: {\n          "name": ${JSON.stringify(m.name)}\n        }`).join(',\n')}
      }
    }
  },

  "plugin": []
}`;

    // Windows: native PowerShell script (opencode.ps1) — no WSL needed.
    // It checks the key, backs up any existing config and writes
    // %USERPROFILE%\.config\opencode\opencode.json.
    // From CMD it delegates to powershell, inheriting MORPHIC_API_KEY set with `set`.
    if (os === 'windows') {
      return winShell === 'cmd'
        ? {
            file: 'Command Prompt',
            language: 'cmd',
            menuPath: 'Command Prompt (CMD)',
            code: `set MORPHIC_API_KEY=mp-xxxxxxxxxxxxxxxxxxxx
powershell -NoProfile -ExecutionPolicy Bypass -Command "$env:MORPHIC_API_KEY='%MORPHIC_API_KEY%'; irm ${QUICKSTART_URL}/opencode.ps1 | iex"
:: Sekali saja: model baru Morphic muncul otomatis tiap opencode dibuka
opencode auth login ${QUICKSTART_URL.replace(/\/quickstart$/, '')}/windows`,
            extraFile: 'opencode.json (opsional)',
            extraLanguage: 'json',
            extraCode: config,
          }
        : {
            file: 'PowerShell',
            language: 'powershell',
            menuPath: 'Windows PowerShell',
            code: `$env:MORPHIC_API_KEY = "mp-xxxxxxxxxxxxxxxxxxxx"
irm ${QUICKSTART_URL}/opencode.ps1 | iex
# Sekali saja: model baru Morphic muncul otomatis tiap opencode dibuka
opencode auth login ${QUICKSTART_URL.replace(/\/quickstart$/, '')}/windows`,
            extraFile: 'opencode.json (opsional)',
            extraLanguage: 'json',
            extraCode: config,
          };
    }

    // macOS / Linux: one paste in the terminal. The script (served by the gateway) checks the
    // key, backs up any existing config and writes ~/.config/opencode/opencode.json.
    return {
      file: os === 'macos' ? 'Terminal (zsh)' : 'Terminal (bash)',
      language: 'bash',
      menuPath: os === 'macos' ? 'macOS Terminal → paste → opencode' : 'Linux Terminal → paste → opencode',
      code: `export MORPHIC_API_KEY=mp-xxxxxxxxxxxxxxxxxxxx
curl -fsSL ${QUICKSTART_URL}/opencode.sh | bash
# Sekali saja: model baru Morphic muncul otomatis tiap opencode dibuka
opencode auth login ${QUICKSTART_URL.replace(/\/quickstart$/, '')}`,
      extraFile: 'opencode.json (opsional)',
      extraLanguage: 'json',
      extraCode: config,
    };
  };

  const getHermesSnippet = (os: OsKey, winShell: WindowsShell) => {
    const configJson = `{
  "provider": "openai",
  "base_url": "${BASE_URL}",
  "api_key": "mp-live-xxxxxxxxxxxxxxxxxxxx",
  "default_model": "${MODEL}"
}`;

    if (os === 'macos') {
      return {
        file: 'run-hermes-mac.sh',
        language: 'bash',
        menuPath: 'macOS Terminal (zsh / bash) → hermes',
        code: `export OPENAI_BASE_URL="${BASE_URL}"
export OPENAI_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

hermes --model ${MODEL}`,
        extraFile: '~/.hermes/config.json (opsional)',
        extraLanguage: 'json',
        extraCode: configJson,
      };
    }
    if (os === 'linux') {
      return {
        file: 'run-hermes-linux.sh',
        language: 'bash',
        menuPath: 'Linux Terminal (bash) → hermes',
        code: `export OPENAI_BASE_URL="${BASE_URL}"
export OPENAI_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

hermes --model ${MODEL}`,
        extraFile: '~/.hermes/config.json (opsional)',
        extraLanguage: 'json',
        extraCode: configJson,
      };
    }
    if (winShell === 'cmd') {
      return {
        file: 'run-hermes.cmd',
        language: 'cmd',
        menuPath: 'Command Prompt (CMD) → hermes',
        code: `set OPENAI_BASE_URL=${BASE_URL}
set OPENAI_API_KEY=mp-live-xxxxxxxxxxxxxxxxxxxx

hermes --model ${MODEL}`,
        extraFile: '%USERPROFILE%\\.hermes\\config.json (opsional)',
        extraLanguage: 'json',
        extraCode: configJson,
      };
    }
    return {
      file: 'run-hermes.ps1',
      language: 'powershell',
      menuPath: 'Windows PowerShell → hermes',
      code: `$env:OPENAI_BASE_URL = "${BASE_URL}"
$env:OPENAI_API_KEY  = "mp-live-xxxxxxxxxxxxxxxxxxxx"

hermes --model ${MODEL}`,
      extraFile: '$HOME\\.hermes\\config.json (opsional)',
      extraLanguage: 'json',
      extraCode: configJson,
    };
  };

  const getVsCodeSnippet = () => {
    const continueConfig = `{
  "models": [
${sampleModels.slice(0, 2).map((m) => `    {\n      "title": ${JSON.stringify(`Morphic - ${m.name}`)},\n      "provider": "openai",\n      "model": ${JSON.stringify(m.id)},\n      "apiBase": "${BASE_URL}",\n      "apiKey": "mp-live-xxxxxxxxxxxxxxxxxxxx"\n    }`).join(',\n')}
  ],
  "tabAutocompleteModel": {
    "title": "Morphic Autocomplete",
    "provider": "openai",
    "model": "${MODEL}",
    "apiBase": "${BASE_URL}",
    "apiKey": "mp-live-xxxxxxxxxxxxxxxxxxxx"
  }
}`;

    const clineConfig = `{
  "apiProvider": "openai",
  "openAiBaseUrl": "${BASE_URL}",
  "openAiApiKey": "mp-live-xxxxxxxxxxxxxxxxxxxx",
  "openAiModelId": "${MODEL}"
}`;

    return {
      menuPath: 'VS Code > Ekstensi Continue (~/.continue/config.json) atau Cline / Roo Code Settings',
      file: 'continue.config.json',
      language: 'json',
      code: continueConfig,
      extraFile: 'cline_settings.json (Cline / Roo)',
      extraLanguage: 'json',
      extraCode: clineConfig,
    };
  };

  const getAiderSnippet = (os: OsKey, winShell: WindowsShell) => {
    if (os === 'macos') {
      return {
        file: 'run-aider-mac.sh',
        language: 'bash',
        menuPath: 'macOS Terminal (zsh)',
        code: `export OPENAI_API_BASE="${BASE_URL}"
export OPENAI_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

aider --model openai/${MODEL}`,
      };
    }
    if (os === 'linux') {
      return {
        file: 'run-aider-linux.sh',
        language: 'bash',
        menuPath: 'Linux Terminal (bash)',
        code: `export OPENAI_API_BASE="${BASE_URL}"
export OPENAI_API_KEY="mp-live-xxxxxxxxxxxxxxxxxxxx"

aider --model openai/${MODEL}`,
      };
    }
    if (winShell === 'cmd') {
      return {
        file: 'run-aider.cmd',
        language: 'cmd',
        menuPath: 'Command Prompt (CMD)',
        code: `set OPENAI_API_BASE=${BASE_URL}
set OPENAI_API_KEY=mp-live-xxxxxxxxxxxxxxxxxxxx

aider --model openai/${MODEL}`,
      };
    }
    return {
      file: 'run-aider.ps1',
      language: 'powershell',
      menuPath: 'Windows PowerShell',
      code: `$env:OPENAI_API_BASE = "${BASE_URL}"
$env:OPENAI_API_KEY  = "mp-live-xxxxxxxxxxxxxxxxxxxx"

aider --model openai/${MODEL}`,
    };
  };

  const claudeSnippet = getClaudeCodeSnippet(selectedOs, selectedWinShell);
  const opencodeSnippet = getOpencodeSnippet(selectedOs, selectedWinShell);
  const hermesSnippet = getHermesSnippet(selectedOs, selectedWinShell);
  const vsCodeSnippet = getVsCodeSnippet();
  const aiderSnippet = getAiderSnippet(selectedOs, selectedWinShell);

  const ideConfigs: Record<IdeKey, IdeConfig> = {
    opencode: {
      name: 'opencode',
      title: 'opencode (Terminal AI Agent)',
      desc: 'Ganti mp-xxxx dengan API key Anda, paste perintah di terminal sesuai OS Anda, lalu jalankan opencode. Config lama otomatis di-backup. Windows: skrip native PowerShell tersedia langsung — tidak perlu WSL.',
      descEn: 'Replace mp-xxxx with your API key, paste the command into a terminal for your OS, then run opencode. Any existing config is backed up automatically. Windows: a native PowerShell script is available — no WSL required.',
      menuPath: opencodeSnippet.menuPath,
      file: opencodeSnippet.file,
      language: opencodeSnippet.language,
      code: opencodeSnippet.code,
      extraCode: opencodeSnippet.extraCode,
      extraFile: opencodeSnippet.extraFile,
      extraLanguage: opencodeSnippet.extraLanguage,
    },
    claudecode: {
      name: 'Claude Code CLI',
      title: 'Claude Code CLI (Terminal)',
      desc: 'Jalankan CLI Claude Code resmi di terminal dengan mengarahkan basis endpoint proxy ke Morphic.',
      descEn: 'Run the official Claude Code CLI in your terminal by routing base endpoints to Morphic.',
      menuPath: claudeSnippet.menuPath,
      file: claudeSnippet.file,
      language: claudeSnippet.language,
      code: claudeSnippet.code,
    },
    hermes: {
      name: 'Hermes Agent',
      title: 'Hermes Agent (Nous Research)',
      desc: 'Jalankan autonomous AI agent dari Nous Research di terminal dengan menghubungkannya ke Morphic Gateway.',
      descEn: 'Run the Nous Research autonomous AI agent in your terminal connected to the Morphic Gateway.',
      menuPath: hermesSnippet.menuPath,
      file: hermesSnippet.file,
      language: hermesSnippet.language,
      code: hermesSnippet.code,
      extraCode: hermesSnippet.extraCode,
      extraFile: hermesSnippet.extraFile,
      extraLanguage: hermesSnippet.extraLanguage,
    },
    vscode: {
      name: 'VS Code',
      title: 'Visual Studio Code (Continue & Cline)',
      desc: 'Konfigurasi ekstensi coding agent terpopuler di VS Code: Continue.dev untuk tab autocomplete & chat, atau Cline / Roo Code untuk autonomous task.',
      descEn: 'Configure popular coding agent extensions in VS Code: Continue.dev for tab autocomplete & chat, or Cline / Roo Code for autonomous coding tasks.',
      menuPath: vsCodeSnippet.menuPath,
      file: vsCodeSnippet.file,
      language: vsCodeSnippet.language,
      code: vsCodeSnippet.code,
      extraCode: vsCodeSnippet.extraCode,
      extraFile: vsCodeSnippet.extraFile,
      extraLanguage: vsCodeSnippet.extraLanguage,
    },
    cursor: {
      name: 'Cursor',
      title: 'Cursor IDE (Composer & Inline)',
      desc: 'Gunakan seluruh model AI langsung di Cursor Composer & Inline Edit melalui protokol resmi OpenAI API.',
      descEn: 'Use all AI models directly in Cursor Composer & Inline Edit via the official OpenAI API protocol.',
      menuPath:
        selectedOs === 'macos'
          ? 'Settings (Cmd+Shift+J) > Models > OpenAI API'
          : 'Settings (Ctrl+Shift+J) > Models > OpenAI API',
      file: 'cursor.settings.json',
      language: 'json',
      code: `// Cursor Settings > Models > OpenAI API:
Base URL: ${BASE_URL}
API Key:  mp-live-xxxxxxxxxxxxxxxxxxxx

// Model IDs untuk ditambahkan (+ Add Model):
${sampleModels.map((m) => `- ${m.id}${m.contextLength ? `    (konteks ${formatContext(m.contextLength)})` : ''}`).join('\n')}`,
    },
    windsurf: {
      name: 'Windsurf',
      title: 'Windsurf (Codeium Cascade)',
      desc: 'Jalankan fitur Cascade AI pada Windsurf dengan menghubungkan custom model provider OpenAI.',
      descEn: 'Run Cascade AI features in Windsurf by connecting a custom OpenAI provider.',
      menuPath: 'Windsurf Settings > AI Providers > Custom OpenAI-Compatible Provider',
      file: 'windsurf_config.json',
      language: 'json',
      code: `{
  "provider": "openai-compatible",
  "endpoint": "${BASE_URL}",
  "apiKey": "mp-live-xxxxxxxxxxxxxxxxxxxx",
  "defaultModel": "${MODEL}"
}`,
    },
    aider: {
      name: 'Aider',
      title: 'Aider (Command-line Pair Programming)',
      desc: 'Pair programming di command line dengan Aider menggunakan satu baris perintah terminal.',
      descEn: 'Pair program in the command line with Aider using a single terminal command.',
      menuPath: aiderSnippet.menuPath,
      file: aiderSnippet.file,
      language: aiderSnippet.language,
      code: aiderSnippet.code,
    },
  };

  const getQuickstartSnippet = (os: OsKey, winShell: WindowsShell) => {
    if (os === 'macos') {
      return {
        filename: 'curl_quickstart.sh',
        language: 'bash',
        code: `curl ${CHAT_URL} \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [
      { "role": "system", "content": "You are an expert developer." },
      { "role": "user", "content": "Hello Morphic Gateway!" }
    ],
    "temperature": 0.2
  }'`,
      };
    }
    if (os === 'linux') {
      return {
        filename: 'curl_quickstart.sh',
        language: 'bash',
        code: `curl ${CHAT_URL} \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [
      { "role": "system", "content": "You are an expert developer." },
      { "role": "user", "content": "Hello Morphic Gateway!" }
    ],
    "temperature": 0.2
  }'`,
      };
    }
    if (winShell === 'cmd') {
      return {
        filename: 'quickstart.cmd',
        language: 'cmd',
        code: `curl.exe ${CHAT_URL} ^
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" ^
  -H "Content-Type: application/json" ^
  -d "{\\"model\\":\\"${MODEL}\\",\\"messages\\":[{\\"role\\":\\"system\\",\\"content\\":\\"You are an expert developer.\\"},{\\"role\\":\\"user\\",\\"content\\":\\"Hello Morphic Gateway!\\"}],\\"temperature\\":0.2}"`,
      };
    }
    return {
      filename: 'quickstart.ps1',
      language: 'powershell',
      code: `# Opsi 1: Menggunakan curl.exe bawaan Windows (PowerShell)
curl.exe ${CHAT_URL} \`
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \`
  -H "Content-Type: application/json" \`
  -d '{"model":"${MODEL}","messages":[{"role":"system","content":"You are an expert developer."},{"role":"user","content":"Hello Morphic Gateway!"}],"temperature":0.2}'

# Opsi 2: Menggunakan cmdlet native PowerShell (Invoke-RestMethod)
$headers = @{
  "Authorization" = "Bearer mp-live-xxxxxxxxxxxxxxxxxxxx"
  "Content-Type"  = "application/json"
}
$body = @{
  model = "${MODEL}"
  messages = @(
    @{ role = "system"; content = "You are an expert developer." }
    @{ role = "user"; content = "Hello Morphic Gateway!" }
  )
  temperature = 0.2
} | ConvertTo-Json -Depth 5

Invoke-RestMethod -Uri "${CHAT_URL}" -Method Post -Headers $headers -Body $body`,
    };
  };

  const getCurlSdkSnippet = (os: OsKey, winShell: WindowsShell) => {
    if (os === 'macos' || os === 'linux') {
      return {
        filename: 'curl_example.sh',
        language: 'bash',
        code: `# 1. Chat Completion Standar (JSON):
curl ${CHAT_URL} \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [
      { "role": "user", "content": "Halo Morphic! Buatkan fungsi validasi email." }
    ],
    "temperature": 0.5,
    "max_tokens": 512
  }'

# 2. Server-Sent Events (SSE Streaming):
curl ${CHAT_URL} \\
  -N \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [{ "role": "user", "content": "Hitung 1 sampai 5 perlahan." }],
    "stream": true
  }'`,
      };
    }
    if (winShell === 'cmd') {
      return {
        filename: 'curl_example.cmd',
        language: 'cmd',
        code: `REM 1. Chat Completion Standar (curl.exe di Command Prompt):
curl.exe ${CHAT_URL} ^
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" ^
  -H "Content-Type: application/json" ^
  -d "{\\"model\\":\\"${MODEL}\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Halo Morphic! Buatkan fungsi validasi email.\\"}],\\"temperature\\":0.5,\\"max_tokens\\":512}"

REM 2. Server-Sent Events (SSE Streaming via curl.exe):
curl.exe ${CHAT_URL} -N ^
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" ^
  -H "Content-Type: application/json" ^
  -d "{\\"model\\":\\"${MODEL}\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Hitung 1 sampai 5 perlahan.\\"}],\\"stream\\":true}"`,
      };
    }
    return {
      filename: 'curl_example.ps1',
      language: 'powershell',
      code: `# 1. Chat Completion Standar (curl.exe bawaan Windows PowerShell):
curl.exe ${CHAT_URL} \`
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \`
  -H "Content-Type: application/json" \`
  -d '{"model":"${MODEL}","messages":[{"role":"user","content":"Halo Morphic! Buatkan fungsi validasi email."}],"temperature":0.5,"max_tokens":512}'

# 2. Server-Sent Events (SSE Streaming via curl.exe):
curl.exe ${CHAT_URL} -N \`
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \`
  -H "Content-Type: application/json" \`
  -d '{"model":"${MODEL}","messages":[{"role":"user","content":"Hitung 1 sampai 5 perlahan."}],"stream":true}'`,
    };
  };

  const quickstartSnippet = getQuickstartSnippet(selectedOs, selectedWinShell);
  const curlSdkSnippet = getCurlSdkSnippet(selectedOs, selectedWinShell);

  const tsCode = `import OpenAI from "openai";

// Inisialisasi client resmi OpenAI mengarah ke Morphic Gateway
const client = new OpenAI({
  baseURL: "${BASE_URL}",
  apiKey: process.env.MORPHIC_API_KEY || "mp-live-xxxxxxxxxxxxxxxxxxxx",
});

async function main() {
  // 1. Chat Completion Standar
  const completion = await client.chat.completions.create({
    model: "${MODEL}",
    messages: [
      { role: "system", content: "You are an expert TypeScript engineer." },
      { role: "user", content: "Buatkan helper debounce typed di TypeScript." },
    ],
    temperature: 0.2,
  });

  console.log(completion.choices[0].message.content);

  // 2. Real-time Streaming (SSE)
  const stream = await client.chat.completions.create({
    model: "${MODEL}",
    messages: [{ role: "user", content: "Jelaskan arsitektur micro-frontend." }],
    stream: true,
  });

  for await (const chunk of stream) {
    process.stdout.write(chunk.choices[0]?.delta?.content || "");
  }
}

main().catch(console.error);`;

  const pythonCode = `import os
from openai import OpenAI

# Inisialisasi OpenAI SDK resmi dengan endpoint Morphic Gateway
client = OpenAI(
    base_url="${BASE_URL}",
    api_key=os.environ.get("MORPHIC_API_KEY", "mp-live-xxxxxxxxxxxxxxxxxxxx"),
)

# 1. Non-streaming completion
response = client.chat.completions.create(
    model="${MODEL}",
    messages=[
        {"role": "system", "content": "You are a backend architect."},
        {"role": "user", "content": "Tuliskan implementasi caching Redis di Python."},
    ],
    temperature=0.3,
)

print(response.choices[0].message.content)

# 2. Real-time Streaming (SSE)
stream = client.chat.completions.create(
    model="${MODEL_2}",
    messages=[{"role": "user", "content": "Optimasi query PostgreSQL berikut..."}],
    stream=True,
)

for chunk in stream:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
`;

  const curlCode = `# 1. Chat Completion Standar (JSON):
curl ${CHAT_URL} \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [
      { "role": "user", "content": "Halo Morphic! Buatkan fungsi validasi email." }
    ],
    "temperature": 0.5,
    "max_tokens": 512
  }'

# 2. Server-Sent Events (SSE Streaming):
curl ${CHAT_URL} \\
  -N \\
  -H "Authorization: Bearer mp-live-xxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${MODEL}",
    "messages": [{ "role": "user", "content": "Hitung 1 sampai 5 perlahan." }],
    "stream": true
  }'`;

  interface SidebarSubItem {
    id: string;
    label: string;
    href: string;
    key?: string;
    onClick?: () => void;
  }

  interface SidebarItem {
    id: string;
    sectionId?: string;
    label: string;
    href: string;
    isMono?: boolean;
    key?: string;
    onClick?: () => void;
  }

  interface SidebarGroup {
    title: string;
    items: SidebarItem[];
  }

  const navGroups: SidebarGroup[] = [
    {
      title: isId ? 'Memulai' : 'Getting Started',
      items: [
        {
          id: 'overview',
          label: isId ? 'Arsitektur Gateway' : 'Gateway Architecture',
          href: '#overview',
        },
        {
          id: 'quickstart',
          label: isId ? 'Mulai Cepat (< 30s)' : 'Quickstart (< 30s)',
          href: '#quickstart',
        },
        {
          id: 'base-url',
          label: isId ? 'Base URL & Kredensial' : 'Base URL & Auth',
          href: '#base-url',
        },
      ],
    },
    {
      title: isId ? 'Integrasi Editor & Agent' : 'IDE & Coding Agents',
      items: [
        {
          id: 'ide-opencode',
          sectionId: 'ide-setup',
          key: 'opencode',
          label: 'opencode CLI',
          href: '#ide-setup',
          onClick: () => setActiveIde('opencode'),
        },
        {
          id: 'ide-claudecode',
          sectionId: 'ide-setup',
          key: 'claudecode',
          label: 'Claude Code CLI',
          href: '#ide-setup',
          onClick: () => setActiveIde('claudecode'),
        },
        {
          id: 'ide-hermes',
          sectionId: 'ide-setup',
          key: 'hermes',
          label: 'Hermes Agent',
          href: '#ide-setup',
          onClick: () => setActiveIde('hermes'),
        },
        {
          id: 'ide-vscode',
          sectionId: 'ide-setup',
          key: 'vscode',
          label: 'VS Code (Continue & Cline)',
          href: '#ide-setup',
          onClick: () => setActiveIde('vscode'),
        },
        {
          id: 'ide-cursor',
          sectionId: 'ide-setup',
          key: 'cursor',
          label: 'Cursor IDE',
          href: '#ide-setup',
          onClick: () => setActiveIde('cursor'),
        },
        {
          id: 'ide-windsurf',
          sectionId: 'ide-setup',
          key: 'windsurf',
          label: 'Windsurf Cascade',
          href: '#ide-setup',
          onClick: () => setActiveIde('windsurf'),
        },
        {
          id: 'ide-aider',
          sectionId: 'ide-setup',
          key: 'aider',
          label: 'Aider CLI',
          href: '#ide-setup',
          onClick: () => setActiveIde('aider'),
        },
      ],
    },
    {
      title: isId ? 'SDK & Kode Bahasa' : 'Libraries & SDKs',
      items: [
        {
          id: 'sdk-ts',
          sectionId: 'sdk-integration',
          key: 'ts',
          label: 'TypeScript / Node.js',
          href: '#sdk-integration',
          onClick: () => setActiveSdk('ts'),
        },
        {
          id: 'sdk-python',
          sectionId: 'sdk-integration',
          key: 'python',
          label: 'Python (openai)',
          href: '#sdk-integration',
          onClick: () => setActiveSdk('python'),
        },
        {
          id: 'sdk-curl',
          sectionId: 'sdk-integration',
          key: 'curl',
          label: 'cURL / Raw HTTP',
          href: '#sdk-integration',
          onClick: () => setActiveSdk('curl'),
        },
      ],
    },
    {
      title: isId ? 'Referensi API' : 'API Reference',
      items: [
        {
          id: 'endpoint-chat',
          label: 'POST /v1/chat/completions',
          href: '#endpoint-chat',
          isMono: true,
        },
        {
          id: 'endpoint-models',
          label: 'GET /v1/models',
          href: '#endpoint-models',
          isMono: true,
        },
        {
          id: 'model-ids',
          label: isId ? 'Katalog Model ID' : 'Model IDs Catalog',
          href: '#model-ids',
        },
      ],
    },
    {
      title: isId ? 'Keandalan & Error' : 'Reliability & Errors',
      items: [
        {
          id: 'error-codes',
          label: isId ? 'Daftar Kode Error' : 'HTTP Error Codes',
          href: '#error-codes',
        },
        {
          id: 'security',
          label: isId ? 'Praktik Keamanan' : 'Security Best Practices',
          href: '#security',
        },
      ],
    },
  ];

  const sidebarNav = (
    <nav className="space-y-6 text-xs select-none">
      {navGroups.map((group) => (
        <div key={group.title} className="space-y-1.5">
          <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-neutral-500 px-3">
            {group.title}
          </div>

          <div className="space-y-0.5">
            {group.items.map((item) => {
              const isActive =
                item.sectionId === 'ide-setup'
                  ? activeSection === 'ide-setup' && activeIde === item.key
                  : item.sectionId === 'sdk-integration'
                  ? activeSection === 'sdk-integration' && activeSdk === item.key
                  : activeSection === item.id;

              return (
                <div key={item.id} className="relative">
                  <a
                    href={item.href}
                    onClick={() => {
                      if (item.onClick) item.onClick();
                      setMobileSidebarOpen(false);
                    }}
                    className={`relative flex items-center justify-between px-3 py-1.5 rounded-lg transition-colors ${
                      item.isMono ? 'font-mono text-[11px]' : 'text-xs'
                    } ${
                      isActive
                        ? 'font-bold text-neutral-950'
                        : 'text-neutral-500 hover:text-neutral-900 hover:bg-neutral-50 font-medium'
                    }`}
                  >
                    {isActive && (
                      <motion.div
                        layoutId="sidebarActiveHighlight"
                        className="absolute inset-0 bg-neutral-100 rounded-lg -z-10 shadow-2xs border border-neutral-200/80"
                        transition={{ type: 'spring', stiffness: 400, damping: 35 }}
                      />
                    )}
                    <span className="truncate">{item.label}</span>
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );

  const ctx: DocsCtx = {
    MODEL,
    MODEL_2,
    activeIde,
    activeSdk,
    copiedBaseUrl,
    copyBaseUrl,
    curlSdkSnippet,
    ideConfigs,
    isId,
    makerNames,
    models,
    pythonCode,
    quickstartSnippet,
    sampleModels,
    selectedOs,
    selectedWinShell,
    session,
    setActiveIde,
    setActiveSdk,
    setSelectedOs,
    setSelectedWinShell,
    tsCode,
  };

  return (
    <div className="w-full bg-[#fafafa] text-neutral-900 pt-28 sm:pt-32 pb-24">
      {/* Main 2-Column Documentation Canvas (Industry Standard max-w-7xl) */}
      <div className="max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 flex items-start">
        <aside className="hidden lg:block w-64 xl:w-72 shrink-0 sticky top-28 sm:top-32 self-start max-h-[calc(100vh-8.5rem)] overflow-y-auto py-2 pr-6 border-r border-neutral-200/80 [scrollbar-width:thin]">
          {sidebarNav}
        </aside>

        {/* Mobile Floating Drawer Button (High contrast white pill that never blends into dark code blocks) */}
        <button
          type="button"
          onClick={() => setMobileSidebarOpen(true)}
          className="lg:hidden fixed bottom-6 left-6 z-40 px-3.5 py-2.5 rounded-full bg-white text-neutral-950 border-2 border-neutral-300 shadow-2xl hover:bg-neutral-50 hover:border-neutral-400 ring-2 ring-black/5 transition flex items-center gap-2 text-xs font-bold cursor-pointer"
          aria-label="Open Documentation Table of Contents"
        >
          <Menu className="h-4 w-4" />
          <span>{isId ? 'Daftar Isi Dokumen' : 'Documentation Menu'}</span>
        </button>

        {/* Mobile Drawer */}
        {mobileSidebarOpen && (
          <div className="lg:hidden fixed inset-0 z-50">
            <div
              className="absolute inset-0 bg-black/40 backdrop-blur-xs"
              onClick={() => setMobileSidebarOpen(false)}
            />
            <div className="absolute top-0 left-0 h-full w-72 bg-white border-r border-neutral-200 p-6 shadow-2xl overflow-y-auto z-10 animate-in slide-in-from-left duration-200">
              <div className="flex items-center justify-between pb-4 mb-4 border-b border-neutral-100">
                <span className="font-heading font-bold text-sm text-neutral-950">
                  {isId ? 'Daftar Isi Dokumen' : 'Documentation'}
                </span>
                <button
                  type="button"
                  onClick={() => setMobileSidebarOpen(false)}
                  className="p-1.5 rounded-lg text-neutral-500 hover:text-neutral-950 hover:bg-neutral-100 transition cursor-pointer"
                  aria-label="Close Documentation Menu"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {sidebarNav}
            </div>
          </div>
        )}

        {/* RIGHT: Clean Editorial Reading Column (Only this area scrolls!) */}
        <div className="flex-1 min-w-0 max-w-4xl py-2 lg:py-2 px-0 lg:px-12 space-y-16">
          {/* Header & Quick Endpoint Callout */}
          <div className="space-y-4 pb-4 border-b border-neutral-100">
            <div className="flex items-center gap-2 text-xs text-neutral-500 font-mono">
              <Link href="/" className="hover:text-neutral-900 transition">Morphic</Link>
              <span>/</span>
              <span className="text-neutral-900 font-semibold">{isId ? 'Dokumentasi Gateway' : 'Gateway Docs'}</span>
            </div>

            <div className="space-y-2">
              <h1 className="text-3xl sm:text-4xl font-heading font-extrabold text-neutral-950 tracking-tight">
                {isId ? 'Dokumentasi & Integrasi Morphic Gateway' : 'Morphic AI Gateway Documentation'}
              </h1>
              <p className="text-sm sm:text-base text-neutral-600 leading-relaxed max-w-3xl">
                {isId
                  ? `Morphic AI Gateway adalah reverse proxy cerdas berkecepatan tinggi yang kompatibel 100% dengan OpenAI wire protocol. Gunakan satu Base URL dan satu API Key untuk mengakses ${makerNames.length ? `model dari ${makerNames.join(', ')}` : 'berbagai model AI'} tanpa berlangganan kartu kredit internasional terpisah.`
                  : `Morphic AI Gateway is a high-speed intelligent reverse-proxy 100% compliant with the OpenAI wire protocol. Use a single Base URL and API Key to access ${makerNames.length ? `models from ${makerNames.join(', ')}` : 'many AI models'} without separate international subscriptions.`}
              </p>
            </div>

            {/* Quick Monospace Base URL Callout in Header */}
            <div className="pt-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-neutral-50 border border-neutral-200/90 text-xs">
                <div className="flex items-center gap-2.5 truncate font-mono">
                  <span className="text-[10px] font-bold text-neutral-500 uppercase tracking-wider shrink-0">
                    CANONICAL BASE URL
                  </span>
                  <span className="text-neutral-950 font-bold select-all truncate">
                    {BASE_URL}
                  </span>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={copyBaseUrl}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-neutral-200 hover:bg-neutral-100 text-neutral-800 text-xs font-semibold transition cursor-pointer shadow-2xs"
                  >
                    {copiedBaseUrl ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                        <span className="text-emerald-700">{isId ? 'Tersalin' : 'Copied'}</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5 text-neutral-500" />
                        <span>{isId ? 'Salin URL' : 'Copy URL'}</span>
                      </>
                    )}
                  </button>

                  <Link
                    href={session ? '/dashboard/keys' : '/login'}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-neutral-950 hover:bg-neutral-800 text-white text-xs font-bold transition cursor-pointer shadow-2xs"
                  >
                    <KeyRound className="h-3 w-3" />
                    <span>{session ? (isId ? 'Kunci API' : 'API Keys') : (isId ? 'Dapatkan Kunci' : 'Get Key')}</span>
                  </Link>
                </div>
              </div>
            </div>
          </div>

          {/* SECTION 1: ARCHITECTURE */}
          <OverviewSection ctx={ctx} />

          {/* SECTION 2: QUICKSTART */}
          <QuickstartSection ctx={ctx} />

          {/* SECTION 3: BASE URL & AUTH */}
          <BaseUrlSection ctx={ctx} />

          {/* SECTION 4: IDE SETUP */}
          <IdeSetupSection ctx={ctx} />

          {/* SECTION 4: SDKS */}
          <SdkIntegrationSection ctx={ctx} />

          {/* SECTION 5: API REFERENCE */}
          <EndpointChatSection ctx={ctx} />

          {/* SECTION 6: MODEL IDS CATALOG */}
          <ModelIdsSection ctx={ctx} />

          {/* SECTION 7: ERROR CODES */}
          <ErrorCodesSection ctx={ctx} />

          {/* SECTION 8: BEST PRACTICES */}
          <SecuritySection ctx={ctx} />
        </div>
      </div>
    </div>
  );
}
