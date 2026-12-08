'use strict';

const MAX_SINGLE_TOKEN = 1_000_000_000_000_000n; // 1e15
const MAX_SINGLE_MICRO_USD = 1_000_000_000_000_000n; // $1e9 in micro-USD
const MAX_DERIVED_20_DIGITS = 99_999_999_999_999_999_999n; // 20 decimal digits
const MAX_SAFE_EXP_ABS = 30;
const JSON_NUM_RE = /^(-)?(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

class WireNumberError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'WireNumberError';
    this.code = code;
    this.status = 400;
  }
}

/**
 * Parses raw JSON text while recording exact original wire numeral source strings
 * (`context.source`) in a WeakMap keyed by `(holderObject, keyString)`.
 * Never mutates the parsed JS values.
 */
function parseJsonWithWireSources(rawText) {
  if (typeof rawText !== 'string') {
    throw new WireNumberError('invalid_json', 'JSON body must be a string');
  }
  const wireSources = new WeakMap();
  let parsed;
  try {
    parsed = JSON.parse(rawText, function reviver(key, value, context) {
      if (typeof value === 'number' && context && typeof context.source === 'string' && this && typeof this === 'object') {
        let map = wireSources.get(this);
        if (!map) {
          map = new Map();
          wireSources.set(this, map);
        }
        map.set(String(key), context.source);
      }
      return value;
    });
  } catch (err) {
    throw new WireNumberError('invalid_json', `Invalid JSON: ${err.message}`);
  }

  function getWireSource(holder, key) {
    if (!holder || typeof holder !== 'object') return undefined;
    const map = wireSources.get(holder);
    return map ? map.get(String(key)) : undefined;
  }

  return { parsed, getWireSource };
}

/**
 * Decomposes a JSON numeral string into `{ intPart, fracPart, exp }` in O(len) time/memory
 * without allocating strings proportional to exponent magnitude.
 */
function decomposeNonNegativeJsonNumeral(rawSource, codePrefix) {
  if (typeof rawSource !== 'string' || rawSource.length === 0 || rawSource.length > 128) {
    throw new WireNumberError(`invalid_${codePrefix}`, `Invalid wire numeral for ${codePrefix}`);
  }
  const m = JSON_NUM_RE.exec(rawSource);
  if (!m) {
    throw new WireNumberError(`invalid_${codePrefix}`, `Malformed numeral for ${codePrefix}`);
  }
  const [, neg, intPart, fracPart = '', expStr] = m;
  const allDigits = intPart + fracPart;
  const isZero = /^0+$/.test(allDigits);
  if (neg && !isZero) {
    throw new WireNumberError(`negative_${codePrefix}`, `Negative ${codePrefix} not allowed`);
  }
  if (isZero) {
    return { isZero: true, digits: '0', decimalPos: 1 };
  }

  // Parse exponent safely without allocating giant strings.
  let exp = 0;
  if (expStr !== undefined) {
    // Reject absurdly large exponent digit strings immediately.
    const expClean = expStr.replace(/^[+-]/, '').replace(/^0+/, '') || '0';
    const expNeg = expStr.startsWith('-');
    if (expClean.length > 6) {
      return expNeg
        ? { isZero: false, tinyNegativeExp: true }
        : { isZero: false, hugePositiveExp: true };
    }
    exp = Number(expStr);
    if (!Number.isSafeInteger(exp)) {
      throw new WireNumberError(`${codePrefix}_overflow`, `Exponent out of bounds for ${codePrefix}`);
    }
    if (exp > MAX_SAFE_EXP_ABS) {
      return { isZero: false, hugePositiveExp: true };
    }
    if (exp < -MAX_SAFE_EXP_ABS) {
      return { isZero: false, tinyNegativeExp: true };
    }
  }

  // Strip leading zeros from allDigits while tracking decimal point position.
  let firstNonZero = 0;
  while (firstNonZero < allDigits.length && allDigits[firstNonZero] === '0') firstNonZero += 1;
  const sig = allDigits.slice(firstNonZero);
  // Original value = (allDigits) * 10^(exp - fracPart.length)
  // After stripping firstNonZero leading zeros, decimalPos = intPart.length - firstNonZero + exp
  const decimalPos = (intPart.length - firstNonZero) + exp;
  return { isZero: false, digits: sig, decimalPos };
}

/**
 * Validates mathematical integrality and `0 <= v <= 1e15` directly against the wire JSON numeral.
 * Rejects fractional wire numerals such as `999999999999999.01`.
 */
