import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch, parseApiJson } from '../lib/apiUrl';
import {
  claimSuperAdminWithAwsPassword,
  confirmAwsPasswordReset,
  consumeSignOutNotice,
  fetchAwsAuthStatus,
  registerWithAwsPassword,
  requestAwsPasswordReset,
  resendAwsPasswordResetOtp,
  resendLoginOtp,
  signInWithAwsPassword,
  signOut,
  verifyAwsPasswordResetOtp,
  verifyLoginOtp,
  type AwsAuthStatus,
  type User,
} from '../lib/awsAuthClient';
import { doc, serverTimestamp, setDoc, updateDoc } from '../lib/awsDbClient';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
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
  const [staffAuthMode, setStaffAuthMode] = useState<'signin' | 'register' | 'claim' | 'otp' | 'reset'>('signin');
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [registerName, setRegisterName] = useState('');
  const [authNotice, setAuthNotice] = useState<string | null>(() => consumeSignOutNotice());

  // Mandatory Login 2FA OTP Challenge State
  const [loginChallengeId, setLoginChallengeId] = useState<string | null>(null);
  const [loginMaskedEmail, setLoginMaskedEmail] = useState('');
  const [loginOtpCode, setLoginOtpCode] = useState('');
  const [loginOtpExpiresAt, setLoginOtpExpiresAt] = useState<number>(0);
  const [loginResendAt, setLoginResendAt] = useState<number>(0);
  const [loginRemainingAttempts, setLoginRemainingAttempts] = useState<number>(5);
  const [verifyingLoginOtp, setVerifyingLoginOtp] = useState(false);
  const [resendingLoginOtp, setResendingLoginOtp] = useState(false);

  // 4-Step Forgot Password Recovery State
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
    if (staffAuthMode !== 'otp' && !(staffAuthMode === 'reset' && resetStep === 2)) {
      return;
    }
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [staffAuthMode, resetStep]);

  const loginExpirySec = Math.max(0, Math.ceil((loginOtpExpiresAt - nowMs) / 1000));
  const loginResendSec = Math.max(0, Math.ceil((loginResendAt - nowMs) / 1000));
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
    () => evaluatePasswordPolicy(loginPassword, loginIdentifier.includes('@') ? loginIdentifier : undefined),
    [loginPassword, loginIdentifier]
  );

  // Onboarding Profile State
  const [displayName, setDisplayName] = useState('');
  const [department, setDepartment] = useState('Operations');
  const [phone, setPhone] = useState('');
  const [requestedRole, setRequestedRole] = useState<'operator' | 'viewer'>('operator');

  // Step 2: Two-Step Verification State
  const [method, setMethod] = useState<TwoFactorMethod>('totp');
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

  const initTotpSetup = async (user: User) => {
    if (!user.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const res = await apiFetch('/api/2fa/totp/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
  };

  useEffect(() => {
    if (authLoading || profileLoading) return;
    if (
      staffUser &&
      staffUser.email &&
      (!userProfile || !userProfile.twoFactorVerified) &&
      method === 'totp' &&
      !totpSetupToken
    ) {
      void initTotpSetup(staffUser);
    }
  }, [authLoading, profileLoading, staffUser, userProfile, method, totpSetupToken]);

  const goBackToSignIn = (notice?: string) => {
    setStaffAuthMode('signin');
    setError(null);
    setResetNotice(null);
    setAuthNotice(notice || null);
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

  const handleAwsPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSigningIn(true);
    setError(null);
    setAuthNotice(null);
    try {
      const cleanId = loginIdentifier.trim().toLowerCase();
      let challenge;
      if (staffAuthMode === 'claim') {
        challenge = await claimSuperAdminWithAwsPassword({
          email: cleanId,
          password: loginPassword,
          displayName: registerName.trim() || 'Super User',
        });
      } else if (staffAuthMode === 'register') {
        challenge = await registerWithAwsPassword({
          email: cleanId,
          password: loginPassword,
          displayName: registerName.trim(),
        });
      } else {
        challenge = await signInWithAwsPassword(cleanId, loginPassword);
      }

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

  const handleSendEmailOtp = async () => {
    if (!staffUser?.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const res = await apiFetch('/api/2fa/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
      let proofToken = '';
      if (method === 'totp') {
        if (!totpSetupToken) throw new Error('Authenticator setup session expired. Regenerate QR code.');
        const res = await apiFetch('/api/2fa/totp/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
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
          headers: { 'Content-Type': 'application/json' },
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
            twoFactorMethod: method,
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
          summary: `Account created and verified via ${method === 'totp' ? 'Authenticator TOTP' : 'Email OTP'} (${assignedRole})`,
        });
      } else {
        // Re-verification after Super User reset
        try {
          await updateDoc(doc(db, 'users', staffUser.uid), {
            displayName: cleanName,
            department: cleanDept,
            phone: cleanPhone,
            twoFactorVerified: true,
            twoFactorMethod: method,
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
          summary: `Completed 2-step re-verification via ${method === 'totp' ? 'Authenticator TOTP' : 'Email OTP'}`,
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

  // Unauthenticated Sign-In Gate — Botanical Frosted Glass Theme
  if (!staffUser) {
    return (
      <div className="min-h-screen uconnect-canvas flex flex-col justify-center p-5 sm:p-8 overflow-hidden relative">
        {/* Soft ambient emerald, lime & warm sunshine glow behind glass */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="ambient-aura-emerald w-[560px] h-[560px] rounded-full absolute -top-24 right-[8%] blur-3xl opacity-85" />
          <div className="ambient-aura-lime w-[480px] h-[480px] rounded-full absolute bottom-[-120px] right-[26%] blur-3xl opacity-80" />
          <div className="ambient-aura-sunshine w-[420px] h-[420px] rounded-full absolute top-[35%] -left-24 blur-3xl opacity-75" />

          {/* Subtle frosted glass tile cluster echoing Image 1 */}
          <div className="hidden lg:grid grid-cols-3 gap-2.5 absolute top-14 right-16 opacity-60 rotate-6">
            {Array.from({ length: 9 }).map((_, idx) => (
              <div
                key={idx}
                className="w-16 h-16 rounded-2xl glass-tile"
              />
            ))}
          </div>
        </div>

        <div className="relative z-10 max-w-5xl w-full mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          <div className="lg:col-span-7 glass-card rounded-3xl p-8 lg:p-10 flex flex-col justify-between relative overflow-hidden">
            {/* Soft green corner wash & tilted frosted accent tile inspired by Image 2 */}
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
                  Centralize commercial order pipelines, enforce mandatory two-step verification on every new account, and manage organizational permissions from a unified Super User console.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5 pt-2">
                <div className="glass-card rounded-2xl p-4 space-y-2.5">
                  <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center">
                    <KeyRound className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">AWS Staff Auth</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Verified corporate email & scrypt password authentication.
                    </p>
                  </div>
                </div>
                <div className="glass-card rounded-2xl p-4 space-y-2.5">
                  <div className="w-10 h-10 rounded-full glass-icon-orb flex items-center justify-center">
                    <Smartphone className="w-4 h-4" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-slate-900">2FA Security</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Mandatory Authenticator TOTP or 6-digit email verification code.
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
                      Role delegation, module permissions, and full audit oversight.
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
                    <span>Internal Staff · Mandatory Two-Step Verification</span>
                  </div>
                  <h2 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
                    {staffAuthMode === 'claim'
                      ? 'First-Run Super Admin Setup'
                      : staffAuthMode === 'register'
                        ? 'Create Staff Account'
                        : staffAuthMode === 'otp'
                          ? 'Verify Your Identity'
                          : staffAuthMode === 'reset'
                            ? resetStep === 1
                              ? 'Forgot Password'
                              : resetStep === 2
                                ? 'Enter Verification Code'
                                : resetStep === 3
                                  ? 'Create New Password'
                                  : 'Password Updated'
                            : 'Sign in to continue'}
                  </h2>
                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                    {staffAuthMode === 'claim'
                      ? `Claim initial password access for Super User (${SUPER_ADMIN_EMAIL}). Email OTP verification is mandatory.`
                      : staffAuthMode === 'otp'
                        ? `Enter the single-use 6-digit code sent to ${loginMaskedEmail}.`
                        : staffAuthMode === 'reset'
                          ? resetStep === 1
                            ? 'Enter your registered email address or username to receive a password recovery code.'
                            : resetStep === 2
                              ? 'Enter the 6-digit code sent to the verified email associated with your account.'
                              : resetStep === 3
                                ? 'Choose a strong password that meets all Ultra Aluminium security rules.'
                                : 'Your account is secured and all prior sessions have been signed out.'
                          : 'Sign in with your email address or username and password.'}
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
                    Outbound email delivery (<code className="font-mono">SMTP_HOST</code>/<code className="font-mono">USER</code>/<code className="font-mono">PASS</code>) is not configured yet. Configure SMTP on the server to receive mandatory two-step verification and password recovery codes.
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

                {/* STEP 2: MANDATORY LOGIN 2FA OTP SCREEN */}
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

                {/* 4-STEP FORGOT PASSWORD WIZARD */}
                {staffAuthMode === 'reset' && (
                  <div className="space-y-4">
                    {/* Compact Step Progress */}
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

                        {/* Password Strength Indicator */}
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
                              All existing sessions have been signed out. Sign in with your new password and complete mandatory two-step verification.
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

                {/* STEP 1: SIGN IN / REGISTER / CLAIM */}
                {(staffAuthMode === 'signin' || staffAuthMode === 'register' || staffAuthMode === 'claim') && (
                  <form onSubmit={(e) => void handleAwsPasswordSubmit(e)} className="space-y-3">
                    {(staffAuthMode === 'register' || staffAuthMode === 'claim') && (
                      <div>
                        <label htmlFor="auth-fullname" className="block text-xs font-medium text-slate-700 mb-1">
                          Full Name
                        </label>
                        <input
                          id="auth-fullname"
                          type="text"
                          value={registerName}
                          onChange={(e) => setRegisterName(e.target.value)}
                          placeholder={staffAuthMode === 'claim' ? 'Super User' : 'Enter your full name'}
                          className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    )}

                    <div>
                      <label htmlFor="auth-identifier" className="block text-xs font-medium text-slate-700 mb-1">
                        {staffAuthMode === 'signin' ? 'Email Address or Username' : 'Corporate Email'}
                      </label>
                      <input
                        id="auth-identifier"
                        type={staffAuthMode === 'signin' ? 'text' : 'email'}
                        required
                        autoComplete="username"
                        value={loginIdentifier}
                        onChange={(e) => setLoginIdentifier(e.target.value)}
                        readOnly={staffAuthMode === 'claim'}
                        placeholder={staffAuthMode === 'signin' ? 'name@ultraaluminium.com or username' : 'name@ultraaluminium.com'}
                        className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 read-only:bg-slate-50"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label htmlFor="auth-password" className="block text-xs font-medium text-slate-700">
                          {staffAuthMode === 'claim'
                            ? 'New Super Admin Password (min 12 chars)'
                            : staffAuthMode === 'register'
                              ? 'Password (min 12 chars)'
                              : 'Password'}
                        </label>
                        {staffAuthMode === 'signin' && (
                          <button
                            type="button"
                            onClick={openForgotPassword}
                            className="text-xs font-semibold text-blue-700 hover:text-blue-900 underline-offset-2 hover:underline"
                          >
                            Forgot Password?
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <input
                          id="auth-password"
                          type={showLoginPassword ? 'text' : 'password'}
                          required
                          autoComplete={staffAuthMode === 'signin' ? 'current-password' : 'new-password'}
                          minLength={staffAuthMode === 'signin' ? 1 : 12}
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

                    {(staffAuthMode === 'register' || staffAuthMode === 'claim') && loginPassword.length > 0 && (
                      <div className="text-[11px] space-y-1 pt-0.5">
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

                    <button
                      type="submit"
                      disabled={
                        signingIn ||
                        ((staffAuthMode === 'register' || staffAuthMode === 'claim') && !registerPwdEval.valid)
                      }
                      className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                    >
                      <Lock className="w-4 h-4" />
                      <span>
                        {signingIn
                          ? 'Authenticating...'
                          : staffAuthMode === 'claim'
                            ? 'Set Password & Send OTP'
                            : staffAuthMode === 'register'
                              ? 'Create Account & Send OTP'
                              : 'Continue to Verification'}
                      </span>
                    </button>
                  </form>
                )}

                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Every role—including Super User—requires single-use email OTP verification (5-minute validity) on sign-in. All security events are logged immutably.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Step 2: Two-Step Verification & Account Creation Wizard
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
              <span>Step 1 Complete · Identity Verified ({staffUser.email})</span>
            </div>
            <h1 className="text-xl font-semibold text-slate-900">
              {userProfile ? 'Complete Two-Step Re-Verification' : 'Step 2 · Account Creation & Two-Step Verification'}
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
          {isSuperUserEmail && (
            <div className="p-4 rounded-lg bg-blue-50 border border-blue-200 flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-slate-900">Super User Account Detected</p>
                <p className="text-xs text-slate-700">
                  Your verified email (<span className="font-mono">{SUPER_ADMIN_EMAIL}</span>) will be provisioned with full Super User governance privileges over all users and orders.
                </p>
              </div>
            </div>
          )}

          {error && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* Account Profile Details */}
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

          {/* Two-Step Verification Method */}
          <div className="space-y-4 pt-6 border-t border-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Two-Step Verification</h2>
                <p className="text-xs text-slate-600">
                  Verify possession of your secondary factor before activating your account.
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => {
                    setMethod('totp');
                    setOtpCode('');
                    setError(null);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                    method === 'totp'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>Authenticator App</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMethod('email_otp');
                    setOtpCode('');
                    setError(null);
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                    method === 'email_otp'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Mail className="w-3.5 h-3.5" />
                  <span>6-Digit Email Code</span>
                </button>
              </div>
            </div>

            {method === 'totp' ? (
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
                    <p className="text-xs text-slate-600">
                      Or enter this setup key manually into your authenticator app:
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
                    <p className="text-xs text-slate-600">
                      Valid for 10 minutes. Verified server-side via HMAC challenge token.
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
              Account status activates immediately upon two-step verification.
            </span>
            <button
              type="submit"
              disabled={submittingProfile || otpCode.length !== 6}
              className="px-6 py-2.5 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {submittingProfile ? 'Verifying & Creating Account...' : 'Verify & Activate Account'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
