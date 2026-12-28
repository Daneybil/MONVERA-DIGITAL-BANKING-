export interface FormattedAmountChangeResult {
  /** Unformatted numeric string suitable for state, validation, and Number() conversion (e.g. "1500000.25", ""). */
  rawValue: string;
  /** Display string with automatic thousands separators (e.g. "1,500,000.25", ""). */
  formattedValue: string;
  /** Computed caret index inside formattedValue so editing in the middle stays natural. */
  caretPosition: number;
}

const DEFAULT_MAX_DECIMALS = 2;

/**
 * Strips commas and non-numeric characters while keeping at most one decimal point
 * and limiting fractional digits to `maxDecimals` (default 2 for USD).
 * Uses pure string manipulation to avoid floating-point rounding drift.
 */
export function sanitizeAmountInput(
  input: string,
  maxDecimals: number = DEFAULT_MAX_DECIMALS
): string {
  if (!input) return '';

  let result = '';
  let seenDecimal = false;
  let decimalCount = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch >= '0' && ch <= '9') {
      if (seenDecimal) {
        if (decimalCount < maxDecimals) {
          result += ch;
          decimalCount += 1;
        }
      } else {
        result += ch;
      }
    } else if (ch === '.' && !seenDecimal && maxDecimals > 0) {
      seenDecimal = true;
      result += '.';
    }
  }

  if (!result) return '';

  // Normalize leading dot (e.g. ".5" -> "0.5")
  if (result.startsWith('.')) {
    result = `0${result}`;
  }

  const dotIdx = result.indexOf('.');
  let intPart = dotIdx >= 0 ? result.slice(0, dotIdx) : result;
  const fracPart = dotIdx >= 0 ? result.slice(dotIdx + 1) : null;

  // Collapse redundant leading zeros while keeping a single "0" for values like "0" or "0.50"
  if (intPart.length > 1) {
    const stripped = intPart.replace(/^0+/, '');
    intPart = stripped.length > 0 ? stripped : '0';
  }

  return fracPart !== null ? `${intPart}.${fracPart}` : intPart;
}

/**
 * Adds standard en-US thousands separators to the integer part of a numeric string
 * while preserving empty input, trailing decimal point, and typed decimal digits.
 */
export function formatAmountWithCommas(
  value: string,
  maxDecimals: number = DEFAULT_MAX_DECIMALS
): string {
  const sanitized = sanitizeAmountInput(value, maxDecimals);
  if (!sanitized) return '';

  const dotIdx = sanitized.indexOf('.');
  const intPart = dotIdx >= 0 ? sanitized.slice(0, dotIdx) : sanitized;
  const fracPart = dotIdx >= 0 ? sanitized.slice(dotIdx + 1) : null;

  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fracPart !== null ? `${formattedInt}.${fracPart}` : formattedInt;
}

/**
 * Parses a raw or comma-formatted numeric string into a finite number without commas.
 * Returns NaN for empty or incomplete inputs so validation rejects them instead of using 0.
 */
export function parseFormattedAmount(value: string): number {
  if (typeof value !== 'string') return Number.NaN;
  const cleaned = value.replace(/,/g, '').trim();
  if (!cleaned || cleaned === '.') return Number.NaN;
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return Number.NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : Number.NaN;
}

/**
 * Given a user input change and browser caret position, computes the sanitized raw value,
 * comma-formatted display value, and the caret index inside the formatted display string.
 */
