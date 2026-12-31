import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch, parseApiJson } from '../lib/apiUrl';
import {
  claimSuperAdminWithAwsPassword,
  completeAuthenticatorRecovery,
  confirmAwsPasswordReset,
  consumeSignOutNotice,
  fetchAwsAuthStatus,
  finalizePendingAwsSession,
  lookupLoginMethod,
  requestAwsPasswordReset,
  resendAwsPasswordResetOtp,
  resendAwsSignupOtp,
  resendLoginOtp,
  signInWithAwsAuthenticator,
  signInWithAwsPassword,
  signOut,
  startAuthenticatorRecovery,
  startAwsSignup,
  verifyAwsPasswordResetOtp,
  verifyAwsSignup,
  verifyLoginOtp,
  type AwsAuthStatus,
  type LoginLookupResponse,
  type PendingSessionActivation,
  type User,
} from '../lib/awsAuthClient';
import { doc, serverTimestamp, setDoc, updateDoc } from '../lib/awsDbClient';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import { evaluatePasswordPolicy } from '../lib/passwordPolicy';
import { OtpCodeInput } from './OtpCodeInput';
import {
  auth,
  db,
  extractErrorMessage,
  handleDatabaseError,
  OperationType,
} from '../lib/dbClient';
import { recordAuditLog } from '../lib/audit';
import { sanitizeString, validateUserOnboarding } from '../lib/validation';
import {
  COMPANY_NAME,
  FIELD_LIMITS,
  SUPER_ADMIN_EMAIL,
  type PrimaryAuthMethod,
  type TwoFactorMethod,
  type UserAccount,
} from '../types';
import { LogoMark } from './LogoMark';
import { CustomerAuthPortal } from './CustomerAuthPortal';
import { CustomerActivationWizard } from './CustomerActivationWizard';
import type { CustomerKpis } from '../lib/portalApi';
import type { CustomerPortalAccount } from '../types';

