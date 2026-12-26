'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { id } from './locales/id';
import { en } from './locales/en';
import type { Locale, TranslationDictionary } from './types';

export * from './types';
export { id } from './locales/id';
export { en } from './locales/en';

export const TRANSLATIONS: Record<Locale, TranslationDictionary> = {
  id,
  en,
};

interface LanguageContextType {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TranslationDictionary;
}

const LanguageContext = createContext<LanguageContextType>({
  locale: 'en',
  setLocale: () => {},
  t: TRANSLATIONS.en,
});

export function LanguageProvider({
  children,
  initialLocale = 'en',
}: {
  children: React.ReactNode;
  initialLocale?: Locale;
}) {
  const router = useRouter();
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('morphic_lang') as Locale | null;
      if (saved === 'id' || saved === 'en') {
        if (saved !== initialLocale) {
          // eslint-disable-next-line react-hooks/set-state-in-effect
          setLocaleState(saved);
        }
        document.cookie = `morphic_lang=${saved}; path=/; max-age=31536000; SameSite=Lax`;
      }
      // No saved choice: stay on initialLocale (English). Only the language toggle saves one.
      // Key renamed from morphic_locale, which was filled by geo auto-detection, not by the visitor.
    } catch {
      // LocalStorage unavailable
    }
  }, [initialLocale]);

  const setLocale = useCallback(
    (newLocale: Locale) => {
      setLocaleState(newLocale);
      try {
        localStorage.setItem('morphic_lang', newLocale);
        document.cookie = `morphic_lang=${newLocale}; path=/; max-age=31536000; SameSite=Lax`;
      } catch {
        // LocalStorage unavailable
      }
      // Refresh Server Components that read morphic_lang via getServerTranslation().
      router.refresh();
    },
    [router],
  );

  const t = TRANSLATIONS[locale] || TRANSLATIONS.en;

  const value = useMemo(
    () => ({ locale, setLocale, t }),
    [locale, setLocale, t],
  );

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useTranslation() {
  return useContext(LanguageContext);
}