export function applyFormattedAmountChange(
  inputValue: string,
  selectionStart: number | null,
  maxDecimals: number = DEFAULT_MAX_DECIMALS
): FormattedAmountChangeResult {
  const safeInput = typeof inputValue === 'string' ? inputValue : '';
  const caret =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(selectionStart, safeInput.length))
      : safeInput.length;

  const rawValue = sanitizeAmountInput(safeInput, maxDecimals);
  const formattedValue = formatAmountWithCommas(rawValue, maxDecimals);

  if (!formattedValue) {
    return { rawValue: '', formattedValue: '', caretPosition: 0 };
  }

  // Extract valid significant characters (digits and first dot) before the caret
  const rawPrefix = safeInput.slice(0, caret);
  let rawCleanNoLeadingZero = '';
  let seenDecimalInFull = false;
  let fullDigitsBeforeDot = '';
  for (let i = 0; i < safeInput.length; i += 1) {
    const ch = safeInput[i];
    if (ch >= '0' && ch <= '9' && !seenDecimalInFull) fullDigitsBeforeDot += ch;
    else if (ch === '.' && !seenDecimalInFull) seenDecimalInFull = true;
  }

  const leadingDotAddedZero =
    /^\D*\./.test(safeInput) && maxDecimals > 0 && rawValue.startsWith('0.');
  let leadingZerosRemoved = 0;
  if (fullDigitsBeforeDot.length > 1) {
    const matchZeros = fullDigitsBeforeDot.match(/^0+/);
    if (matchZeros) {
      leadingZerosRemoved = Math.min(matchZeros[0].length, fullDigitsBeforeDot.length - 1);
    }
  }

  let seenDotPrefix = false;
  let decCountPrefix = 0;
  let zerosRemovedInPrefix = 0;
  let prefixIntIndex = 0;

  for (let i = 0; i < rawPrefix.length; i += 1) {
    const ch = rawPrefix[i];
    if (ch >= '0' && ch <= '9') {
      if (seenDotPrefix) {
        if (decCountPrefix < maxDecimals) {
          rawCleanNoLeadingZero += ch;
          decCountPrefix += 1;
        }
      } else {
        if (prefixIntIndex < leadingZerosRemoved && ch === '0') {
          zerosRemovedInPrefix += 1;
        } else {
          rawCleanNoLeadingZero += ch;
        }
        prefixIntIndex += 1;
      }
    } else if (ch === '.' && !seenDotPrefix && maxDecimals > 0) {
      seenDotPrefix = true;
      rawCleanNoLeadingZero += '.';
    }
  }

  let targetSignificantCount = rawCleanNoLeadingZero.length;
  if (leadingDotAddedZero && seenDotPrefix) {
    targetSignificantCount += 1;
  }
  // If user just typed a zero when there was only a leading zero, keep caret at least after it
  if (targetSignificantCount === 0 && zerosRemovedInPrefix > 0 && rawValue === '0') {
    targetSignificantCount = 1;
  }

  if (targetSignificantCount <= 0) {
    return { rawValue, formattedValue, caretPosition: 0 };
  }

  let seenSignificant = 0;
  let caretPosition = formattedValue.length;
  for (let i = 0; i < formattedValue.length; i += 1) {
    if (formattedValue[i] !== ',') {
      seenSignificant += 1;
      if (seenSignificant === targetSignificantCount) {
        caretPosition = i + 1;
        break;
      }
    }
  }

  return { rawValue, formattedValue, caretPosition };
}

/**
 * Handles Backspace immediately after a comma or Delete immediately before a comma
 * by removing the adjacent digit instead of leaving the cursor stuck on the separator.
 */
export function resolveCommaNavigationDeletion(
  formattedValue: string,
  selectionStart: number,
  selectionEnd: number,
  key: string,
  maxDecimals: number = DEFAULT_MAX_DECIMALS
): FormattedAmountChangeResult | null {
  if (selectionStart !== selectionEnd) return null;

  if (key === 'Backspace' && selectionStart > 1 && formattedValue[selectionStart - 1] === ',') {
    const edited = formattedValue.slice(0, selectionStart - 2) + formattedValue.slice(selectionStart);
    return applyFormattedAmountChange(edited, selectionStart - 2, maxDecimals);
  }

  if (
    key === 'Delete' &&
    selectionStart < formattedValue.length - 1 &&
    formattedValue[selectionStart] === ','
  ) {
    const edited = formattedValue.slice(0, selectionStart) + formattedValue.slice(selectionStart + 2);
    return applyFormattedAmountChange(edited, selectionStart, maxDecimals);
  }

  return null;
}
