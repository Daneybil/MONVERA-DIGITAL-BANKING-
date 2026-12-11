import React, { useState, useEffect, useRef, useMemo, useLayoutEffect } from 'react';
import {
  SUPPORTED_LANGUAGES,
  POPULAR_LANGUAGE_CODES,
  SupportedLanguage,
  getCurrentLanguage,
  getSupportedLanguage,
  setLanguage,
  LANGUAGE_CHANGE_EVENT,
} from '../../services/translationService';
import { Globe, Check, ChevronDown, Search, X } from 'lucide-react';

interface LanguageSelectorProps {
  variant?: 'light' | 'dark' | 'header';
  className?: string;
  showLabel?: boolean;
}

const normalizeSearchText = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'l')
    .replace(/ø/g, 'o')
    .replace(/Ø/g, 'o')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .replace(/æ/g, 'ae')
    .replace(/Æ/g, 'ae')
    .replace(/œ/g, 'oe')
    .replace(/Œ/g, 'oe')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .trim();

export const LanguageSelector: React.FC<LanguageSelectorProps> = ({
  variant = 'light',
  className = '',
  showLabel = true,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [currentCode, setCurrentCode] = useState<string>(() => getCurrentLanguage());
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [openUpward, setOpenUpward] = useState(false);
  const [alignStart, setAlignStart] = useState(false);

  const dropdownRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Sync with language changes across the app
  useEffect(() => {
    const handleLanguageChange = (e: Event) => {
      const customEvent = e as CustomEvent<{ lang: string }>;
      if (customEvent.detail?.lang) {
        setCurrentCode(customEvent.detail.lang);
      }
    };

    window.addEventListener(LANGUAGE_CHANGE_EVENT, handleLanguageChange);
    return () => {
      window.removeEventListener(LANGUAGE_CHANGE_EVENT, handleLanguageChange);
    };
  }, []);

  // Close on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  // Close on ESC
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        setIsOpen(false);
        buttonRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  // Compute safe viewport placement when opening & focus search input without page jump
  useLayoutEffect(() => {
    if (!isOpen) {
      setSearchQuery('');
      setHighlightedIndex(-1);
      return;
    }

    if (buttonRef.current && typeof window !== 'undefined') {
      const rect = buttonRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      setOpenUpward(spaceBelow < 360 && spaceAbove > spaceBelow);

      const isRtlDoc = document.documentElement.dir === 'rtl';
      if (isRtlDoc) {
        setAlignStart(rect.right < 260 && window.innerWidth - rect.left > 260);
      } else {
        setAlignStart(rect.left < 260 && window.innerWidth - rect.left > 260 && rect.right < 280);
      }
    }

    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus({ preventScroll: true });
    }, 10);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  const activeLang =
    getSupportedLanguage(currentCode) ||
    SUPPORTED_LANGUAGES.find((l) => l.code === currentCode) ||
    SUPPORTED_LANGUAGES[0];

  const popularLanguages = useMemo(() => {
    const byCode = new Map(SUPPORTED_LANGUAGES.map((l) => [l.code, l]));
    return POPULAR_LANGUAGE_CODES.map((code) => byCode.get(code)).filter(
      (l): l is SupportedLanguage => Boolean(l)
    );
  }, []);

  const alphabeticalLanguages = useMemo(
    () =>
      [...SUPPORTED_LANGUAGES].sort((a, b) =>
        a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
      ),
    []
  );

  const normalizedQuery = useMemo(() => normalizeSearchText(searchQuery), [searchQuery]);

  const filteredLanguages = useMemo(() => {
    if (!normalizedQuery) return alphabeticalLanguages;

    const scored: Array<{ lang: SupportedLanguage; score: number }> = [];
    for (const lang of SUPPORTED_LANGUAGES) {
      const normName = normalizeSearchText(lang.name);
      const normNative = normalizeSearchText(lang.nativeName);
      const normCode = normalizeSearchText(lang.code);
      const normAliases = (lang.aliases || []).map(normalizeSearchText);

      let score = 0;
      if (normCode === normalizedQuery || normAliases.includes(normalizedQuery)) {
        score = 100;
      } else if (normName === normalizedQuery || normNative === normalizedQuery) {
        score = 95;
      } else if (
        normCode.startsWith(normalizedQuery) ||
        normAliases.some((a) => a.startsWith(normalizedQuery))
      ) {
        score = 85;
      } else if (normName.startsWith(normalizedQuery) || normNative.startsWith(normalizedQuery)) {
        score = 75;
      } else if (
        normName.includes(normalizedQuery) ||
        normNative.includes(normalizedQuery) ||
        normCode.includes(normalizedQuery) ||
        normAliases.some((a) => a.includes(normalizedQuery))
      ) {
        score = 50;
      }

      if (score > 0) {
        scored.push({ lang, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.lang.name.localeCompare(b.lang.name, 'en', { sensitivity: 'base' });
    });

    return scored.map((item) => item.lang);
  }, [normalizedQuery, alphabeticalLanguages]);

  const navList = useMemo(() => {
    if (normalizedQuery) return filteredLanguages;
    return [...popularLanguages, ...alphabeticalLanguages];
  }, [normalizedQuery, filteredLanguages, popularLanguages, alphabeticalLanguages]);

  const handleSelect = (lang: SupportedLanguage) => {
    setLanguage(lang.code);
    setCurrentCode(lang.code);
    setIsOpen(false);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (navList.length === 0) return;
      setHighlightedIndex((prev) => (prev + 1) % navList.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (navList.length === 0) return;
      setHighlightedIndex((prev) => (prev <= 0 ? navList.length - 1 : prev - 1));
    } else if (e.key === 'Enter') {
      if (highlightedIndex >= 0 && highlightedIndex < navList.length) {
        e.preventDefault();
        handleSelect(navList[highlightedIndex]);
      } else if (normalizedQuery && filteredLanguages.length > 0) {
        e.preventDefault();
        handleSelect(filteredLanguages[0]);
      }
    }
  };

  // Button styling variants
  let buttonClasses = '';
  let codeTextClasses = '';
  if (variant === 'dark') {
    buttonClasses =
      'bg-slate-800/90 hover:bg-slate-700 text-slate-100 border-slate-700/80 shadow-xs hover:border-slate-600';
    codeTextClasses = 'text-slate-100';
  } else if (variant === 'header') {
    buttonClasses =
      'bg-slate-100 hover:bg-slate-200/80 text-slate-800 border-slate-300/80 shadow-2xs hover:border-slate-400';
    codeTextClasses = 'text-slate-900';
  } else {
    // default light
    buttonClasses =
      'bg-slate-100/90 hover:bg-slate-200 text-slate-800 border-slate-300/80 shadow-2xs hover:border-slate-400';
    codeTextClasses = 'text-slate-900';
  }

  const renderLanguageRow = (
    lang: SupportedLanguage,
    rowIndex: number,
    idPrefix: 'lang-opt' | 'lang-pop'
  ) => {
    const isSelected = lang.code === activeLang.code;
    const isHighlighted = rowIndex === highlightedIndex;
    return (
      <button
        key={`${idPrefix}-${lang.code}`}
        type="button"
        id={`${idPrefix}-${lang.code}`}
        onClick={() => handleSelect(lang)}
        onMouseEnter={() => setHighlightedIndex(rowIndex)}
        className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl text-xs font-medium transition-colors cursor-pointer text-left ${
          isSelected
            ? 'bg-emerald-50 text-emerald-950 font-bold border border-emerald-200/80 shadow-2xs'
            : isHighlighted
              ? 'bg-slate-100 text-slate-950'
              : 'hover:bg-slate-50 text-slate-800'
        }`}
        role="menuitem"
        aria-current={isSelected ? 'true' : undefined}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-base leading-none shrink-0" role="img" aria-label={lang.name}>
            {lang.flag}
          </span>
          <div className="flex flex-col min-w-0">
            <span className="font-extrabold text-slate-900 leading-tight truncate">
              {lang.nativeName}
            </span>
            <span className="text-[10px] text-slate-600 leading-tight truncate">
              {lang.name}{' '}
              <span className="font-mono text-slate-400">({lang.code})</span>
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {lang.code === 'tr' && (
            <span className="text-[9px] font-mono font-bold text-amber-700 bg-amber-50 px-1 py-0.5 rounded border border-amber-200">
              TR
            </span>
          )}
          {lang.dir === 'rtl' && (
            <span className="text-[9px] font-mono font-bold text-sky-700 bg-sky-50 px-1 py-0.5 rounded border border-sky-200">
              RTL
            </span>
          )}
          {isSelected && <Check className="w-4 h-4 text-emerald-600 stroke-[2.5]" />}
        </div>
      </button>
    );
  };

  return (
    <div
      ref={dropdownRef}
      className={`relative inline-block text-left notranslate ${className}`}
      translate="no"
    >
      {/* Trigger Button */}
      <button
        ref={buttonRef}
        type="button"
        id="language-selector-btn"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
        aria-haspopup="true"
        aria-label={`Select Language (Current: ${activeLang.name})`}
        title={`${activeLang.nativeName} (${activeLang.name})`}
        className={`inline-flex items-center gap-1 sm:gap-1.5 ${
          showLabel ? 'px-2.5 py-2 sm:px-3.5 sm:py-2.5' : 'px-2 py-1.5 sm:px-2.5 sm:py-2'
        } rounded-xl text-xs font-bold border transition-all cursor-pointer ${buttonClasses}`}
      >
        <span className="text-sm leading-none" role="img" aria-label={activeLang.name}>
          {activeLang.flag}
        </span>
        {showLabel && (
          <span
            className={`font-extrabold uppercase tracking-wider text-[11px] sm:text-xs ${codeTextClasses}`}
          >
            {activeLang.code.toUpperCase()}
          </span>
        )}
        <ChevronDown
          className={`w-3.5 h-3.5 ${
            variant === 'dark' ? 'text-slate-300' : 'text-slate-500'
          } transition-transform duration-200 ${isOpen ? 'rotate-180' : ''}`}
        />
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <div
          id="language-dropdown-menu"
          className={`absolute ${alignStart ? 'start-0' : 'end-0'} ${
            openUpward ? 'bottom-full mb-2' : 'mt-2'
          } w-72 sm:w-80 max-w-[calc(100vw-20px)] rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-150 focus:outline-none flex flex-col max-h-[min(28rem,75vh)]`}
          role="menu"
          aria-orientation="vertical"
        >
          {/* Header */}
          <div className="px-3.5 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-white shrink-0">
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-600 font-bold flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>Select Language</span>
            </span>
            <span className="text-[10px] font-mono text-emerald-700 font-bold bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200/70 shrink-0">
              {SUPPORTED_LANGUAGES.length} Global
            </span>
          </div>

          {/* Search Input */}
          <div className="p-2.5 bg-slate-50/90 border-b border-slate-200/80 shrink-0">
            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute start-3 pointer-events-none" />
              <input
                ref={searchInputRef}
                id="language-search-input"
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setHighlightedIndex(0);
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search Romanian, Română, ro..."
                aria-label="Search languages by English name, native name, or code"
                className="w-full ps-8 pe-8 py-2 text-xs font-medium text-slate-900 bg-white rounded-xl border border-slate-300 focus:outline-hidden focus:border-emerald-600 focus:ring-2 focus:ring-emerald-500/15 placeholder:text-slate-400"
              />
              {searchQuery && (
                <button
                  type="button"
                  id="language-search-clear-btn"
                  onClick={() => {
                    setSearchQuery('');
                    setHighlightedIndex(-1);
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear language search"
                  className="absolute end-2 p-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Active Language Summary */}
            <div className="mt-1.5 px-1 flex items-center justify-between text-[10px] text-slate-600">
              <span className="truncate">
                Current:{' '}
                <strong className="text-slate-900">
                  {activeLang.flag} {activeLang.nativeName}
                </strong>{' '}
                <span className="font-mono text-slate-500">({activeLang.code})</span>
              </span>
              {normalizedQuery && (
                <span className="font-mono text-emerald-700 font-bold shrink-0 ms-2">
                  {filteredLanguages.length} found
                </span>
              )}
            </div>
          </div>

          {/* Languages List */}
          <div className="p-1.5 overflow-y-auto space-y-1 flex-1 min-h-0">
            {normalizedQuery ? (
              filteredLanguages.length === 0 ? (
                <div
                  id="language-search-empty"
                  className="px-4 py-6 text-center space-y-2"
                >
                  <p className="text-xs font-semibold text-slate-600">
                    No matching language found for &ldquo;{searchQuery.trim()}&rdquo;.
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Try searching by English name (e.g. Romanian), native name (e.g. Română), or code (e.g. ro).
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setHighlightedIndex(-1);
                      searchInputRef.current?.focus();
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold transition-colors cursor-pointer"
                  >
                    Clear Search
                  </button>
                </div>
              ) : (
                filteredLanguages.map((lang, idx) => renderLanguageRow(lang, idx, 'lang-opt'))
              )
            ) : (
              <>
                <div className="px-2.5 pt-1 pb-1 text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400">
                  Popular Languages
                </div>
                {popularLanguages.map((lang, idx) =>
                  renderLanguageRow(lang, idx, 'lang-pop')
                )}

                <div className="px-2.5 pt-3 pb-1 mt-1.5 border-t border-slate-100 text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400">
                  All Supported Languages ({alphabeticalLanguages.length})
                </div>
                {alphabeticalLanguages.map((lang, idx) =>
                  renderLanguageRow(lang, popularLanguages.length + idx, 'lang-opt')
                )}
              </>
            )}
          </div>

          {/* Footer Notice */}
          <div className="px-3.5 py-2 border-t border-slate-100 bg-slate-50/80 flex items-center justify-between text-[10px] text-slate-500 font-medium shrink-0">
            <span>Powered by Monvera Multi-Lingual</span>
            <span className="font-mono text-emerald-700 font-bold">
              {SUPPORTED_LANGUAGES.length} Languages
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