function parseWireTokenBigInt(rawSource, fallbackValue) {
  const source = typeof rawSource === 'string'
    ? rawSource
    : (typeof fallbackValue === 'number' && Number.isFinite(fallbackValue) ? String(fallbackValue) : null);
  if (source === null) {
    throw new WireNumberError('invalid_token', 'Token count must be a valid number');
  }
  const d = decomposeNonNegativeJsonNumeral(source, 'token');
  if (d.isZero) return 0n;
  if (d.hugePositiveExp) {
    throw new WireNumberError('token_overflow', 'Token count exceeds 1e15');
  }
  if (d.tinyNegativeExp) {
    throw new WireNumberError('non_integer_token', 'Token count must be an integer');
  }
  const { digits, decimalPos } = d;
  if (decimalPos <= 0) {
    throw new WireNumberError('non_integer_token', 'Token count must be an integer');
  }
  // Any non-zero digit at index >= decimalPos means fractional part exists.
  for (let i = decimalPos; i < digits.length; i += 1) {
    if (digits[i] !== '0') {
      throw new WireNumberError('non_integer_token', 'Token count must be an integer');
    }
  }
  if (decimalPos > 16) {
    throw new WireNumberError('token_overflow', 'Token count exceeds 1e15');
  }
  const intStr = decimalPos <= digits.length
    ? digits.slice(0, decimalPos)
    : digits + '0'.repeat(decimalPos - digits.length);
  const val = BigInt(intStr);
  if (val > MAX_SINGLE_TOKEN) {
    throw new WireNumberError('token_overflow', 'Token count exceeds 1e15');
  }
  return val;
}

/**
 * Quantizes a wire JSON USD numeral to exact BigInt micro-USD (10^-6 USD) using
 * decimal Half-Up rounding (>= 5 in the 7th fractional digit rounds up).
 * Enforces `0 <= microUsd <= 1e15` ($1e9).
 */
function parseWireUsdToMicroBigInt(rawSource, fallbackValue) {
  const source = typeof rawSource === 'string'
    ? rawSource
    : (typeof fallbackValue === 'number' && Number.isFinite(fallbackValue) ? String(fallbackValue) : null);
  if (source === null) {
    throw new WireNumberError('invalid_cost', 'Cost must be a valid finite number');
  }
  const d = decomposeNonNegativeJsonNumeral(source, 'cost');
  if (d.isZero || d.tinyNegativeExp) return 0n;
  if (d.hugePositiveExp) {
    throw new WireNumberError('cost_overflow', 'Cost exceeds $1e9');
  }
  const { digits } = d;
  // Multiplying by 10^6 shifts the decimal point right by 6.
  const shiftedPos = d.decimalPos + 6;
  if (shiftedPos > 16) {
    throw new WireNumberError('cost_overflow', 'Cost exceeds $1e9');
  }
  let micro = 0n;
  let roundDigit = '0';
  if (shiftedPos > 0) {
    const intStr = shiftedPos <= digits.length
      ? digits.slice(0, shiftedPos)
      : digits + '0'.repeat(shiftedPos - digits.length);
    micro = BigInt(intStr);
    if (shiftedPos < digits.length) {
      roundDigit = digits[shiftedPos];
    }
  } else if (shiftedPos === 0) {
    micro = 0n;
    roundDigit = digits[0] || '0';
  } else {
    // shiftedPos < 0 => value < 0.1 micro-USD => rounds down to 0
    return 0n;
  }

  if (roundDigit >= '5') {
    micro += 1n;
  }
  if (micro > MAX_SINGLE_MICRO_USD) {
    throw new WireNumberError('cost_overflow', 'Cost exceeds $1e9');
  }
  return micro;
}

function assertDerived20Digits(val, label = 'derived_value') {
  if (typeof val !== 'bigint' || val < 0n || val > MAX_DERIVED_20_DIGITS) {
    throw new WireNumberError('derived_overflow', `${label} exceeds 20-digit limit`);
  }
  return val;
}

function addDerived20(a, b, label = 'derived_sum') {
  return assertDerived20Digits(a + b, label);
}

function formatMicroUsdExact(microBigInt) {
  const v = typeof microBigInt === 'bigint' ? microBigInt : BigInt(microBigInt || 0);
  if (v < 0n) throw new RangeError('microUsd cannot be negative');
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0');
  return `${whole.toString()}.${frac}`;
}

function parseBigIntString(str, label = 'value') {
  if (typeof str !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(str)) {
    throw new WireNumberError('invalid_bigint_string', `Invalid BigInt string for ${label}`);
  }
  const v = BigInt(str);
  return assertDerived20Digits(v, label);
}

module.exports = {
  MAX_SINGLE_TOKEN,
  MAX_SINGLE_MICRO_USD,
  MAX_DERIVED_20_DIGITS,
  WireNumberError,
  parseJsonWithWireSources,
  parseWireTokenBigInt,
  parseWireUsdToMicroBigInt,
  assertDerived20Digits,
  addDerived20,
  formatMicroUsdExact,
  parseBigIntString
};
