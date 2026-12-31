export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const AUTH_ACTIVITY_TYPES = [
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOGIN_METHOD_MISMATCH',
  'SIGNUP_SUCCESS',
  'SIGNUP_FAILED',
  'OTP_GENERATED',
  'OTP_VERIFIED',
  'OTP_INCORRECT',
  'OTP_EXPIRED',
  'OTP_RESENT',
  'FORGOT_PASSWORD_INITIATED',
  'PASSWORD_RESET_COMPLETED',
  'PASSWORD_RESET_FAILED',
  'ACCOUNT_LOCKED',
  'SESSIONS_INVALIDATED',
  'AUTH_METHOD_CHANGED',
  'TOTP_RECOVERY_REBOUND',
] as const;

export type AuthActivityType = (typeof AUTH_ACTIVITY_TYPES)[number];
export type AuthActivityStatus = 'Success' | 'Failed';

export const AUTH_ACTIVITY_LABELS: Record<AuthActivityType, string> = {
  LOGIN_SUCCESS: 'Successful Login',
  LOGIN_FAILED: 'Failed Login Attempt',
  LOGIN_METHOD_MISMATCH: 'Login Method Mismatch',
  SIGNUP_SUCCESS: 'Sign-Up Completed',
  SIGNUP_FAILED: 'Sign-Up Validation Failed',
  OTP_GENERATED: 'OTP Generated',
  OTP_VERIFIED: 'OTP Verified',
  OTP_INCORRECT: 'Incorrect OTP Attempt',
  OTP_EXPIRED: 'Expired OTP Attempt',
  OTP_RESENT: 'OTP Resend Request',
  FORGOT_PASSWORD_INITIATED: 'Forgot Password Initiated',
  PASSWORD_RESET_COMPLETED: 'Password Reset Completed',
  PASSWORD_RESET_FAILED: 'Password Reset Failed',
  ACCOUNT_LOCKED: 'Account Temporarily Locked',
  SESSIONS_INVALIDATED: 'Sessions Invalidated',
  AUTH_METHOD_CHANGED: 'Auth Method Changed',
  TOTP_RECOVERY_REBOUND: 'Authenticator Re-bound',
};

// Lowercase denylist of common / easily guessed / breached passwords and brand-weak patterns
const COMMON_PASSWORDS = new Set([
  'password1234',
  'password123!',
  'password@123',
  'password@1234',
  'p@ssword1234',
  'p@ssw0rd1234',
  'welcome@1234',
  'admin@123456',
  'administrator',
  'qwerty123456',
  'qwerty@12345',
  '123456789012',
  '1234567890ab',
  'abc123456789',
  'letmein12345',
  'iloveyou1234',
  'changeme123!',
  'ultra@123456',
  'ultra123456!',
  'ultraaluminium',
  'ultraaluminium1',
  'ultraaluminium@1',
  'uconnect@123',
  'uconnect1234',
  'summer@12345',
  'winter@12345',
  'company@1234',
  'default@1234',
  'secret@12345',
  'master@12345',
  'superuser@12',
  'srilanka@123',
  'colombo@1234',
]);

export interface PasswordPolicyChecks {
  minLength: boolean;
  hasUpper: boolean;
  hasLower: boolean;
  hasNumber: boolean;
  hasSpecial: boolean;
  notCommon: boolean;
  notContainingEmail: boolean;
}

export interface PasswordPolicyEvaluation {
  valid: boolean;
  score: 0 | 1 | 2 | 3 | 4;
  strengthLabel: 'Weak' | 'Fair' | 'Good' | 'Strong' | 'Very Strong';
  checks: PasswordPolicyChecks;
  firstError: string | null;
}

export function isCommonPassword(password: string): boolean {
  const lower = password.trim().toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;
  // Repeated single character (e.g., "AAAAAAAAAAAA!")
  if (/^(.)\1{5,}/.test(lower)) return true;
  // Obvious sequential digits or letters of length >= 6
  const sequences = ['012345', '123456', '234567', '345678', '456789', 'abcdef', 'qwerty', 'asdfgh', 'zxcvbn'];
  if (sequences.some((seq) => lower.includes(seq)) && lower.length <= 14) {
    return true;
  }
  return false;
}