export function readActivationTokenFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const qToken = params.get('activate')?.trim() || params.get('invite')?.trim();
  if (qToken) return qToken;
  const hash = window.location.hash || '';
  const m = hash.match(/(?:invite|activate)[=/]([^&#]+)/i);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]).trim() || null;
  } catch {
    return m[1].trim() || null;
  }
}

interface AuthGateProps {
  staffUser: User | null;
  userProfile: UserAccount | null;
  authLoading: boolean;
  profileLoading: boolean;
  onProfileReady: () => void;
  onCustomerAuthenticated: (session: {
    sessionToken: string;
    sessionType?: 'customer' | 'super_user_test';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }) => void;
}

type StaffAuthMode =
  | 'signin'
  | 'register'
  | 'signup_verify'
  | 'signup_recovery_codes'
  | 'claim'
  | 'otp'
  | 'reset'
  | 'totp_recovery';

export const AuthGate: React.FC<AuthGateProps> = ({
  staffUser,
  userProfile,
  authLoading,
  profileLoading,
  onProfileReady,
  onCustomerAuthenticated,
}) => {
  const [activationToken, setActivationToken] = useState<string | null>(() => readActivationTokenFromUrl());
  const [loginPortal, setLoginPortal] = useState<'internal' | 'customer'>(() => {
    if (typeof window === 'undefined') return 'internal';
    if (readActivationTokenFromUrl()) return 'customer';
    const h = window.location.hash.toLowerCase();
    return h.includes('customer') ? 'customer' : 'internal';
  });
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<AwsAuthStatus | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [checkingBackend, setCheckingBackend] = useState(false);
  const [staffAuthMode, setStaffAuthMode] = useState<StaffAuthMode>('signin');
  const [authNotice, setAuthNotice] = useState<string | null>(() => consumeSignOutNotice());

  // Strict 2-Step Sign-In State (Step 1: Identifier -> Step 2: Single Method Form)
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginLookup, setLoginLookup] = useState<LoginLookupResponse | null>(null);
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [loginTotpCode, setLoginTotpCode] = useState('');

  // Mandatory Email Sign-In OTP Challenge State (also used by Super Admin claim)
  const [loginChallengeId, setLoginChallengeId] = useState<string | null>(null);
  const [loginMaskedEmail, setLoginMaskedEmail] = useState('');
  const [loginOtpCode, setLoginOtpCode] = useState('');
  const [loginOtpExpiresAt, setLoginOtpExpiresAt] = useState<number>(0);
  const [loginResendAt, setLoginResendAt] = useState<number>(0);
  const [loginRemainingAttempts, setLoginRemainingAttempts] = useState<number>(5);
  const [verifyingLoginOtp, setVerifyingLoginOtp] = useState(false);
  const [resendingLoginOtp, setResendingLoginOtp] = useState(false);

  // Strict Single-Method Sign-Up State (Choice Required: 'EMAIL' OR 'AUTHENTICATOR')
  const [signupMethod, setSignupMethod] = useState<PrimaryAuthMethod | null>(null);
  const [registerName, setRegisterName] = useState('');
  const [registerUsername, setRegisterUsername] = useState('');
  const [registerEmail, setRegisterEmail] = useState('');
  const [registerDepartment, setRegisterDepartment] = useState('Operations');
  const [registerPhone, setRegisterPhone] = useState('');
  const [registerRole, setRegisterRole] = useState<'operator' | 'viewer'>('operator');
  const [registerPassword, setRegisterPassword] = useState('');
  const [registerConfirmPassword, setRegisterConfirmPassword] = useState('');
  const [showRegisterPwd, setShowRegisterPwd] = useState(false);

  // Pending Sign-Up Verification & Recovery Codes
  const [pendingSignupId, setPendingSignupId] = useState<string | null>(null);
  const [pendingSignupMethod, setPendingSignupMethod] = useState<PrimaryAuthMethod>('EMAIL');
  const [pendingSignupMaskedEmail, setPendingSignupMaskedEmail] = useState('');
  const [pendingSignupQrUrl, setPendingSignupQrUrl] = useState<string | null>(null);
  const [pendingSignupSecret, setPendingSignupSecret] = useState<string | null>(null);
  const [pendingSignupExpiresAt, setPendingSignupExpiresAt] = useState<number>(0);
  const [pendingSignupResendAt, setPendingSignupResendAt] = useState<number>(0);
  const [pendingSignupAttempts, setPendingSignupAttempts] = useState<number>(5);
  const [signupVerifyCode, setSignupVerifyCode] = useState('');
  const [signupBusy, setSignupBusy] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  const [signupRecoveryCodes, setSignupRecoveryCodes] = useState<string[] | null>(null);
  const [pendingSessionActivation, setPendingSessionActivation] =
    useState<PendingSessionActivation | null>(null);
  const [signupCodesCopied, setSignupCodesCopied] = useState(false);
  const [signupCodesSavedAck, setSignupCodesSavedAck] = useState(false);

  // Lost Authenticator Recovery State (Recovery Code -> Re-bind TOTP Secret ONLY)
  const [totpRecoveryStep, setTotpRecoveryStep] = useState<1 | 2 | 3>(1);
  const [totpRecIdentifier, setTotpRecIdentifier] = useState('');
  const [totpRecCodeInput, setTotpRecCodeInput] = useState('');
  const [totpRebindId, setTotpRebindId] = useState<string | null>(null);
  const [totpRecQrUrl, setTotpRecQrUrl] = useState<string | null>(null);
  const [totpRecSecret, setTotpRecSecret] = useState<string | null>(null);
  const [totpRecNewCode, setTotpRecNewCode] = useState('');
  const [totpRecFreshCodes, setTotpRecFreshCodes] = useState<string[] | null>(null);
  const [totpRecSavedAck, setTotpRecSavedAck] = useState(false);
  const [totpRecCopied, setTotpRecCopied] = useState(false);
  const [totpRecBusy, setTotpRecBusy] = useState(false);

  // 4-Step Forgot Password Recovery State (EMAIL accounts only)
  const [resetStep, setResetStep] = useState<1 | 2 | 3 | 4>(1);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetRecoveryId, setResetRecoveryId] = useState<string | null>(null);
  const [resetOtpCode, setResetOtpCode] = useState('');
  const [resetOtpExpiresAt, setResetOtpExpiresAt] = useState<number>(0);
  const [resetResendAt, setResetResendAt] = useState<number>(0);
  const [resetRemainingAttempts, setResetRemainingAttempts] = useState<number>(5);
  const [resetProofToken, setResetProofToken] = useState<string | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [showResetNewPwd, setShowResetNewPwd] = useState(false);
  const [showResetConfirmPwd, setShowResetConfirmPwd] = useState(false);
  const [resetNotice, setResetNotice] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);

  // Shared 1-second tick for OTP expiry & resend cooldown timers
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const needsTimer =
      staffAuthMode === 'otp' ||
      staffAuthMode === 'signup_verify' ||
      (staffAuthMode === 'reset' && resetStep === 2);
    if (!needsTimer) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [staffAuthMode, resetStep]);

  const loginExpirySec = Math.max(0, Math.ceil((loginOtpExpiresAt - nowMs) / 1000));
  const loginResendSec = Math.max(0, Math.ceil((loginResendAt - nowMs) / 1000));
  const signupExpirySec = Math.max(0, Math.ceil((pendingSignupExpiresAt - nowMs) / 1000));
  const signupResendSec = Math.max(0, Math.ceil((pendingSignupResendAt - nowMs) / 1000));
  const resetExpirySec = Math.max(0, Math.ceil((resetOtpExpiresAt - nowMs) / 1000));
  const resetResendSec = Math.max(0, Math.ceil((resetResendAt - nowMs) / 1000));

  const formatCountdown = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const resetPwdEval = useMemo(
    () => evaluatePasswordPolicy(resetNewPassword, resetIdentifier.includes('@') ? resetIdentifier : undefined),
    [resetNewPassword, resetIdentifier]
  );
  const registerPwdEval = useMemo(
    () => evaluatePasswordPolicy(registerPassword, registerEmail.includes('@') ? registerEmail : undefined),
    [registerPassword, registerEmail]
  );
  const claimPwdEval = useMemo(
    () => evaluatePasswordPolicy(loginPassword, loginIdentifier.includes('@') ? loginIdentifier : undefined),
    [loginPassword, loginIdentifier]
  );

  // Onboarding / Re-Verification Fallback Profile State (strictly locked to stored authMethod)
  const [displayName, setDisplayName] = useState('');
  const [department, setDepartment] = useState('Operations');
  const [phone, setPhone] = useState('');
  const [requestedRole, setRequestedRole] = useState<'operator' | 'viewer'>('operator');

  const lockedTwoFactorMethod: TwoFactorMethod =
    userProfile?.authMethod === 'AUTHENTICATOR' ||
    staffUser?.authMethod === 'AUTHENTICATOR' ||
    userProfile?.twoFactorMethod === 'totp'
      ? 'totp'
      : 'email_otp';

  const [totpQrUrl, setTotpQrUrl] = useState<string | null>(null);
  const [totpSecret, setTotpSecret] = useState<string | null>(null);
  const [totpSetupToken, setTotpSetupToken] = useState<string | null>(null);
  const [emailChallengeToken, setEmailChallengeToken] = useState<string | null>(null);
  const [emailPreviewCode, setEmailPreviewCode] = useState<string | null>(null);
  const [emailDeliveryMode, setEmailDeliveryMode] = useState<'smtp' | 'sandbox_direct' | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [busy2FA, setBusy2FA] = useState(false);
  const [submittingProfile, setSubmittingProfile] = useState(false);

  const isSuperUserEmail =
    staffUser?.email?.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();

  const loadAuthStatus = useCallback(async () => {
    setCheckingBackend(true);
    setBackendError(null);
    try {
      const status = await fetchAwsAuthStatus();
      setAuthStatus(status);
      if (!status.superAdminPasswordConfigured) {
        setStaffAuthMode('claim');
        setLoginIdentifier(status.superAdminEmail || SUPER_ADMIN_EMAIL);
      }
    } catch (err) {
      setAuthStatus(null);
      setBackendError(
        extractErrorMessage(
          err,
          'AWS Express backend (/api/*) is unreachable from this host.'
        )
      );
    } finally {
      setCheckingBackend(false);
    }
  }, []);

  useEffect(() => {
    void loadAuthStatus();
  }, [loadAuthStatus]);

  useEffect(() => {
    const syncHashToken = () => {
      const nextToken = readActivationTokenFromUrl();
      if (nextToken) {
        setActivationToken(nextToken);
        setLoginPortal('customer');
        setError(null);
      }
    };
    window.addEventListener('hashchange', syncHashToken);
    window.addEventListener('popstate', syncHashToken);
    return () => {
      window.removeEventListener('hashchange', syncHashToken);
      window.removeEventListener('popstate', syncHashToken);
    };
  }, []);

  useEffect(() => {
    if (staffUser) {
      setDisplayName((prev) => prev || staffUser.displayName || '');
      if (userProfile) {
        setDisplayName(userProfile.displayName || staffUser.displayName || '');
        setDepartment(userProfile.department || 'Operations');
        setPhone(userProfile.phone || '');
      }
    }
  }, [staffUser, userProfile]);

  const initTotpSetup = useCallback(async (user: User) => {
    if (!user.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const bearer = await user.getIdToken();
      const res = await apiFetch('/api/2fa/totp/setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ uid: user.uid, email: user.email }),
      });
      const data = await parseApiJson<{
        qrDataUrl?: string;
        secretBase32?: string;
        setupToken?: string;
      }>(res, '/api/2fa/totp/setup');
      if (!res.ok) throw new Error(data.error || 'Failed to generate authenticator QR code.');
      setTotpQrUrl(data.qrDataUrl || null);
      setTotpSecret(data.secretBase32 || null);
      setTotpSetupToken(data.setupToken || null);
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to initialize authenticator setup.'));
    } finally {
      setBusy2FA(false);
    }
  }, []);

  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (
      staffUser &&
      staffUser.email &&
      (!userProfile || !userProfile.twoFactorVerified) &&
      lockedTwoFactorMethod === 'totp' &&
      !totpSetupToken
    ) {
      void initTotpSetup(staffUser);
    }
  }, [authLoading, profileLoading, staffUser, userProfile, lockedTwoFactorMethod, totpSetupToken, initTotpSetup]);

  const goBackToSignIn = (notice?: string) => {
    setStaffAuthMode('signin');
    setError(null);
    setResetNotice(null);
    setAuthNotice(notice || null);
    setLoginLookup(null);
    setLoginPassword('');
    setLoginTotpCode('');
    setLoginChallengeId(null);
    setLoginOtpCode('');
    setLoginRemainingAttempts(5);
    setResetStep(1);
    setResetRecoveryId(null);
    setResetOtpCode('');
    setResetProofToken(null);
    setResetNewPassword('');
    setResetConfirmPassword('');
    setResetRemainingAttempts(5);
    setPendingSignupId(null);
    setSignupVerifyCode('');
    setSignupRecoveryCodes(null);
    setPendingSessionActivation(null);
    setSignupCodesSavedAck(false);
    setTotpRecoveryStep(1);
    setTotpRebindId(null);
    setTotpRecQrUrl(null);
    setTotpRecSecret(null);
    setTotpRecCodeInput('');
    setTotpRecNewCode('');
    setTotpRecFreshCodes(null);
    setTotpRecSavedAck(false);
  };

  const openForgotPassword = () => {
    setStaffAuthMode('reset');
    setResetStep(1);
    setResetIdentifier(loginIdentifier.trim());
    setResetRecoveryId(null);
    setResetOtpCode('');
    setResetProofToken(null);
    setResetNewPassword('');
    setResetConfirmPassword('');
    setResetRemainingAttempts(5);
    setResetNotice(null);
    setAuthNotice(null);
    setError(null);
  };

  const openTotpRecovery = () => {
    setStaffAuthMode('totp_recovery');
    setTotpRecoveryStep(1);
    setTotpRecIdentifier(loginIdentifier.trim());
    setTotpRecCodeInput('');
    setTotpRebindId(null);
    setTotpRecQrUrl(null);
    setTotpRecSecret(null);
    setTotpRecNewCode('');
    setTotpRecFreshCodes(null);
    setTotpRecSavedAck(false);
    setAuthNotice(null);
    setError(null);
  };

  // Sign-In Step 1: Lookup stored authMethod by identifier
  const handleLookupIdentifier = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = loginIdentifier.trim().toLowerCase();
    if (!cleanId) {
      setError('Enter your registered email address or username.');
      return;
    }
    setSigningIn(true);
    setError(null);
    setAuthNotice(null);
    try {
      const lookup = await lookupLoginMethod(cleanId);
      setLoginLookup(lookup);
      setLoginPassword('');
      setLoginTotpCode('');
    } catch (err) {
      setError(extractErrorMessage(err, 'Invalid credentials.'));
    } finally {
      setSigningIn(false);
    }
  };

  // Sign-In Step 2A (EMAIL) or First-Run Super Admin Claim
  const handleEmailSignInOrClaimSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSigningIn(true);
    setError(null);
    setAuthNotice(null);
    try {
      const cleanId = loginIdentifier.trim().toLowerCase();
      const challenge =
        staffAuthMode === 'claim'
          ? await claimSuperAdminWithAwsPassword({
              email: cleanId,
              password: loginPassword,
              displayName: registerName.trim() || 'Super User',
            })
          : await signInWithAwsPassword(cleanId, loginPassword);

      const now = Date.now();
      setLoginPassword('');
      setLoginChallengeId(challenge.challengeId);
      setLoginMaskedEmail(challenge.maskedEmail);
      setLoginOtpExpiresAt(now + challenge.expiresInSeconds * 1000);
      setLoginResendAt(now + challenge.resendCooldownSeconds * 1000);
      setLoginRemainingAttempts(challenge.maxAttempts);
      setLoginOtpCode('');
      setNowMs(now);
      setStaffAuthMode('otp');
    } catch (err) {
      setError(extractErrorMessage(err, 'Authentication failed. Please check your credentials and try again.'));
    } finally {
      setSigningIn(false);
    }
  };

  // Sign-In Step 2B (AUTHENTICATOR ONLY)
  const handleAuthenticatorSignInSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = loginIdentifier.trim().toLowerCase();
    if (!/^\d{6}$/.test(loginTotpCode)) {
      setError('Enter the full 6-digit code from your authenticator app.');
      return;
    }
    setSigningIn(true);
    setError(null);
    setAuthNotice(null);
    try {
      await signInWithAwsAuthenticator(cleanId, loginTotpCode);
      setLoginTotpCode('');
    } catch (err) {
      setError(extractErrorMessage(err, 'Invalid authenticator verification code.'));
    } finally {
      setSigningIn(false);
    }
  };

  const handleVerifyLoginOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginChallengeId) {
      setError('Verification session expired. Please sign in again.');
      return;
    }
    if (!/^\d{6}$/.test(loginOtpCode)) {
      setError('Enter the full 6-digit verification code.');
      return;
    }
    setVerifyingLoginOtp(true);
    setError(null);
    try {
      await verifyLoginOtp(loginChallengeId, loginOtpCode);
      setLoginChallengeId(null);
      setLoginOtpCode('');
    } catch (err) {
      const typedErr = err as Error & { remainingAttempts?: number; sessionInvalidated?: boolean };
      if (typeof typedErr.remainingAttempts === 'number') {
        setLoginRemainingAttempts(typedErr.remainingAttempts);
      }
      if (typedErr.sessionInvalidated) {
        setLoginChallengeId(null);
        setLoginOtpCode('');
      }
      setError(extractErrorMessage(err, 'Verification code is invalid or expired.'));
    } finally {
      setVerifyingLoginOtp(false);
    }
  };

  const handleResendLoginOtp = async () => {
    if (!loginChallengeId || loginResendSec > 0) return;
    setResendingLoginOtp(true);
    setError(null);
    try {
      const challenge = await resendLoginOtp(loginChallengeId);
      const now = Date.now();
      setLoginChallengeId(challenge.challengeId);
      setLoginMaskedEmail(challenge.maskedEmail);
      setLoginOtpExpiresAt(now + challenge.expiresInSeconds * 1000);
      setLoginResendAt(now + challenge.resendCooldownSeconds * 1000);
      setLoginRemainingAttempts(challenge.maxAttempts);
      setLoginOtpCode('');
      setNowMs(now);
      setAuthNotice('A new 6-digit verification code has been emailed. Previous codes are now invalid.');
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to resend verification code.'));
    } finally {
      setResendingLoginOtp(false);
    }
  };

  // Strict Sign-Up Step 1: Validate chosen single method and stage pending registration
  const handleStartSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setAuthNotice(null);

    if (!signupMethod) {
      setError('Please select exactly one authentication method: Email Verification or Authenticator App.');
      return;
    }
    if (signupMethod === 'EMAIL') {
      if (!registerPwdEval.valid) {
        setError(registerPwdEval.firstError || 'Password does not meet security requirements.');
        return;
      }
      if (registerPassword !== registerConfirmPassword) {
        setError('Password and confirmation password do not match.');
        return;
      }
    }

    setSignupBusy(true);
    try {
      const started = await startAwsSignup({
        email: registerEmail.trim().toLowerCase(),
        username: registerUsername.trim() || undefined,
        displayName: registerName.trim() || undefined,
        department: registerDepartment.trim() || 'Operations',
        phone: registerPhone.trim() || undefined,
        requestedRole: registerRole,
        authMethod: signupMethod,
        ...(signupMethod === 'EMAIL'
          ? { password: registerPassword, confirmPassword: registerConfirmPassword }
          : {}),
      });

      const now = Date.now();
      setRegisterPassword('');
      setRegisterConfirmPassword('');
      setPendingSignupId(started.signupId);
      setPendingSignupMethod(started.authMethod);
      setPendingSignupAttempts(started.maxAttempts);
      setSignupVerifyCode('');
      setPendingSignupExpiresAt(now + started.expiresInSeconds * 1000);
      setNowMs(now);

      if (started.authMethod === 'AUTHENTICATOR') {
        setPendingSignupQrUrl(started.qrDataUrl);
        setPendingSignupSecret(started.secretBase32);
        setPendingSignupMaskedEmail('');
        setPendingSignupResendAt(now);
      } else {
        setPendingSignupQrUrl(null);
        setPendingSignupSecret(null);
        setPendingSignupMaskedEmail(started.maskedEmail);
        setPendingSignupResendAt(now + started.resendCooldownSeconds * 1000);
      }
      setStaffAuthMode('signup_verify');
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to start account registration.'));
    } finally {
      setSignupBusy(false);
    }
  };

  const handleResendSignupOtp = async () => {
    if (!pendingSignupId || pendingSignupMethod !== 'EMAIL' || signupResendSec > 0) return;
    setSignupBusy(true);
    setError(null);
    try {
      const res = await resendAwsSignupOtp(pendingSignupId);
      const now = Date.now();
      setPendingSignupMaskedEmail(res.maskedEmail);
      setPendingSignupExpiresAt(now + res.expiresInSeconds * 1000);
      setPendingSignupResendAt(now + res.resendCooldownSeconds * 1000);
      setSignupVerifyCode('');
      setNowMs(now);
      setAuthNotice('A new verification code has been emailed. Previous codes are now invalid.');
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to resend verification code.'));
    } finally {
      setSignupBusy(false);
    }
  };

  const handleVerifySignup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingSignupId) {
      setError('Sign-up session expired. Please register again.');
      return;
    }
    if (!/^\d{6}$/.test(signupVerifyCode)) {
      setError('Enter the full 6-digit verification code.');
      return;
    }
    setSignupBusy(true);
    setError(null);
    try {
      const defer = pendingSignupMethod === 'AUTHENTICATOR';
      const result = await verifyAwsSignup({
        signupId: pendingSignupId,
        code: signupVerifyCode,
        credentialType: pendingSignupMethod,
        deferSessionActivate: defer,
      });

      setSignupVerifyCode('');
      if (pendingSignupMethod === 'AUTHENTICATOR' && result.recoveryCodes?.length) {
        setSignupRecoveryCodes(result.recoveryCodes);
        setPendingSessionActivation(result.pendingActivation);
        setSignupCodesSavedAck(false);
        setStaffAuthMode('signup_recovery_codes');
      }
    } catch (err) {
      const typedErr = err as Error & { remainingAttempts?: number; sessionInvalidated?: boolean };
      if (typeof typedErr.remainingAttempts === 'number') {
        setPendingSignupAttempts(typedErr.remainingAttempts);
      }
      if (typedErr.sessionInvalidated) {
        setPendingSignupId(null);
        setSignupVerifyCode('');
      }
      setError(extractErrorMessage(err, 'Verification code is invalid or expired.'));
    } finally {
      setSignupBusy(false);
    }
  };

  const downloadCodesTextFile = (codes: string[], filename: string) => {
    const content = [
      `${COMPANY_NAME} — UConnect Authenticator Recovery Codes`,
      `Generated: ${new Date().toISOString()}`,
      '',
      'Each code can be used ONCE only to bind a new Authenticator device.',
      'Store these codes safely offline:',
      '',
      ...codes.map((c, idx) => `${idx + 1}. ${c}`),
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  // Lost Authenticator Recovery Step 1: Verify single-use recovery code -> return new QR
  const handleTotpRecoveryStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!totpRecIdentifier.trim() || !totpRecCodeInput.trim()) {
      setError('Enter your email/username and a valid recovery code.');
      return;
    }
    setTotpRecBusy(true);
    setError(null);
    try {
      const res = await startAuthenticatorRecovery({
        identifier: totpRecIdentifier.trim().toLowerCase(),
        recoveryCode: totpRecCodeInput.trim(),
      });
      setTotpRebindId(res.rebindId);
      setTotpRecQrUrl(res.qrDataUrl);
      setTotpRecSecret(res.secretBase32);
      setTotpRecCodeInput('');
      setTotpRecNewCode('');
      setTotpRecoveryStep(2);
    } catch (err) {
      setError(extractErrorMessage(err, 'Invalid credentials or recovery code.'));
    } finally {
      setTotpRecBusy(false);
    }
  };

  // Lost Authenticator Recovery Step 2: Confirm new TOTP -> save secret & issue fresh recovery codes
  const handleTotpRecoveryComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!totpRebindId || !/^\d{6}$/.test(totpRecNewCode)) {
      setError('Enter the 6-digit code from your newly bound authenticator app.');
      return;
    }
    setTotpRecBusy(true);
    setError(null);
    try {
      const res = await completeAuthenticatorRecovery({
        rebindId: totpRebindId,
        totpCode: totpRecNewCode,
      });
      setTotpRecNewCode('');
      setTotpRecFreshCodes(res.recoveryCodes);
      setTotpRecSavedAck(false);
      setTotpRecoveryStep(3);
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to verify code from new authenticator app.'));
    } finally {
      setTotpRecBusy(false);
    }
  };

  // Forgot Password Handlers (EMAIL accounts only)
  const handleResetStep1Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = resetIdentifier.trim();
    if (!cleanId) {
      setError('Enter your registered email address or username.');
      return;
    }
    setResetBusy(true);
    setError(null);
    setResetNotice(null);
    try {
      const result = await requestAwsPasswordReset(cleanId);
      const now = Date.now();
      setResetRecoveryId(result.recoveryId);
      setResetOtpExpiresAt(now + result.expiresInSeconds * 1000);
      setResetResendAt(now + result.resendCooldownSeconds * 1000);
      setResetRemainingAttempts(result.maxAttempts);
      setResetOtpCode('');
      setNowMs(now);
      setResetNotice(result.message);
      setResetStep(2);
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to start password recovery.'));
    } finally {
      setResetBusy(false);
    }
  };

  const handleResetResendOtp = async () => {
    if (!resetRecoveryId || resetResendSec > 0) return;
    setResetBusy(true);
    setError(null);
    try {
      const result = await resendAwsPasswordResetOtp(resetRecoveryId);
      const now = Date.now();
      setResetOtpExpiresAt(now + result.expiresInSeconds * 1000);
      setResetResendAt(now + result.resendCooldownSeconds * 1000);
      setResetRemainingAttempts(5);
      setResetOtpCode('');
      setNowMs(now);
      setResetNotice(result.message);
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to resend verification code.'));
    } finally {
      setResetBusy(false);
    }
  };

  const handleResetStep2VerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetRecoveryId) {
      setError('Recovery session expired. Please start again.');
      return;
    }
    if (!/^\d{6}$/.test(resetOtpCode)) {
      setError('Enter the full 6-digit verification code.');
      return;
    }
    setResetBusy(true);
    setError(null);
    try {
      const result = await verifyAwsPasswordResetOtp(resetRecoveryId, resetOtpCode);
      setResetProofToken(result.resetProofToken);
      setResetNotice('Identity verified. Create a strong new password below.');
      setResetStep(3);
    } catch (err) {
      const typedErr = err as Error & { remainingAttempts?: number; sessionInvalidated?: boolean };
      if (typeof typedErr.remainingAttempts === 'number') {
        setResetRemainingAttempts(typedErr.remainingAttempts);
      }
      if (typedErr.sessionInvalidated) {
        setResetRecoveryId(null);
        setResetOtpCode('');
      }
      setError(extractErrorMessage(err, 'Incorrect or expired verification code.'));
    } finally {
      setResetBusy(false);
    }
  };

  const handleResetStep3SavePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetRecoveryId || !resetProofToken) {
      setError('Verification session expired. Please restart password recovery.');
      return;
    }
    if (!resetPwdEval.valid) {
      setError(resetPwdEval.firstError || 'Password does not meet security requirements.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setError('New password and confirmation password do not match.');
      return;
    }
    setResetBusy(true);
    setError(null);
    try {
      const result = await confirmAwsPasswordReset({
        recoveryId: resetRecoveryId,
        resetProofToken,
        newPassword: resetNewPassword,
        confirmPassword: resetConfirmPassword,
      });
      setResetNewPassword('');
      setResetConfirmPassword('');
      setResetProofToken(null);
      setResetRecoveryId(null);
      setResetNotice(result.message);
      setResetStep(4);
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to update password.'));
    } finally {
      setResetBusy(false);
    }
  };

  // Fallback Two-Step Re-Verification (if Super User reset 2FA on an existing account)
  const handleSendEmailOtp = async () => {
    if (!staffUser?.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const bearer = await staffUser.getIdToken();
      const res = await apiFetch('/api/2fa/email/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ uid: staffUser.uid, email: staffUser.email }),
      });
      const data = await parseApiJson<{
        challengeToken?: string;
        deliveryMode?: 'smtp' | 'sandbox_direct';
        verificationCodePreview?: string;
      }>(res, '/api/2fa/email/send');
      if (!res.ok) throw new Error(data.error || 'Failed to issue email verification code.');
      setEmailChallengeToken(data.challengeToken || null);
      setEmailDeliveryMode(data.deliveryMode || null);
      setEmailPreviewCode(data.verificationCodePreview || null);
      setOtpCode('');
    } catch (err) {
      setError(extractErrorMessage(err, 'Failed to send verification code.'));
    } finally {
      setBusy2FA(false);
    }
  };

  const handleCompleteTwoStepVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!staffUser?.email) return;

    const validationError = validateUserOnboarding({ displayName, department, phone });
    if (validationError) {
      setError(validationError);
      return;
    }

    const cleanedCode = otpCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanedCode)) {
      setError('Enter the 6-digit verification code to finish account verification.');
      return;
    }

    setSubmittingProfile(true);
    setError(null);

    try {
      const bearer = await staffUser.getIdToken();
      let proofToken = '';
      if (lockedTwoFactorMethod === 'totp') {
        if (!totpSetupToken) throw new Error('Authenticator setup session expired. Regenerate QR code.');
        const res = await apiFetch('/api/2fa/totp/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            uid: staffUser.uid,
            email: staffUser.email,
            code: cleanedCode,
            setupToken: totpSetupToken,
          }),
        });
        const data = await parseApiJson<{ proofToken?: string }>(res, '/api/2fa/totp/verify');
        if (!res.ok || !data.proofToken) {
          throw new Error(data.error || 'Authenticator code verification failed.');
        }
        proofToken = data.proofToken;
      } else {
        if (!emailChallengeToken) throw new Error('Request an email verification code first.');
        const res = await apiFetch('/api/2fa/email/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`,
          },
          body: JSON.stringify({
            uid: staffUser.uid,
            email: staffUser.email,
            code: cleanedCode,
            challengeToken: emailChallengeToken,
          }),
        });
        const data = await parseApiJson<{ proofToken?: string }>(res, '/api/2fa/email/verify');
        if (!res.ok || !data.proofToken) {
          throw new Error(data.error || 'Email verification code failed.');
        }
        proofToken = data.proofToken;
      }

      const cleanName = sanitizeString(displayName, FIELD_LIMITS.displayNameMax);
      const cleanDept = sanitizeString(department, FIELD_LIMITS.departmentMax);
      const cleanPhone = sanitizeString(phone, FIELD_LIMITS.phoneMax);

      if (!userProfile) {
        const assignedRole = isSuperUserEmail ? 'super_admin' : requestedRole;
        const nowIso = new Date().toISOString();
        try {
          await setDoc(doc(db, 'users', staffUser.uid), {
            uid: staffUser.uid,
            email: staffUser.email,
            displayName: cleanName,
            department: cleanDept,
            phone: cleanPhone,
            role: assignedRole,
            accountStatus: 'active',
            twoFactorVerified: true,
            twoFactorMethod: lockedTwoFactorMethod,
            twoFactorEnrolledAt: serverTimestamp(),
            twoFactorProofToken: proofToken,
            canAccessSalesOrder: isSuperUserEmail || assignedRole === 'operator',
            salesOrderAccessUpdatedBy: isSuperUserEmail ? staffUser.email : 'system_onboarding',
            salesOrderAccessUpdatedAt: nowIso,
            canEditCustomerMaster: isSuperUserEmail,
            customerMasterAccessUpdatedBy: isSuperUserEmail ? staffUser.email : '',
            customerMasterAccessUpdatedAt: isSuperUserEmail ? nowIso : '',
            canEditItemMaster: isSuperUserEmail,
            itemMasterAccessUpdatedBy: isSuperUserEmail ? staffUser.email : '',
            itemMasterAccessUpdatedAt: isSuperUserEmail ? nowIso : '',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleDatabaseError(err, OperationType.CREATE, `users/${staffUser.uid}`);
        }

        await recordAuditLog({
          actorUid: staffUser.uid,
          actorEmail: staffUser.email,
          actorName: cleanName,
          action: 'USER_CREATED_2FA',
          targetType: 'user',
          targetId: staffUser.uid,
          summary: `Account created and verified via ${lockedTwoFactorMethod === 'totp' ? 'Authenticator TOTP' : 'Email OTP'} (${assignedRole})`,
        });
      } else {
        try {
          await updateDoc(doc(db, 'users', staffUser.uid), {
            displayName: cleanName,
            department: cleanDept,
            phone: cleanPhone,
            twoFactorVerified: true,
            twoFactorMethod: lockedTwoFactorMethod,
            twoFactorEnrolledAt: serverTimestamp(),
            twoFactorProofToken: proofToken,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleDatabaseError(err, OperationType.UPDATE, `users/${staffUser.uid}`);
        }

        await recordAuditLog({
          actorUid: staffUser.uid,
          actorEmail: staffUser.email,
          action: 'USER_CREATED_2FA',
          targetType: 'user',
          targetId: staffUser.uid,
          summary: `Completed 2-step re-verification via ${lockedTwoFactorMethod === 'totp' ? 'Authenticator TOTP' : 'Email OTP'}`,
        });
      }

      onProfileReady();
    } catch (err) {
      setError(extractErrorMessage(err, 'Unable to complete verification.'));
    } finally {
      setSubmittingProfile(false);
    }
  };

  if (authLoading || profileLoading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-xl p-8 space-y-4">
          <div className="h-5 w-36 bg-slate-200 rounded animate-pulse" />
          <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
          <div className="h-11 w-full bg-slate-100 rounded-lg animate-pulse mt-4" />
        </div>
      </div>
    );
  }

  // Suspended Account Gate
  if (staffUser && userProfile && userProfile.accountStatus === 'suspended') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="flex items-start gap-4">
            <div className="p-2.5 rounded-lg bg-red-50 text-red-700 shrink-0">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-xl font-semibold text-slate-900">Account Suspended</h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                Access for <span className="font-mono text-slate-900">{userProfile.email}</span> has been suspended by the Super User ({SUPER_ADMIN_EMAIL}). Order operations are restricted until reactivated.
              </p>
            </div>
          </div>
          <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-4">
            <span className="text-xs text-slate-500">
              Role: {userProfile.role.replace('_', ' ')} · Status: suspended
            </span>
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Pending Approval Guard (defensive)
  if (staffUser && userProfile && userProfile.accountStatus === 'pending_approval') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="flex items-start gap-4">
            <div className="p-2.5 rounded-lg bg-amber-50 text-amber-700 shrink-0">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h1 className="text-xl font-semibold text-slate-900">Account Pending Activation</h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                Your account (<span className="font-mono text-slate-900">{userProfile.email}</span>) is verified and awaiting Super User activation ({SUPER_ADMIN_EMAIL}).
              </p>
            </div>
          </div>
          <div className="pt-4 border-t border-slate-200 flex items-center justify-end">
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Unauthenticated Sign-In / Sign-Up Gate — Botanical Frosted Glass Theme
  if (!staffUser) {
    const authHeaderTitle =
      staffAuthMode === 'claim'
        ? 'First-Run Super Admin Setup'
        : staffAuthMode === 'register'
          ? 'Create Staff Account'
          : staffAuthMode === 'signup_verify'
            ? pendingSignupMethod === 'AUTHENTICATOR'
              ? 'Bind Authenticator App'
              : 'Verify Your Email'
            : staffAuthMode === 'signup_recovery_codes'
              ? 'Save Recovery Codes'
              : staffAuthMode === 'otp'
                ? 'Verify Your Identity'
                : staffAuthMode === 'totp_recovery'
                  ? totpRecoveryStep === 1
                    ? 'Lost Authenticator Recovery'
                    : totpRecoveryStep === 2
                      ? 'Bind New Authenticator'
                      : 'New Recovery Codes'
                  : staffAuthMode === 'reset'
                    ? resetStep === 1
                      ? 'Forgot Password'
                      : resetStep === 2
                        ? 'Enter Verification Code'
                        : resetStep === 3
                          ? 'Create New Password'
                          : 'Password Updated'
                    : 'Sign in to continue';

    const authHeaderSubtitle =
      staffAuthMode === 'claim'
        ? `Claim initial password access for Super User (${SUPER_ADMIN_EMAIL}). Email OTP verification is mandatory.`
        : staffAuthMode === 'register'
          ? 'Choose exactly one primary authentication method and verify it before your account is created.'
          : staffAuthMode === 'signup_verify'
            ? pendingSignupMethod === 'AUTHENTICATOR'
              ? 'Scan the QR code below in your authenticator app and enter the 6-digit code to create your account.'
              : `Enter the single-use 6-digit code sent to ${pendingSignupMaskedEmail} to complete sign-up.`
            : staffAuthMode === 'signup_recovery_codes'
              ? 'Your account uses Authenticator App sign-in only. Save these one-time recovery codes offline—they are shown once.'
              : staffAuthMode === 'otp'
                ? `Enter the single-use 6-digit code sent to ${loginMaskedEmail}.`
                : staffAuthMode === 'totp_recovery'
                  ? totpRecoveryStep === 1
                    ? 'Use one of your saved one-time recovery codes to bind a replacement authenticator device.'
                    : totpRecoveryStep === 2
                      ? 'Scan the new QR code in your authenticator app and enter the 6-digit code to re-bind.'
                      : 'All prior sessions were signed out. Save your fresh recovery codes before signing in.'
                  : staffAuthMode === 'reset'
                    ? resetStep === 1
                      ? 'Enter your registered email address or username to receive a password recovery code.'
                      : resetStep === 2
                        ? 'Enter the 6-digit code sent to the verified email associated with your account.'
                        : resetStep === 3
                          ? 'Choose a strong password that meets all Ultra Aluminium security rules.'
                          : 'Your account is secured and all prior sessions have been signed out.'
                    : loginLookup
                      ? loginLookup.authMethod === 'AUTHENTICATOR'
                        ? 'Enter the 6-digit verification code from your registered Authenticator App.'
                        : 'Enter your account password to receive a single-use email verification code.'
                      : 'Enter your registered email address or username to continue.';

    return (
      <div className="min-h-screen uconnect-canvas flex flex-col justify-center p-5 sm:p-8 overflow-hidden relative">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="ambient-aura-emerald w-[560px] h-[560px] rounded-full absolute -top-24 right-[8%] blur-3xl opacity-85" />
          <div className="ambient-aura-lime w-[480px] h-[480px] rounded-full absolute bottom-[-120px] right-[26%] blur-3xl opacity-80" />
          <div className="ambient-aura-sunshine w-[420px] h-[420px] rounded-full absolute top-[35%] -left-24 blur-3xl opacity-75" />

          <div className="hidden lg:grid grid-cols-3 gap-2.5 absolute top-14 right-16 opacity-60 rotate-6">
            {Array.from({ length: 9 }).map((_, idx) => (
              <div key={idx} className="w-16 h-16 rounded-2xl glass-tile" />
            ))}
          </div>
        </div>

        <div className="relative z-10 max-w-5xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          <div className="lg:col-span-7 glass-card rounded-3xl p-8 lg:p-10 flex flex-col justify-between relative overflow-hidden">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-10 -right-10 w-64 h-64 rounded-full ambient-aura-emerald blur-2xl opacity-70"
            />
            <div
              aria-hidden="true"
              className="hidden sm:flex pointer-events-none absolute top-10 right-8 w-24 h-24 rounded-3xl glass-tile rotate-12 items-center justify-center"
            >
              <LogoMark size="md" className="-rotate-12" />
            </div>

            <div className="relative z-10 space-y-6">
              <div className="flex items-center gap-3.5">
                <LogoMark size="lg" />
                <div className="flex flex-col">
                  <span className="font-display text-lg font-bold text-slate-900 tracking-tight leading-tight">
                    U<span className="text-blue-700">Connect</span>
                  </span>
                  <span className="text-xs text-slate-500">{COMPANY_NAME}</span>
                </div>
              </div>

              <div className="space-y-3 sm:pr-28">
                <h1 className="font-display text-3xl sm:text-4xl font-bold text-slate-900 tracking-tight leading-[1.12] text-balance">
                  Order fulfillment and governance built for <span className="text-blue-600">growth</span>.
                </h1>
                <p className="text-sm sm:text-base text-slate-600 leading-relaxed max-w-xl">
                  Centralize commercial order pipelines, enforce single-method verified staff access, and manage organizational permissions from a unified Super User console.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5 pt-2">
                <div className="glass-card rounded-2xl p-4 space-y-2.5">
                  <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">Strict Primary Auth</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Every account chooses Email OTP or Authenticator TOTP exclusively.
                    </p>
                  </div>
                </div>
                <div className="glass-card rounded-2xl p-4 space-y-2.5">
                  <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center">
                    <Smartphone className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">Verified Sign-Up</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Accounts activate only after confirmed verification or QR TOTP binding.
                    </p>
                  </div>
                </div>
                <div className="glass-card rounded-2xl p-4 space-y-2.5">
                  <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center">
                    <ShieldCheck className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">Super Control</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Role delegation, module permissions, and immutable audit oversight.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            <div className="relative z-10 pt-6 text-xs text-slate-500">
              Designated Super User: <span className="font-mono text-slate-700">{SUPER_ADMIN_EMAIL}</span>
            </div>
          </div>

          <div className="lg:col-span-5 glass-panel rounded-3xl p-6 sm:p-8 flex flex-col justify-center space-y-5">
            {/* Separate Portal Switcher */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100/90 border border-slate-200/80 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => {
                  setLoginPortal('customer');
                  setError(null);
                  if (typeof window !== 'undefined') window.history.replaceState(null, '', '#customer-portal');
                }}
                className={`py-2 px-3 rounded-lg transition-all whitespace-nowrap ${
                  loginPortal === 'customer'
                    ? 'bg-white text-emerald-800 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Customer Portal
              </button>
              <button
                type="button"
                onClick={() => {
                  setLoginPortal('internal');
                  setError(null);
                  if (typeof window !== 'undefined') window.history.replaceState(null, '', '#internal-login');
                }}
                className={`py-2 px-3 rounded-lg transition-all whitespace-nowrap ${
                  loginPortal === 'internal'
                    ? 'bg-white text-blue-800 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Internal Staff Login
              </button>
            </div>

            {loginPortal === 'customer' ? (
              activationToken ? (
                <CustomerActivationWizard
                  token={activationToken}
                  onAuthenticated={(session) => {
                    setActivationToken(null);
                    onCustomerAuthenticated(session);
                  }}
                  onBackToLogin={() => {
                    setActivationToken(null);
                    if (typeof window !== 'undefined') {
                      window.history.replaceState(null, '', `${window.location.pathname}#customer-portal`);
                    }
                  }}
                />
              ) : (
                <CustomerAuthPortal
                  onAuthenticated={onCustomerAuthenticated}
                  onSwitchToInternal={() => {
                    setLoginPortal('internal');
                    setError(null);
                  }}
                />
              )
            ) : (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-blue-700">
                    <Lock className="w-4 h-4" />
                    <span>Internal Staff · Single-Method Verification</span>
                  </div>
                  <h2 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
                    {authHeaderTitle}
                  </h2>
                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                    {authHeaderSubtitle}
                  </p>
                </div>

                {backendError && (
                  <div className="p-3.5 rounded-xl bg-amber-50/95 border border-amber-300 text-xs text-amber-900 space-y-2">
                    <div className="font-semibold flex items-center gap-1.5">
                      <ShieldAlert className="w-4 h-4 shrink-0 text-amber-700" />
                      <span>Express API Backend Unreachable</span>
                    </div>
                    <p className="leading-relaxed">{backendError}</p>
                    <button
                      type="button"
                      onClick={() => void loadAuthStatus()}
                      disabled={checkingBackend}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold hover:bg-amber-100/60 disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${checkingBackend ? 'animate-spin' : ''}`} />
                      <span>{checkingBackend ? 'Checking...' : 'Retry Connection'}</span>
                    </button>
                  </div>
                )}

                {authStatus && !authStatus.twoFactorEmailEnabled && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900">
                    Outbound email delivery (<code className="font-mono">SMTP_HOST</code>/<code className="font-mono">USER</code>/<code className="font-mono">PASS</code>) is not configured. Email Verification accounts require SMTP; Authenticator App sign-up works offline via TOTP.
                  </div>
                )}

                {(staffAuthMode === 'signin' || staffAuthMode === 'register' || staffAuthMode === 'claim') && (
                  <div className="flex flex-wrap gap-1.5 text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => goBackToSignIn()}
                      className={`px-3 py-1.5 rounded-lg border transition-colors ${
                        staffAuthMode === 'signin'
                          ? 'bg-blue-50 border-blue-200 text-blue-800'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      Sign In
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStaffAuthMode('register');
                        setError(null);
                        setAuthNotice(null);
                      }}
                      className={`px-3 py-1.5 rounded-lg border transition-colors ${
                        staffAuthMode === 'register'
                          ? 'bg-blue-50 border-blue-200 text-blue-800'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      Register Staff
                    </button>
                    {authStatus && !authStatus.superAdminPasswordConfigured && (
                      <button
                        type="button"
                        onClick={() => {
                          setStaffAuthMode('claim');
                          setLoginIdentifier(authStatus.superAdminEmail || SUPER_ADMIN_EMAIL);
                          setError(null);
                          setAuthNotice(null);
                        }}
                        className={`px-3 py-1.5 rounded-lg border transition-colors ${
                          staffAuthMode === 'claim'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        Super Admin Setup
                      </button>
                    )}
                  </div>
                )}

                {error && (
                  <div role="alert" className="p-3.5 rounded-xl bg-red-50/90 border border-red-200 text-xs text-red-700 leading-relaxed">
                    {error}
                  </div>
                )}

                {authNotice && (
                  <div className="p-3.5 rounded-xl bg-blue-50/90 border border-blue-200 text-xs text-blue-800 leading-relaxed">
                    {authNotice}
                  </div>
                )}

                {resetNotice && staffAuthMode === 'reset' && (
                  <div className="p-3.5 rounded-xl bg-emerald-50/90 border border-emerald-200 text-xs text-emerald-800 leading-relaxed">
                    {resetNotice}
                  </div>
                )}

                {/* STRICT SIGN-UP STEP 1: Profile + Mandatory Single-Method Selector */}
                {staffAuthMode === 'register' && (
                  <form onSubmit={(e) => void handleStartSignup(e)} className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="reg-fullname" className="block text-xs font-medium text-slate-700 mb-1">
                          Full Name
                        </label>
                        <input
                          id="reg-fullname"
                          type="text"
                          required
                          minLength={FIELD_LIMITS.displayNameMin}
                          maxLength={FIELD_LIMITS.displayNameMax}
                          value={registerName}
                          onChange={(e) => setRegisterName(e.target.value)}
                          placeholder="Alex Mercer"
                          className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label htmlFor="reg-username" className="block text-xs font-medium text-slate-700 mb-1">
                          Username (Optional)
                        </label>
                        <input
                          id="reg-username"
                          type="text"
                          maxLength={40}
                          value={registerUsername}
                          onChange={(e) => setRegisterUsername(e.target.value)}
                          placeholder="alex.mercer"
                          className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    </div>

                    <div>
                      <label htmlFor="reg-email" className="block text-xs font-medium text-slate-700 mb-1">
                        Corporate Email
                      </label>
                      <input
                        id="reg-email"
                        type="email"
                        required
                        autoComplete="email"
                        value={registerEmail}
                        onChange={(e) => setRegisterEmail(e.target.value)}
                        placeholder="name@ultraaluminium.com"
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label htmlFor="reg-dept" className="block text-xs font-medium text-slate-700 mb-1">
                          Department
                        </label>
                        <input
                          id="reg-dept"
                          type="text"
                          required
                          minLength={FIELD_LIMITS.departmentMin}
                          maxLength={FIELD_LIMITS.departmentMax}
                          value={registerDepartment}
                          onChange={(e) => setRegisterDepartment(e.target.value)}
                          className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                      <div>
                        <label htmlFor="reg-role" className="block text-xs font-medium text-slate-700 mb-1">
                          Initial Role
                        </label>
                        <select
                          id="reg-role"
                          value={registerRole}
                          onChange={(e) => setRegisterRole(e.target.value as 'operator' | 'viewer')}
                          className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        >
                          <option value="operator">Sales Executive</option>
                          <option value="viewer">Other Staff User</option>
                        </select>
                      </div>
                    </div>

                    <div>
                      <label htmlFor="reg-phone" className="block text-xs font-medium text-slate-700 mb-1">
                        Contact Phone (Optional)
                      </label>
                      <input
                        id="reg-phone"
                        type="tel"
                        maxLength={FIELD_LIMITS.phoneMax}
                        value={registerPhone}
                        onChange={(e) => setRegisterPhone(e.target.value)}
                        placeholder="+94 77 123 4567"
                        className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    {/* Mandatory Mutually Exclusive Primary Auth Method Picker */}
                    <div className="space-y-1.5 pt-1">
                      <span className="block text-xs font-semibold text-slate-800">
                        Choose ONE Sign-In Method (Required)
                      </span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="Primary authentication method">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={signupMethod === 'EMAIL'}
                          onClick={() => {
                            setSignupMethod('EMAIL');
                            setError(null);
                          }}
                          className={`p-3 rounded-xl border text-left transition-all ${
                            signupMethod === 'EMAIL'
                              ? 'border-blue-600 bg-blue-50/90 ring-2 ring-blue-500/30'
                              : 'border-slate-200 bg-white hover:border-slate-300'
                          }`}
                        >
                          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                            <Mail className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                            <span>Email Verification</span>
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1 leading-snug">
                            Password + 6-digit email verification code.
                          </p>
                        </button>

                        <button
                          type="button"
                          role="radio"
                          aria-checked={signupMethod === 'AUTHENTICATOR'}
                          onClick={() => {
                            setSignupMethod('AUTHENTICATOR');
                            setRegisterPassword('');
                            setRegisterConfirmPassword('');
                            setError(null);
                          }}
                          className={`p-3 rounded-xl border text-left transition-all ${
                            signupMethod === 'AUTHENTICATOR'
                              ? 'border-indigo-600 bg-indigo-50/90 ring-2 ring-indigo-500/30'
                              : 'border-slate-200 bg-white hover:border-slate-300'
                          }`}
                        >
                          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                            <Smartphone className="w-3.5 h-3.5 text-indigo-700 shrink-0" />
                            <span>Authenticator App</span>
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1 leading-snug">
                            TOTP QR code only. No password set.
                          </p>
                        </button>
                      </div>
                    </div>

                    {signupMethod === 'EMAIL' && (
                      <div className="space-y-2.5 pt-1">
                        <div>
                          <label htmlFor="reg-password" className="block text-xs font-medium text-slate-700 mb-1">
                            Password (min 12 chars)
                          </label>
                          <div className="relative">
                            <input
                              id="reg-password"
                              type={showRegisterPwd ? 'text' : 'password'}
                              required
                              autoComplete="new-password"
                              minLength={12}
                              value={registerPassword}
                              onChange={(e) => setRegisterPassword(e.target.value)}
                              placeholder="••••••••••••"
                              className="w-full px-3.5 py-2 pr-10 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                            <button
                              type="button"
                              onClick={() => setShowRegisterPwd((v) => !v)}
                              aria-label={showRegisterPwd ? 'Hide password' : 'Show password'}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-900"
                            >
                              {showRegisterPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                          {registerPassword.length > 0 && (
                            <div className="text-[11px] space-y-0.5 pt-1">
                              <div className="flex items-center justify-between">
                                <span className="text-slate-500">Password strength</span>
                                <span
                                  className={`font-semibold ${
                                    registerPwdEval.valid ? 'text-emerald-700' : 'text-amber-700'
                                  }`}
                                >
                                  {registerPwdEval.strengthLabel}
                                </span>
                              </div>
                              {registerPwdEval.firstError && (
                                <p className="text-amber-800">{registerPwdEval.firstError}</p>
                              )}
                            </div>
                          )}
                        </div>

                        <div>
                          <label htmlFor="reg-confirm-password" className="block text-xs font-medium text-slate-700 mb-1">
                            Confirm Password
                          </label>
                          <input
                            id="reg-confirm-password"
                            type="password"
                            required
                            autoComplete="new-password"
                            value={registerConfirmPassword}
                            onChange={(e) => setRegisterConfirmPassword(e.target.value)}
                            placeholder="Re-enter password"
                            className="w-full px-3.5 py-2 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                      </div>
                    )}

                    {signupMethod === 'AUTHENTICATOR' && (
                      <div className="p-3 rounded-xl bg-indigo-50/80 border border-indigo-200 text-xs text-indigo-900 leading-relaxed">
                        No password is set for Authenticator App accounts. Next, scan a QR code with Google Authenticator or Authy and enter a 6-digit code to create your account.
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={
                        signupBusy ||
                        !signupMethod ||
                        (signupMethod === 'EMAIL' &&
                          (!registerPwdEval.valid || registerPassword !== registerConfirmPassword))
                      }
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      {signupMethod === 'AUTHENTICATOR' ? (
                        <Smartphone className="w-4 h-4" />
                      ) : (
                        <Lock className="w-4 h-4" />
                      )}
                      <span>
                        {signupBusy
                          ? 'Preparing Verification...'
                          : signupMethod === 'AUTHENTICATOR'
                            ? 'Continue to Authenticator QR Setup'
                            : signupMethod === 'EMAIL'
                              ? 'Send Verification Code'
                              : 'Select a Method Above to Continue'}
                      </span>
                    </button>
                  </form>
                )}

                {/* STRICT SIGN-UP STEP 2: Verify Selected Method BEFORE User Record Creation */}
                {staffAuthMode === 'signup_verify' && (
                  <form onSubmit={(e) => void handleVerifySignup(e)} className="space-y-4">
                    {pendingSignupMethod === 'AUTHENTICATOR' ? (
                      <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                        <div className="flex flex-col sm:flex-row items-center gap-3.5 bg-white p-3 rounded-lg border border-slate-200">
                          {pendingSignupQrUrl && (
                            <img
                              src={pendingSignupQrUrl}
                              alt="Sign-Up Authenticator QR Code"
                              className="w-32 h-32 object-contain shrink-0"
                            />
                          )}
                          <div className="space-y-1.5 min-w-0 w-full">
                            <p className="text-xs font-semibold text-slate-900">
                              1. Scan QR in Google Authenticator or Authy
                            </p>
                            <p className="text-[11px] text-slate-500">Or enter key manually:</p>
                            <div className="flex items-center justify-between gap-1.5 px-2 py-1 bg-slate-100 rounded border border-slate-200">
                              <code className="text-[11px] font-mono text-slate-800 break-all">
                                {pendingSignupSecret}
                              </code>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!pendingSignupSecret) return;
                                  void navigator.clipboard.writeText(pendingSignupSecret).catch(() => undefined);
                                  setSecretCopied(true);
                                  window.setTimeout(() => setSecretCopied(false), 1800);
                                }}
                                aria-label="Copy setup key"
                                className="p-1 text-slate-500 hover:text-slate-900 shrink-0"
                              >
                                {secretCopied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                              </button>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2">
                          <label className="block text-xs font-medium text-slate-700">
                            2. Enter 6-digit code from your app ({pendingSignupAttempts}/5 attempts left)
                          </label>
                          <OtpCodeInput
                            value={signupVerifyCode}
                            onChange={setSignupVerifyCode}
                            disabled={signupBusy || !pendingSignupId}
                            ariaLabelPrefix="Authenticator setup code digit"
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                        <div className="flex items-center justify-between text-xs text-slate-600">
                          <span>Code expires in</span>
                          <span
                            className={`font-mono font-semibold tabular-nums ${
                              signupExpirySec <= 60 ? 'text-red-700' : 'text-slate-900'
                            }`}
                          >
                            {signupExpirySec > 0 ? formatCountdown(signupExpirySec) : 'Expired'}
                          </span>
                        </div>

                        <OtpCodeInput
                          value={signupVerifyCode}
                          onChange={setSignupVerifyCode}
                          disabled={signupBusy || !pendingSignupId}
                          ariaLabelPrefix="Email signup verification digit"
                        />

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                          <span>Attempts remaining: {pendingSignupAttempts}/5</span>
                          <button
                            type="button"
                            onClick={() => void handleResendSignupOtp()}
                            disabled={signupBusy || signupResendSec > 0 || !pendingSignupId}
                            className="font-semibold text-blue-700 hover:text-blue-900 disabled:text-slate-400 disabled:cursor-not-allowed"
                          >
                            {signupBusy
                              ? 'Sending...'
                              : signupResendSec > 0
                                ? `Resend code (${signupResendSec}s)`
                                : 'Resend Code'}
                          </button>
                        </div>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={
                        signupBusy ||
                        signupVerifyCode.length !== 6 ||
                        !pendingSignupId ||
                        (pendingSignupMethod === 'EMAIL' && signupExpirySec === 0)
                      }
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <ShieldCheck className="w-4 h-4" />
                      <span>{signupBusy ? 'Creating Account...' : 'Verify & Create Account'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setStaffAuthMode('register');
                        setPendingSignupId(null);
                        setSignupVerifyCode('');
                        setError(null);
                      }}
                      className="w-full py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center justify-center gap-1.5"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      <span>Back to Registration</span>
                    </button>
                  </form>
                )}

                {/* STRICT SIGN-UP STEP 3 (AUTHENTICATOR ONLY): Show 8 Recovery Codes Once */}
                {staffAuthMode === 'signup_recovery_codes' && signupRecoveryCodes && (
                  <div className="space-y-4">
                    <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-amber-950">
                          One-Time Recovery Codes (Shown Once)
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(signupRecoveryCodes.join('\n')).catch(() => undefined);
                              setSignupCodesCopied(true);
                              window.setTimeout(() => setSignupCodesCopied(false), 2000);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-amber-300 rounded-lg text-amber-900 hover:bg-amber-100"
                          >
                            {signupCodesCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            <span>{signupCodesCopied ? 'Copied' : 'Copy'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => downloadCodesTextFile(signupRecoveryCodes, 'uconnect-recovery-codes.txt')}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-amber-300 rounded-lg text-amber-900 hover:bg-amber-100"
                          >
                            <Download className="w-3 h-3" />
                            <span>Save .txt</span>
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-1.5 bg-white p-3 rounded-lg border border-amber-200 font-mono text-xs text-slate-900">
                        {signupRecoveryCodes.map((code) => (
                          <div key={code} className="select-all">
                            {code}
                          </div>
                        ))}
                      </div>

                      <p className="text-[11px] text-amber-900 leading-relaxed">
                        Recovery codes can ONLY be used once each to bind a replacement authenticator device. They cannot log in directly.
                      </p>

                      <label className="flex items-center gap-2 text-xs font-medium text-amber-950 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={signupCodesSavedAck}
                          onChange={(e) => setSignupCodesSavedAck(e.target.checked)}
                          className="rounded border-amber-400"
                        />
                        <span>I have saved these 8 recovery codes securely.</span>
                      </label>
                    </div>

                    <button
                      type="button"
                      disabled={!signupCodesSavedAck || !pendingSessionActivation}
                      onClick={() => {
                        if (!pendingSessionActivation) return;
                        finalizePendingAwsSession(pendingSessionActivation);
                        setPendingSessionActivation(null);
                        setSignupRecoveryCodes(null);
                      }}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-50 text-sm font-semibold flex items-center justify-center gap-2"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Continue to Workspace</span>
                    </button>
                  </div>
                )}

                {/* LOGIN STEP 2B: MANDATORY EMAIL SIGN-IN OTP SCREEN */}
                {staffAuthMode === 'otp' && (
                  <form onSubmit={(e) => void handleVerifyLoginOtp(e)} className="space-y-4">
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                      <div className="flex items-center justify-between text-xs text-slate-600">
                        <span>Code expires in</span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            loginExpirySec <= 60 ? 'text-red-700' : 'text-slate-900'
                          }`}
                        >
                          {loginExpirySec > 0 ? formatCountdown(loginExpirySec) : 'Expired'}
                        </span>
                      </div>

                      <OtpCodeInput
                        value={loginOtpCode}
                        onChange={setLoginOtpCode}
                        disabled={verifyingLoginOtp || !loginChallengeId}
                      />

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                        <span>Attempts remaining: {loginRemainingAttempts}/5</span>
                        <button
                          type="button"
                          onClick={() => void handleResendLoginOtp()}
                          disabled={resendingLoginOtp || loginResendSec > 0 || !loginChallengeId}
                          className="font-semibold text-blue-700 hover:text-blue-900 disabled:text-slate-400 disabled:cursor-not-allowed"
                        >
                          {resendingLoginOtp
                            ? 'Sending...'
                            : loginResendSec > 0
                              ? `Resend code (${loginResendSec}s)`
                              : 'Resend OTP'}
                        </button>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={verifyingLoginOtp || loginOtpCode.length !== 6 || !loginChallengeId || loginExpirySec === 0}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <ShieldCheck className="w-4 h-4" />
                      <span>{verifyingLoginOtp ? 'Verifying Code...' : 'Verify & Sign In'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => goBackToSignIn()}
                      className="w-full py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center justify-center gap-1.5"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      <span>Back to Login</span>
                    </button>
                  </form>
                )}

                {/* LOST AUTHENTICATOR RECOVERY (Recovery Code -> Re-bind New TOTP Secret ONLY) */}
                {staffAuthMode === 'totp_recovery' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-3 gap-1.5" aria-label="Authenticator recovery progress">
                      {[1, 2, 3].map((stepNum) => (
                        <div
                          key={stepNum}
                          className={`h-1.5 rounded-full transition-colors ${
                            stepNum <= totpRecoveryStep ? 'bg-indigo-600' : 'bg-slate-200'
                          }`}
                        />
                      ))}
                    </div>

                    {totpRecoveryStep === 1 && (
                      <form onSubmit={(e) => void handleTotpRecoveryStart(e)} className="space-y-3">
                        <div>
                          <label htmlFor="totp-rec-id" className="block text-xs font-medium text-slate-700 mb-1">
                            Registered Email Address or Username
                          </label>
                          <input
                            id="totp-rec-id"
                            type="text"
                            required
                            autoComplete="username"
                            value={totpRecIdentifier}
                            onChange={(e) => setTotpRecIdentifier(e.target.value)}
                            placeholder="name@ultraaluminium.com or username"
                            className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>
                        <div>
                          <label htmlFor="totp-rec-code" className="block text-xs font-medium text-slate-700 mb-1">
                            One-Time Recovery Code
                          </label>
                          <input
                            id="totp-rec-code"
                            type="text"
                            required
                            value={totpRecCodeInput}
                            onChange={(e) => setTotpRecCodeInput(e.target.value.toUpperCase())}
                            placeholder="XXXX-XXXX"
                            className="w-full px-3.5 py-2.5 text-sm font-mono tracking-wider bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={totpRecBusy || !totpRecIdentifier.trim() || !totpRecCodeInput.trim()}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <KeyRound className="w-4 h-4" />
                          <span>{totpRecBusy ? 'Verifying Recovery Code...' : 'Verify Recovery Code & Setup New QR'}</span>
                        </button>
                      </form>
                    )}

                    {totpRecoveryStep === 2 && (
                      <form onSubmit={(e) => void handleTotpRecoveryComplete(e)} className="space-y-4">
                        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                          <div className="flex flex-col sm:flex-row items-center gap-3.5 bg-white p-3 rounded-lg border border-slate-200">
                            {totpRecQrUrl && (
                              <img
                                src={totpRecQrUrl}
                                alt="Replacement Authenticator QR Code"
                                className="w-32 h-32 object-contain shrink-0"
                              />
                            )}
                            <div className="space-y-1.5 min-w-0 w-full">
                              <p className="text-xs font-semibold text-slate-900">
                                Scan in your new Authenticator app
                              </p>
                              <code className="block text-[11px] font-mono bg-slate-100 px-2 py-1 rounded break-all text-slate-800">
                                {totpRecSecret}
                              </code>
                            </div>
                          </div>
                          <div className="space-y-1.5">
                            <label className="block text-xs font-medium text-slate-700">
                              Enter 6-digit code from your new Authenticator app
                            </label>
                            <OtpCodeInput
                              value={totpRecNewCode}
                              onChange={setTotpRecNewCode}
                              disabled={totpRecBusy}
                              ariaLabelPrefix="Replacement authenticator digit"
                            />
                          </div>
                        </div>
                        <button
                          type="submit"
                          disabled={totpRecBusy || totpRecNewCode.length !== 6}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <ShieldCheck className="w-4 h-4" />
                          <span>{totpRecBusy ? 'Re-binding Device...' : 'Confirm Replacement Authenticator'}</span>
                        </button>
                      </form>
                    )}

                    {totpRecoveryStep === 3 && totpRecFreshCodes && (
                      <div className="space-y-4">
                        <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-amber-950">
                              Fresh Recovery Codes (Shown Once)
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard.writeText(totpRecFreshCodes.join('\n')).catch(() => undefined);
                                setTotpRecCopied(true);
                                window.setTimeout(() => setTotpRecCopied(false), 2000);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-amber-300 rounded-lg text-amber-900"
                            >
                              {totpRecCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                              <span>{totpRecCopied ? 'Copied' : 'Copy'}</span>
                            </button>
                          </div>
                          <div className="grid grid-cols-2 gap-1.5 bg-white p-3 rounded-lg border border-amber-200 font-mono text-xs text-slate-900">
                            {totpRecFreshCodes.map((c) => (
                              <div key={c} className="select-all">
                                {c}
                              </div>
                            ))}
                          </div>
                          <label className="flex items-center gap-2 text-xs font-medium text-amber-950 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={totpRecSavedAck}
                              onChange={(e) => setTotpRecSavedAck(e.target.checked)}
                              className="rounded border-amber-400"
                            />
                            <span>I have saved my new recovery codes securely.</span>
                          </label>
                        </div>

                        <button
                          type="button"
                          disabled={!totpRecSavedAck}
                          onClick={() =>
                            goBackToSignIn('Replacement authenticator bound. Sign in now using your 6-digit authenticator code.')
                          }
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-50 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <ArrowLeft className="w-4 h-4" />
                          <span>Return to Sign In</span>
                        </button>
                      </div>
                    )}

                    {totpRecoveryStep < 3 && (
                      <button
                        type="button"
                        onClick={() => goBackToSignIn()}
                        className="w-full py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center justify-center gap-1.5"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" />
                        <span>Back to Login</span>
                      </button>
                    )}
                  </div>
                )}

                {/* 4-STEP FORGOT PASSWORD WIZARD (EMAIL ACCOUNTS ONLY) */}
                {staffAuthMode === 'reset' && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-4 gap-1.5" aria-label="Password recovery progress">
                      {[1, 2, 3, 4].map((stepNum) => (
                        <div
                          key={stepNum}
                          className={`h-1.5 rounded-full transition-colors ${
                            stepNum <= resetStep ? 'bg-blue-600' : 'bg-slate-200'
                          }`}
                        />
                      ))}
                    </div>

                    {resetStep === 1 && (
                      <form onSubmit={(e) => void handleResetStep1Submit(e)} className="space-y-3">
                        <div>
                          <label htmlFor="reset-identifier" className="block text-xs font-medium text-slate-700 mb-1">
                            Registered Email Address or Username
                          </label>
                          <input
                            id="reset-identifier"
                            type="text"
                            required
                            autoComplete="username"
                            value={resetIdentifier}
                            onChange={(e) => setResetIdentifier(e.target.value)}
                            placeholder="name@ultraaluminium.com or username"
                            className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={resetBusy || !resetIdentifier.trim()}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <Mail className="w-4 h-4" />
                          <span>{resetBusy ? 'Sending Code...' : 'Send Verification Code'}</span>
                        </button>
                      </form>
                    )}

                    {resetStep === 2 && (
                      <form onSubmit={(e) => void handleResetStep2VerifyOtp(e)} className="space-y-4">
                        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                          <div className="flex items-center justify-between text-xs text-slate-600">
                            <span>Code expires in</span>
                            <span
                              className={`font-mono font-semibold tabular-nums ${
                                resetExpirySec <= 60 ? 'text-red-700' : 'text-slate-900'
                              }`}
                            >
                              {resetExpirySec > 0 ? formatCountdown(resetExpirySec) : 'Expired'}
                            </span>
                          </div>

                          <OtpCodeInput
                            value={resetOtpCode}
                            onChange={setResetOtpCode}
                            disabled={resetBusy || !resetRecoveryId}
                            ariaLabelPrefix="Recovery code digit"
                          />

                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                            <span>Attempts remaining: {resetRemainingAttempts}/5</span>
                            <button
                              type="button"
                              onClick={() => void handleResetResendOtp()}
                              disabled={resetBusy || resetResendSec > 0 || !resetRecoveryId}
                              className="font-semibold text-blue-700 hover:text-blue-900 disabled:text-slate-400 disabled:cursor-not-allowed"
                            >
                              {resetBusy
                                ? 'Sending...'
                                : resetResendSec > 0
                                  ? `Resend code (${resetResendSec}s)`
                                  : 'Resend OTP'}
                            </button>
                          </div>
                        </div>

                        <button
                          type="submit"
                          disabled={resetBusy || resetOtpCode.length !== 6 || !resetRecoveryId || resetExpirySec === 0}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <ShieldCheck className="w-4 h-4" />
                          <span>{resetBusy ? 'Verifying...' : 'Verify Code'}</span>
                        </button>
                      </form>
                    )}

                    {resetStep === 3 && (
                      <form onSubmit={(e) => void handleResetStep3SavePassword(e)} className="space-y-3">
                        <div>
                          <label htmlFor="reset-new-password" className="block text-xs font-medium text-slate-700 mb-1">
                            New Password
                          </label>
                          <div className="relative">
                            <input
                              id="reset-new-password"
                              type={showResetNewPwd ? 'text' : 'password'}
                              required
                              autoComplete="new-password"
                              value={resetNewPassword}
                              onChange={(e) => setResetNewPassword(e.target.value)}
                              placeholder="Minimum 12 characters"
                              className="w-full px-3.5 py-2.5 pr-10 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                            <button
                              type="button"
                              onClick={() => setShowResetNewPwd((v) => !v)}
                              aria-label={showResetNewPwd ? 'Hide new password' : 'Show new password'}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-900"
                            >
                              {showResetNewPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="text-slate-600">Password strength</span>
                            <span
                              className={`font-semibold ${
                                resetPwdEval.score >= 3 && resetPwdEval.valid
                                  ? 'text-emerald-700'
                                  : resetPwdEval.score === 2
                                    ? 'text-amber-700'
                                    : 'text-red-700'
                              }`}
                            >
                              {resetNewPassword ? resetPwdEval.strengthLabel : 'Enter password'}
                            </span>
                          </div>
                          <div className="grid grid-cols-4 gap-1">
                            {[1, 2, 3, 4].map((bar) => (
                              <div
                                key={bar}
                                className={`h-1.5 rounded-full transition-colors ${
                                  bar <= resetPwdEval.score
                                    ? resetPwdEval.score >= 3 && resetPwdEval.valid
                                      ? 'bg-emerald-500'
                                      : resetPwdEval.score === 2
                                        ? 'bg-amber-500'
                                        : 'bg-red-500'
                                    : 'bg-slate-200'
                                }`}
                              />
                            ))}
                          </div>
                          <div className="grid grid-cols-2 gap-x-2 gap-y-1 pt-1 text-[11px]">
                            {[
                              ['12+ characters', resetPwdEval.checks.minLength],
                              ['Uppercase letter', resetPwdEval.checks.hasUpper],
                              ['Lowercase letter', resetPwdEval.checks.hasLower],
                              ['Number (0–9)', resetPwdEval.checks.hasNumber],
                              ['Special character', resetPwdEval.checks.hasSpecial],
                              ['Not common / weak', resetPwdEval.checks.notCommon],
                            ].map(([label, ok]) => (
                              <div
                                key={label as string}
                                className={`flex items-center gap-1 ${ok ? 'text-emerald-700' : 'text-slate-500'}`}
                              >
                                {ok ? <Check className="w-3 h-3 shrink-0" /> : <X className="w-3 h-3 shrink-0 text-slate-400" />}
                                <span>{label as string}</span>
                              </div>
                            ))}
                          </div>
                        </div>

                        <div>
                          <label htmlFor="reset-confirm-password" className="block text-xs font-medium text-slate-700 mb-1">
                            Confirm New Password
                          </label>
                          <div className="relative">
                            <input
                              id="reset-confirm-password"
                              type={showResetConfirmPwd ? 'text' : 'password'}
                              required
                              autoComplete="new-password"
                              value={resetConfirmPassword}
                              onChange={(e) => setResetConfirmPassword(e.target.value)}
                              placeholder="Re-enter new password"
                              className="w-full px-3.5 py-2.5 pr-10 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                            <button
                              type="button"
                              onClick={() => setShowResetConfirmPwd((v) => !v)}
                              aria-label={showResetConfirmPwd ? 'Hide confirm password' : 'Show confirm password'}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-900"
                            >
                              {showResetConfirmPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                        </div>

                        <button
                          type="submit"
                          disabled={resetBusy || !resetPwdEval.valid || resetNewPassword !== resetConfirmPassword}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <Lock className="w-4 h-4" />
                          <span>{resetBusy ? 'Updating Password...' : 'Save New Password'}</span>
                        </button>
                      </form>
                    )}

                    {resetStep === 4 && (
                      <div className="space-y-4">
                        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-start gap-3">
                          <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
                          <div className="space-y-1 text-xs text-emerald-900 leading-relaxed">
                            <p className="font-semibold">Password reset completed</p>
                            <p>
                              All existing sessions have been signed out. Sign in with your new password and complete email verification.
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => goBackToSignIn('Password updated successfully. Please sign in with your new password.')}
                          className="btn-sunshine w-full py-3 px-5 rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
                        >
                          <ArrowLeft className="w-4 h-4" />
                          <span>Return to Login</span>
                        </button>
                      </div>
                    )}

                    {resetStep < 4 && (
                      <button
                        type="button"
                        onClick={() => goBackToSignIn()}
                        className="w-full py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 inline-flex items-center justify-center gap-1.5"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" />
                        <span>Back to Login</span>
                      </button>
                    )}
                  </div>
                )}

                {/* FIRST-RUN SUPER ADMIN CLAIM */}
                {staffAuthMode === 'claim' && (
                  <form onSubmit={(e) => void handleEmailSignInOrClaimSubmit(e)} className="space-y-3">
                    <div>
                      <label htmlFor="claim-fullname" className="block text-xs font-medium text-slate-700 mb-1">
                        Full Name
                      </label>
                      <input
                        id="claim-fullname"
                        type="text"
                        value={registerName}
                        onChange={(e) => setRegisterName(e.target.value)}
                        placeholder="Super User"
                        className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    <div>
                      <label htmlFor="claim-email" className="block text-xs font-medium text-slate-700 mb-1">
                        Corporate Email
                      </label>
                      <input
                        id="claim-email"
                        type="email"
                        required
                        readOnly
                        value={loginIdentifier}
                        className="w-full px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-xl text-slate-700"
                      />
                    </div>

                    <div>
                      <label htmlFor="claim-password" className="block text-xs font-medium text-slate-700 mb-1">
                        New Super Admin Password (min 12 chars)
                      </label>
                      <div className="relative">
                        <input
                          id="claim-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          minLength={12}
                          value={loginPassword}
                          onChange={(e) => setLoginPassword(e.target.value)}
                          placeholder="••••••••••••"
                          className="w-full px-3.5 py-2.5 pr-10 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowLoginPassword((v) => !v)}
                          aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-900"
                        >
                          {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                      {loginPassword.length > 0 && (
                        <div className="text-[11px] space-y-1 pt-1">
                          <div className="flex items-center justify-between">
                            <span className="text-slate-500">Password strength</span>
                            <span
                              className={`font-semibold ${
                                claimPwdEval.valid ? 'text-emerald-700' : 'text-amber-700'
                              }`}
                            >
                              {claimPwdEval.strengthLabel}
                            </span>
                          </div>
                          {claimPwdEval.firstError && (
                            <p className="text-amber-800">{claimPwdEval.firstError}</p>
                          )}
                        </div>
                      )}
                    </div>

                    <button
                      type="submit"
                      disabled={signingIn || !claimPwdEval.valid}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Lock className="w-4 h-4" />
                      <span>{signingIn ? 'Authenticating...' : 'Set Password & Send OTP'}</span>
                    </button>
                  </form>
                )}

                {/* STRICT SIGN-IN FLOW: STEP 1 IDENTIFIER -> STEP 2 MATCHING SINGLE METHOD FORM */}
                {staffAuthMode === 'signin' && !loginLookup && (
                  <form onSubmit={(e) => void handleLookupIdentifier(e)} className="space-y-3">
                    <div>
                      <label htmlFor="auth-identifier" className="block text-xs font-medium text-slate-700 mb-1">
                        Email Address or Username
                      </label>
                      <input
                        id="auth-identifier"
                        type="text"
                        required
                        autoComplete="username"
                        value={loginIdentifier}
                        onChange={(e) => setLoginIdentifier(e.target.value)}
                        placeholder="name@ultraaluminium.com or username"
                        className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={signingIn || !loginIdentifier.trim()}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Lock className="w-4 h-4" />
                      <span>{signingIn ? 'Checking Account...' : 'Continue'}</span>
                    </button>
                  </form>
                )}

                {staffAuthMode === 'signin' && loginLookup && loginLookup.authMethod === 'EMAIL' && (
                  <form onSubmit={(e) => void handleEmailSignInOrClaimSubmit(e)} className="space-y-3">
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                      <span className="font-mono text-slate-800 truncate">{loginLookup.displayIdentifier}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setLoginLookup(null);
                          setLoginPassword('');
                          setError(null);
                        }}
                        className="font-semibold text-blue-700 hover:text-blue-900 shrink-0"
                      >
                        Change
                      </button>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label htmlFor="auth-password" className="block text-xs font-medium text-slate-700">
                          Password
                        </label>
                        <button
                          type="button"
                          onClick={openForgotPassword}
                          className="text-xs font-semibold text-blue-700 hover:text-blue-900 underline-offset-2 hover:underline"
                        >
                          Forgot Password?
                        </button>
                      </div>
                      <div className="relative">
                        <input
                          id="auth-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          required
                          autoFocus
                          autoComplete="current-password"
                          value={loginPassword}
                          onChange={(e) => setLoginPassword(e.target.value)}
                          placeholder="••••••••"
                          className="w-full px-3.5 py-2.5 pr-10 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                        <button
                          type="button"
                          onClick={() => setShowLoginPassword((v) => !v)}
                          aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-900"
                        >
                          {showLoginPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={signingIn || !loginPassword}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Mail className="w-4 h-4" />
                      <span>{signingIn ? 'Verifying...' : 'Continue to Email Verification'}</span>
                    </button>
                  </form>
                )}

                {staffAuthMode === 'signin' && loginLookup && loginLookup.authMethod === 'AUTHENTICATOR' && (
                  <form onSubmit={(e) => void handleAuthenticatorSignInSubmit(e)} className="space-y-3">
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                      <span className="font-mono text-slate-800 truncate">{loginLookup.displayIdentifier}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setLoginLookup(null);
                          setLoginTotpCode('');
                          setError(null);
                        }}
                        className="font-semibold text-blue-700 hover:text-blue-900 shrink-0"
                      >
                        Change
                      </button>
                    </div>

                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-700">6-Digit Authenticator Code</span>
                        <button
                          type="button"
                          onClick={openTotpRecovery}
                          className="text-xs font-semibold text-indigo-700 hover:text-indigo-900 underline-offset-2 hover:underline"
                        >
                          Lost authenticator device?
                        </button>
                      </div>
                      <OtpCodeInput
                        value={loginTotpCode}
                        onChange={setLoginTotpCode}
                        disabled={signingIn}
                        ariaLabelPrefix="Authenticator login code digit"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={signingIn || loginTotpCode.length !== 6}
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Smartphone className="w-4 h-4" />
                      <span>{signingIn ? 'Verifying Code...' : 'Sign In with Authenticator'}</span>
                    </button>
                  </form>
                )}

                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Every role—including Super User—enforces its permanent single primary authentication method. All authentication and method changes are logged immutably.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Fallback Re-Verification Wizard (only shown if a Super User reset 2FA on an existing account)
  // Strictly locked to the user's stored authMethod (no Email <-> TOTP toggle).
  return (
    <div className="min-h-screen uconnect-canvas py-10 px-6 flex items-center justify-center relative overflow-hidden">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="ambient-aura-emerald w-[480px] h-[480px] rounded-full -top-24 right-[10%] blur-3xl opacity-70" />
        <div className="ambient-aura-lime w-[420px] h-[420px] rounded-full -bottom-24 left-[8%] blur-3xl opacity-65" />
      </div>
      <div className="relative z-10 w-full max-w-3xl glass-panel rounded-2xl overflow-hidden">
        <div className="px-8 py-6 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-medium text-emerald-700">
              <CheckCircle2 className="w-4 h-4" />
              <span>Identity Confirmed ({staffUser.email})</span>
            </div>
            <h1 className="text-xl font-semibold text-slate-900">
              {userProfile ? 'Complete Re-Verification' : 'Complete Account Verification'}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => void signOut(auth)}
            className="px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Switch Account
          </button>
        </div>

        <form onSubmit={(e) => void handleCompleteTwoStepVerification(e)} className="p-8 space-y-8">
          {error && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}

          <div className="space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">Account Details</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="onboard-name" className="block text-xs font-medium text-slate-700">
                  Full Name
                </label>
                <input
                  id="onboard-name"
                  type="text"
                  required
                  minLength={FIELD_LIMITS.displayNameMin}
                  maxLength={FIELD_LIMITS.displayNameMax}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex Mercer"
                  className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="onboard-dept" className="block text-xs font-medium text-slate-700">
                  Department / Team
                </label>
                <input
                  id="onboard-dept"
                  type="text"
                  required
                  minLength={FIELD_LIMITS.departmentMin}
                  maxLength={FIELD_LIMITS.departmentMax}
                  value={department}
                  onChange={(e) => setDepartment(e.target.value)}
                  placeholder="Fulfillment Operations"
                  className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="onboard-phone" className="block text-xs font-medium text-slate-700">
                  Contact Phone (Optional)
                </label>
                <input
                  id="onboard-phone"
                  type="tel"
                  maxLength={FIELD_LIMITS.phoneMax}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+1 (555) 234-5678"
                  className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              {!isSuperUserEmail && !userProfile && (
                <div className="space-y-1.5">
                  <label htmlFor="onboard-role" className="block text-xs font-medium text-slate-700">
                    Initial Workspace Role
                  </label>
                  <select
                    id="onboard-role"
                    value={requestedRole}
                    onChange={(e) => setRequestedRole(e.target.value as 'operator' | 'viewer')}
                    className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  >
                    <option value="operator">Sales Executive (Create &amp; manage assigned sales orders)</option>
                    <option value="viewer">Other User (Access granted by Super User)</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          <div className="space-y-4 pt-6 border-t border-slate-200">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Verification Method: {lockedTwoFactorMethod === 'totp' ? 'Authenticator App (Locked)' : 'Email OTP (Locked)'}
              </h2>
              <p className="text-xs text-slate-600">
                Re-verify possession of your registered authentication method to continue.
              </p>
            </div>

            {lockedTwoFactorMethod === 'totp' ? (
              <div className="grid grid-cols-1 md:grid-cols-12 gap-6 p-5 bg-slate-50 border border-slate-200 rounded-xl items-center">
                <div className="md:col-span-5 flex flex-col items-center justify-center bg-white border border-slate-200 rounded-lg p-4">
                  {totpQrUrl ? (
                    <img
                      src={totpQrUrl}
                      alt="Authenticator QR Code"
                      referrerPolicy="no-referrer"
                      className="w-40 h-40 object-contain"
                    />
                  ) : (
                    <div className="w-40 h-40 flex items-center justify-center text-xs text-slate-500">
                      {busy2FA ? 'Generating QR...' : 'QR unavailable'}
                    </div>
                  )}
                </div>

                <div className="md:col-span-7 space-y-4">
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-slate-900">
                      1. Scan QR code in Google Authenticator, Authy, or 1Password
                    </p>
                    <div className="mt-2 flex items-center justify-between gap-2 px-3 py-2 bg-white border border-slate-200 rounded-lg">
                      <code className="text-xs font-mono text-slate-800 break-all">
                        {totpSecret || 'Generating secret...'}
                      </code>
                      <button
                        type="button"
                        onClick={() => void initTotpSetup(staffUser)}
                        disabled={busy2FA}
                        title="Regenerate QR Code"
                        className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md transition-colors shrink-0"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${busy2FA ? 'animate-spin' : ''}`} />
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="totp-code" className="block text-xs font-medium text-slate-700">
                      2. Enter the 6-digit code from your app
                    </label>
                    <input
                      id="totp-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="000000"
                      className="w-full px-4 py-2.5 text-base font-mono tracking-widest border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 tabular-nums"
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-5 bg-slate-50 border border-slate-200 rounded-xl space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-slate-900">
                      Send a 6-digit verification code to <span className="font-mono">{staffUser.email}</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSendEmailOtp()}
                    disabled={busy2FA}
                    className="px-4 py-2 text-xs font-medium text-slate-900 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
                  >
                    {busy2FA
                      ? 'Sending...'
                      : emailChallengeToken
                        ? 'Resend Code'
                        : 'Send Verification Code'}
                  </button>
                </div>

                {emailChallengeToken && (
                  <div className="space-y-3 pt-2 border-t border-slate-200">
                    {emailDeliveryMode === 'sandbox_direct' && emailPreviewCode && (
                      <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
                        <span>
                          Outbound SMTP is not configured in this environment. Use your one-time verification code:
                        </span>
                        <span className="font-mono text-sm font-semibold tracking-widest bg-white px-2.5 py-1 rounded border border-amber-300 tabular-nums">
                          {emailPreviewCode}
                        </span>
                      </div>
                    )}
                    {emailDeliveryMode === 'smtp' && (
                      <p className="text-xs text-emerald-700">
                        Verification code dispatched to {staffUser.email}. Check your inbox.
                      </p>
                    )}

                    <div className="space-y-1.5">
                      <label htmlFor="email-otp-code" className="block text-xs font-medium text-slate-700">
                        Enter 6-Digit Verification Code
                      </label>
                      <input
                        id="email-otp-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="w-full max-w-xs px-4 py-2.5 text-base font-mono tracking-widest border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 tabular-nums"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-4">
            <span className="text-xs text-slate-500">
              Account access resumes immediately upon verification.
            </span>
            <button
              type="submit"
              disabled={submittingProfile || otpCode.length !== 6}
              className="px-6 py-2.5 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {submittingProfile ? 'Verifying...' : 'Verify & Activate Account'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
