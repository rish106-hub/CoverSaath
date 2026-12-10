// Indic digit folding for chat questions: every Unicode decimal digit (Devanagari, Bengali, Tamil, ...) becomes its ASCII digit.
// Exists so a policyholder who writes "diabetes since २०१९" is classified, focused and retrieved exactly like "diabetes since 2019".
// The algorithm is copied from asciiDigit in src/features/ai-analysis/privacy-evidence-gate.js (not imported: the gate is not edited by this change).
// Pure function, no flag: the chat service decides whether to call it (CHAT_INDIC_DIGITS_ENABLED).

const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/gu;
const DECIMAL_DIGIT = /^\p{Nd}$/u;
const digitValues = new Map();

// Unicode decimal digits are encoded in runs of ten starting at zero, so the value is the offset from the start of the run.
function asciiDigit(character) {
  let value = digitValues.get(character);
  if (value === undefined) {
    const code = character.codePointAt(0);
    let zero = code;
    while (zero > code - 9 && DECIMAL_DIGIT.test(String.fromCodePoint(zero - 1))) zero -= 1;
    value = String((code - zero) % 10);
    digitValues.set(character, value);
  }
  return value;
}

/** The text with every non-ASCII decimal digit replaced by its ASCII digit. */
export function foldIndicDigits(text) {
  return String(text ?? '').replace(NON_ASCII_DIGIT, asciiDigit);
}
