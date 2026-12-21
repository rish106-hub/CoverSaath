// Compares the UINs printed on a document with the UIN of the product the owner picked. Pure.
// It exists so that confirming a product can tell "the document prints this product's UIN" from "the document prints a
// different UIN", and never store a guessed product as fact.
export const uinKey = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const PRINTED_UIN_RELATIONS = Object.freeze(['equal', 'different', 'absent']);
/** 'equal' when the confirmed UIN is among the printed ones, 'different' when some UIN is printed but not it, 'absent' when none is printed. */
export function printedUinRelation(printedUins, confirmedUin) {
  const printed = new Set((printedUins ?? []).map(uinKey).filter(Boolean));
  if (printed.size === 0) return 'absent';
  return printed.has(uinKey(confirmedUin)) ? 'equal' : 'different';
}
