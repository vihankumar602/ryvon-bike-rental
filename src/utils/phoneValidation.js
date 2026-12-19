const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

/**
 * Sanitize live input to strictly numeric digits capped at 10 characters.
 */
export function sanitizeIndianMobileInput(value) {
  return String(value ?? '').replace(/\D/g, '').slice(0, 10);
}

/**
 * Extract a 10-digit Indian mobile number from stored formats like "+91 9876543210" or "9876543210".
 */
export function extractIndianLocalNumber(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits.slice(0, 10);
}

/**
 * Strictly validate an Indian mobile number (10 numeric digits starting with 6-9).
 */
export function validateIndianMobile(rawValue) {
  const input = String(rawValue ?? '').trim();
  if (!input) {
    return { valid: false, normalized: '', formatted: '', error: 'Please enter a 10-digit Indian mobile number.' };
  }
  if (/^-/.test(input)) {
    return { valid: false, normalized: '', formatted: '', error: 'Mobile number cannot be negative.' };
  }
  if (/[^0-9]/.test(input)) {
    return { valid: false, normalized: '', formatted: '', error: 'Mobile number must contain only 10 numeric digits (0-9).' };
  }
  if (input.length !== 10) {
    return { valid: false, normalized: '', formatted: '', error: 'Indian mobile number must be exactly 10 digits.' };
  }
  if (!INDIAN_MOBILE_REGEX.test(input)) {
    return { valid: false, normalized: '', formatted: '', error: 'Enter a valid Indian mobile number starting with 6, 7, 8, or 9.' };
  }
  return {
    valid: true,
    normalized: input,
    formatted: `+91 ${input}`,
    error: '',
  };
}

/**
 * Mask a 10-digit phone number for display in sensitive contexts.
 */
export function maskIndianPhone(phone) {
  const digits = extractIndianLocalNumber(phone);
  if (digits.length !== 10) return '******';
  return `+91 ******${digits.slice(-4)}`;
}
