import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  applyFormattedAmountChange,
  formatAmountWithCommas,
  parseFormattedAmount,
  resolveCommaNavigationDeletion,
  sanitizeAmountInput,
} from './src/utils/amountFormatting';
import { validateUsdDepositAmount, MIN_USD_DEPOSIT_DOLLARS } from './src/utils/depositValidation';
import { MONVERA_GRANT_PROGRAMME_CONFIG } from './src/types/grant';

function runBatch7Tests() {
  console.log('=== MONVERA BATCH 7: GRANT & DEPOSIT AMOUNT FORMATTING TESTS ===');

  // 1–6. Standard comma formatting examples
  const formattingCases: Array<[string, string, number]> = [
    ['1000', '1,000', 1000],
    ['5000', '5,000', 5000],
    ['10000', '10,000', 10000],
    ['250000', '250,000', 250000],
    ['1500000', '1,500,000', 1500000],
    ['5000000', '5,000,000', 5000000],
  ];

  formattingCases.forEach(([typed, expectedFormatted, expectedNumeric], idx) => {
    const res = applyFormattedAmountChange(typed, typed.length);
    assert.equal(res.formattedValue, expectedFormatted, `Expected ${typed} -> ${expectedFormatted}`);
    assert.equal(res.rawValue, typed, `Expected rawValue ${typed}`);
    assert.equal(res.caretPosition, expectedFormatted.length, `Expected caret at end of ${expectedFormatted}`);
    assert.equal(parseFormattedAmount(res.rawValue), expectedNumeric);
    assert.equal(parseFormattedAmount(res.formattedValue), expectedNumeric);
    assert.ok(!res.formattedValue.includes(',,'), 'Must never produce duplicate commas');
    console.log(`✓ Test ${idx + 1} PASS: Typing ${typed} displays ${expectedFormatted} (numeric ${expectedNumeric})`);
  });

  // 7. Deleting digits works correctly (including Backspace after comma & Delete before comma)
  {
    const delEnd = applyFormattedAmountChange('5,00', 4); // deleted trailing 0 from 5,000
    assert.equal(delEnd.formattedValue, '500');
    assert.equal(delEnd.rawValue, '500');
    assert.equal(delEnd.caretPosition, 3);

    const bsAfterComma = resolveCommaNavigationDeletion('12,345', 3, 3, 'Backspace');
    assert.ok(bsAfterComma);
    assert.equal(bsAfterComma!.formattedValue, '1,345');
    assert.equal(bsAfterComma!.rawValue, '1345');
    assert.equal(bsAfterComma!.caretPosition, 1);

    const delBeforeComma = resolveCommaNavigationDeletion('12,345', 2, 2, 'Delete');
    assert.ok(delBeforeComma);
    assert.equal(delBeforeComma!.formattedValue, '1,245');
    assert.equal(delBeforeComma!.rawValue, '1245');
    assert.equal(delBeforeComma!.caretPosition, 3); // "1,2|45" — cursor stays immediately after '2'

    const selectAllReplace = applyFormattedAmountChange('25000', 5);
    assert.equal(selectAllReplace.formattedValue, '25,000');
    assert.equal(selectAllReplace.rawValue, '25000');
    console.log('✓ Test 7 PASS: Deleting digits, comma-crossing Backspace/Delete, and select-all replace work accurately');
  }

  // 8. Editing digits in the middle of an amount preserves cursor position
  {
    // User had "12,345", placed cursor after "2" (index 2), typed "9" -> browser gives "129,345" caret 3
    const insertedMid = applyFormattedAmountChange('129,345', 3);
    assert.equal(insertedMid.formattedValue, '129,345');
    assert.equal(insertedMid.rawValue, '129345');
    assert.equal(insertedMid.caretPosition, 3);

    // User had "1,234", placed cursor after "1" (index 1), typed "9" -> browser gives "19,234" caret 2
    const insertedAfterFirst = applyFormattedAmountChange('19,234', 2);
    assert.equal(insertedAfterFirst.formattedValue, '19,234');
    assert.equal(insertedAfterFirst.rawValue, '19234');
    assert.equal(insertedAfterFirst.caretPosition, 2);

    // User had "1,234", placed cursor after "2" (index 3), typed "9" -> browser gives "1,2934" caret 4 -> "12,934" caret 4
    const reCommaMid = applyFormattedAmountChange('1,2934', 4);
    assert.equal(reCommaMid.formattedValue, '12,934');
    assert.equal(reCommaMid.rawValue, '12934');
    assert.equal(reCommaMid.caretPosition, 4);

    // Invalid character typed inside "1,a234" at index 3 is ignored and caret returns cleanly after "1"
    const invalidMid = applyFormattedAmountChange('1,a234', 3);
    assert.equal(invalidMid.formattedValue, '1,234');
    assert.equal(invalidMid.rawValue, '1234');
    assert.equal(invalidMid.caretPosition, 1);

    console.log('✓ Test 8 PASS: Editing digits in the middle & rejecting invalid characters preserve cursor position');
  }

  // 9. Empty input remains empty & never parses to 0
  {
    const empty = applyFormattedAmountChange('', 0);
    assert.equal(empty.rawValue, '');
    assert.equal(empty.formattedValue, '');
    assert.equal(empty.caretPosition, 0);
    assert.ok(Number.isNaN(parseFormattedAmount('')));
    assert.ok(Number.isNaN(parseFormattedAmount('   ')));
    assert.ok(Number.isNaN(parseFormattedAmount('.')));
    assert.equal(formatAmountWithCommas(''), '');
    assert.equal(sanitizeAmountInput('abc-def$'), '');
    assert.equal(sanitizeAmountInput('001000'), '1000');
    assert.equal(formatAmountWithCommas('001000'), '1,000');
    console.log('✓ Test 9 PASS: Empty input remains empty, invalid chars rejected, leading zeros normalized');
  }

  // 10. Decimal amounts preserve existing 2-decimal precision
  {
    assert.equal(formatAmountWithCommas('1000.'), '1,000.');
    assert.equal(formatAmountWithCommas('1000.5'), '1,000.5');
    assert.equal(formatAmountWithCommas('1000.50'), '1,000.50');
    assert.equal(formatAmountWithCommas('1500000.25'), '1,500,000.25');
    assert.equal(formatAmountWithCommas('1500000.2599'), '1,500,000.25');
    assert.equal(formatAmountWithCommas('1000.5.7'), '1,000.57');
    assert.equal(formatAmountWithCommas('.5'), '0.5');
    assert.equal(formatAmountWithCommas('0.50'), '0.50');
    assert.equal(parseFormattedAmount('1,500,000.25'), 1500000.25);
    assert.equal(parseFormattedAmount('0.50'), 0.5);
    const dotCaret = applyFormattedAmountChange('.5', 1);
    assert.equal(dotCaret.formattedValue, '0.5');
    assert.equal(dotCaret.caretPosition, 2);
    console.log('✓ Test 10 PASS: Decimal amounts preserve up to 2 decimal places & trailing decimal input');
  }

  // 11. Grant submission sends the correct unformatted numeric amount
  {
    const grantViewSrc = fs.readFileSync('./src/components/dashboard/GrantProgrammeView.tsx', 'utf8');
    assert.ok(grantViewSrc.includes('formatAmountWithCommas'), 'GrantProgrammeView must use formatAmountWithCommas');
    assert.ok(grantViewSrc.includes('applyFormattedAmountChange'), 'GrantProgrammeView must use applyFormattedAmountChange');
    assert.ok(grantViewSrc.includes('parseFormattedAmount(requestedAmount)'), 'GrantProgrammeView must parse raw numeric amount');
    assert.ok(grantViewSrc.includes('requestedAmount: Number(parsedAmount.toFixed(2))'), 'GrantProgrammeView must send numeric requestedAmount');
    assert.ok(grantViewSrc.includes('inputMode="decimal"'), 'GrantProgrammeView must use decimal inputMode');
    assert.ok(!grantViewSrc.includes('requestedAmount: formattedRequestedAmount'), 'GrantProgrammeView must never submit formatted comma string');

    const grantChange = applyFormattedAmountChange('5,000', 5);
    const parsedGrantAmount = parseFormattedAmount(grantChange.rawValue);
    assert.equal(typeof parsedGrantAmount, 'number');
    assert.equal(parsedGrantAmount, 5000);
    assert.equal(Number(parsedGrantAmount.toFixed(2)), 5000);

    const grantDecChange = applyFormattedAmountChange('12500.75', 8);
    assert.equal(grantDecChange.formattedValue, '12,500.75');
    assert.equal(Number(parseFormattedAmount(grantDecChange.rawValue).toFixed(2)), 12500.75);
    console.log('✓ Test 11 PASS: Grant submission sends exact unformatted numeric amount (no commas)');
  }

  // 12. Deposit submission sends the correct unformatted numeric amount
  {
    const depositSrc = fs.readFileSync('./src/components/dashboard/DepositModal.tsx', 'utf8');
    assert.ok(depositSrc.includes('formatAmountWithCommas'), 'DepositModal must use formatAmountWithCommas');
    assert.ok(depositSrc.includes('applyFormattedAmountChange'), 'DepositModal must use applyFormattedAmountChange');
    assert.ok(depositSrc.includes('validateUsdDepositAmount(amount)'), 'DepositModal must validate raw unformatted amount');
    assert.ok(depositSrc.includes('amount: validation.amount'), 'DepositModal must send validated numeric amount to Stripe checkout');
    assert.ok(depositSrc.includes('inputMode="decimal"'), 'DepositModal must use decimal inputMode');
    assert.ok(!depositSrc.includes('amount: formattedInputAmount'), 'DepositModal must never submit formatted comma string');

    const depositChange = applyFormattedAmountChange('25000', 5);
    assert.equal(depositChange.formattedValue, '25,000');
    const validated = validateUsdDepositAmount(depositChange.rawValue);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.equal(typeof validated.amount, 'number');
      assert.equal(validated.amount, 25000);
      assert.equal(validated.cents, 2500000);
    }

    const depositDec = applyFormattedAmountChange('25000.50', 8);
    assert.equal(depositDec.formattedValue, '25,000.50');
    const validatedDec = validateUsdDepositAmount(depositDec.rawValue);
    assert.equal(validatedDec.ok, true);
    if (validatedDec.ok) {
      assert.equal(validatedDec.amount, 25000.5);
      assert.equal(validatedDec.cents, 2500050);
    }
    console.log('✓ Test 12 PASS: Deposit submission sends exact unformatted numeric amount (no commas)');
  }

  // 13. Existing validation and limits remain intact
  {
    assert.equal(MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd, 1000);
    assert.equal(MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd, 100000);
    assert.equal(MIN_USD_DEPOSIT_DOLLARS, 1.0);

    // Grant bounds check
    const tooSmallGrant = parseFormattedAmount(applyFormattedAmountChange('999.99', 6).rawValue);
    assert.ok(tooSmallGrant < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd);
    const tooLargeGrant = parseFormattedAmount(applyFormattedAmountChange('100000.01', 9).rawValue);
    assert.ok(tooLargeGrant > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd);
    const validMinGrant = parseFormattedAmount(applyFormattedAmountChange('1000', 4).rawValue);
    assert.equal(validMinGrant, 1000);
    const validMaxGrant = parseFormattedAmount(applyFormattedAmountChange('100000', 6).rawValue);
    assert.equal(validMaxGrant, 100000);

    // Deposit bounds check
    assert.equal(validateUsdDepositAmount(applyFormattedAmountChange('', 0).rawValue).ok, false);
    assert.equal(validateUsdDepositAmount(applyFormattedAmountChange('0.99', 4).rawValue).ok, false);
    assert.equal(validateUsdDepositAmount(applyFormattedAmountChange('1.00', 4).rawValue).ok, true);
    assert.equal(validateUsdDepositAmount(applyFormattedAmountChange('999999.99', 9).rawValue).ok, true);
    assert.equal(validateUsdDepositAmount(applyFormattedAmountChange('1000000', 7).rawValue).ok, false);

    // Paste formatted currency text safely
    const pasted = applyFormattedAmountChange('$1,500,000.25', 13);
    assert.equal(pasted.formattedValue, '1,500,000.25');
    assert.equal(pasted.rawValue, '1500000.25');
    assert.equal(parseFormattedAmount(pasted.rawValue), 1500000.25);
    console.log('✓ Test 13 PASS: Existing grant ($1,000–$100,000) and deposit ($1.00–$999,999.99) limits remain intact');
  }

  console.log('ALL 13/13 BATCH 7 AMOUNT FORMATTING TESTS PASSED.');
}

runBatch7Tests();