export function evaluatePasswordPolicy(password: string, email?: string): PasswordPolicyEvaluation {
  const pwd = typeof password === 'string' ? password : '';
  const localPart = email && email.includes('@') ? email.split('@')[0].trim().toLowerCase() : '';

  const checks: PasswordPolicyChecks = {
    minLength: pwd.length >= PASSWORD_MIN_LENGTH && pwd.length <= PASSWORD_MAX_LENGTH,
    hasUpper: /[A-Z]/.test(pwd),
    hasLower: /[a-z]/.test(pwd),
    hasNumber: /[0-9]/.test(pwd),
    hasSpecial: /[^A-Za-z0-9\s]/.test(pwd),
    notCommon: pwd.length > 0 && !isCommonPassword(pwd),
    notContainingEmail:
      !localPart || localPart.length < 4 || !pwd.toLowerCase().includes(localPart),
  };

  let firstError: string | null = null;
  if (pwd.length > PASSWORD_MAX_LENGTH) {
    firstError = `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`;
  } else if (!checks.minLength) {
    firstError = `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
  } else if (!checks.hasUpper) {
    firstError = 'Password must include at least one uppercase letter.';
  } else if (!checks.hasLower) {
    firstError = 'Password must include at least one lowercase letter.';
  } else if (!checks.hasNumber) {
    firstError = 'Password must include at least one number.';
  } else if (!checks.hasSpecial) {
    firstError = 'Password must include at least one special character (e.g., !@#$%^&*).';
  } else if (!checks.notCommon) {
    firstError = 'This password is too common or predictable. Choose a more unique password.';
  } else if (!checks.notContainingEmail) {
    firstError = 'Password must not contain your email username.';
  }

  let points = 0;
  if (checks.minLength) points += 1;
  if (checks.hasUpper && checks.hasLower) points += 1;
  if (checks.hasNumber && checks.hasSpecial) points += 1;
  if (pwd.length >= 16 && checks.notCommon && checks.notContainingEmail) points += 1;

  const valid =
    checks.minLength &&
    checks.hasUpper &&
    checks.hasLower &&
    checks.hasNumber &&
    checks.hasSpecial &&
    checks.notCommon &&
    checks.notContainingEmail;

  let score: 0 | 1 | 2 | 3 | 4 = 0;
  if (!pwd) {
    score = 0;
  } else if (!checks.notCommon) {
    score = 1;
  } else {
    score = Math.min(4, Math.max(1, points)) as 1 | 2 | 3 | 4;
  }

  const labelMap: Record<0 | 1 | 2 | 3 | 4, PasswordPolicyEvaluation['strengthLabel']> = {
    0: 'Weak',
    1: 'Weak',
    2: 'Fair',
    3: valid ? 'Strong' : 'Good',
    4: valid ? 'Very Strong' : 'Strong',
  };

  return {
    valid,
    score,
    strengthLabel: labelMap[score],
    checks,
    firstError,
  };
}

export function validateNewPassword(
  password: string,
  confirmPassword?: string,
  email?: string
): string | null {
  const result = evaluatePasswordPolicy(password, email);
  if (result.firstError) return result.firstError;
  if (confirmPassword !== undefined && password !== confirmPassword) {
    return 'New password and confirmation password do not match.';
  }
  return null;
}

/**
 * Formats a UTC ISO timestamp in Sri Lanka local time (Asia/Colombo, UTC+05:30).
 */
export function formatSriLankaDateTime(isoUtc: string | Date): {
  date: string;
  time: string;
  full: string;
} {
  const d = isoUtc instanceof Date ? isoUtc : new Date(isoUtc);
  if (Number.isNaN(d.getTime())) {
    return { date: '—', time: '—', full: '—' };
  }
  const dateFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const timeFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const date = dateFmt.format(d);
  const time = timeFmt.format(d);
  return {
    date,
    time,
    full: `${date} ${time} (UTC+05:30)`,
  };
}
