import React, { useEffect, useState } from 'react';
import {
  claimSuperAdminWithAwsPassword,
  fetchAwsAuthStatus,
  registerWithAwsPassword,
  signInWithAwsPassword,
  signInWithGoogleOAuth,
  signOut,
  type AwsAuthStatus,
  type User,
} from '../lib/awsAuthClient';
import { doc, serverTimestamp, setDoc, updateDoc } from '../lib/awsDbClient';
import {
  CheckCircle2,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import {
  auth,
  db,
  extractErrorMessage,
  handleFirestoreError,
  OperationType,
} from '../lib/firebase';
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
  firebaseUser: User | null;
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
  firebaseUser,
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
  const [staffAuthMode, setStaffAuthMode] = useState<'signin' | 'register' | 'claim'>('signin');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [registerName, setRegisterName] = useState('');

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
    firebaseUser?.email?.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();

  useEffect(() => {
    let active = true;
    fetchAwsAuthStatus()
      .then((status) => {
        if (!active) return;
        setAuthStatus(status);
        if (!status.superAdminPasswordConfigured) {
          setStaffAuthMode('claim');
          setLoginEmail(status.superAdminEmail || SUPER_ADMIN_EMAIL);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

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
    if (firebaseUser) {
      setDisplayName((prev) => prev || firebaseUser.displayName || '');
      if (userProfile) {
        setDisplayName(userProfile.displayName || firebaseUser.displayName || '');
        setDepartment(userProfile.department || 'Operations');
        setPhone(userProfile.phone || '');
      }
    }
  }, [firebaseUser, userProfile]);

  const readJsonSafe = async (res: Response): Promise<Record<string, any>> => {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return {};
    }
    try {
      return (await res.json()) as Record<string, any>;
    } catch {
      return {};
    }
  };

  const initTotpSetup = async (user: User) => {
    if (!user.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const res = await fetch('/api/2fa/totp/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: user.uid, email: user.email }),
      });
      const data = await readJsonSafe(res);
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
      firebaseUser &&
      firebaseUser.email &&
      (!userProfile || !userProfile.twoFactorVerified) &&
      method === 'totp' &&
      !totpSetupToken
    ) {
      void initTotpSetup(firebaseUser);
    }
  }, [authLoading, profileLoading, firebaseUser, userProfile, method, totpSetupToken]);

  const handleAwsPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSigningIn(true);
    setError(null);
    try {
      const cleanEmail = loginEmail.trim().toLowerCase();
      if (staffAuthMode === 'claim') {
        await claimSuperAdminWithAwsPassword({
          email: cleanEmail,
          password: loginPassword,
          displayName: registerName.trim() || 'Super User',
        });
      } else if (staffAuthMode === 'register') {
        await registerWithAwsPassword({
          email: cleanEmail,
          password: loginPassword,
          displayName: registerName.trim(),
        });
      } else {
        await signInWithAwsPassword(cleanEmail, loginPassword);
      }
      setLoginPassword('');
    } catch (err) {
      setError(extractErrorMessage(err, 'Authentication failed. Please check your credentials and try again.'));
    } finally {
      setSigningIn(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setError(null);
    try {
      await signInWithGoogleOAuth();
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setError('Google Sign-In window was closed before completing sign-in. Please try again.');
      } else if (code === 'auth/popup-blocked') {
        setError('Your browser blocked the Google Sign-In popup. Allow popups for this site and try again.');
      } else if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        if (authStatus && !authStatus.superAdminPasswordConfigured) {
          setStaffAuthMode('claim');
          setLoginEmail(authStatus.superAdminEmail || SUPER_ADMIN_EMAIL);
        }
        setError(
          `Google Sign-In is blocked because "${host}" is not yet in Firebase Authorized Domains (Authentication → Settings → Authorized domains). Add "${host}" there to enable Google Sign-In, or use the Email & Password / Super Admin Setup login above right now.`
        );
      } else if (code === 'auth/network-request-failed') {
        setError('Network error while connecting to Google Sign-In. Check your connection and try again.');
      } else {
        setError(extractErrorMessage(err, 'Google Sign-In failed. Please try again.'));
      }
    } finally {
      setSigningIn(false);
    }
  };

  const handleSendEmailOtp = async () => {
    if (!firebaseUser?.email) return;
    setBusy2FA(true);
    setError(null);
    try {
      const res = await fetch('/api/2fa/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: firebaseUser.uid, email: firebaseUser.email }),
      });
      const data = await readJsonSafe(res);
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
    if (!firebaseUser?.email) return;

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
        const res = await fetch('/api/2fa/totp/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uid: firebaseUser.uid,
            email: firebaseUser.email,
            code: cleanedCode,
            setupToken: totpSetupToken,
          }),
        });
        const data = await readJsonSafe(res);
        if (!res.ok || !data.proofToken) {
          throw new Error(data.error || 'Authenticator code verification failed.');
        }
        proofToken = data.proofToken;
      } else {
        if (!emailChallengeToken) throw new Error('Request an email verification code first.');
        const res = await fetch('/api/2fa/email/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uid: firebaseUser.uid,
            email: firebaseUser.email,
            code: cleanedCode,
            challengeToken: emailChallengeToken,
          }),
        });
        const data = await readJsonSafe(res);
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
          await setDoc(doc(db, 'users', firebaseUser.uid), {
            uid: firebaseUser.uid,
            email: firebaseUser.email,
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
            salesOrderAccessUpdatedBy: isSuperUserEmail ? firebaseUser.email : 'system_onboarding',
            salesOrderAccessUpdatedAt: nowIso,
            canEditCustomerMaster: isSuperUserEmail,
            customerMasterAccessUpdatedBy: isSuperUserEmail ? firebaseUser.email : '',
            customerMasterAccessUpdatedAt: isSuperUserEmail ? nowIso : '',
            canEditItemMaster: isSuperUserEmail,
            itemMasterAccessUpdatedBy: isSuperUserEmail ? firebaseUser.email : '',
            itemMasterAccessUpdatedAt: isSuperUserEmail ? nowIso : '',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, `users/${firebaseUser.uid}`);
        }

        await recordAuditLog({
          actorUid: firebaseUser.uid,
          actorEmail: firebaseUser.email,
          actorName: cleanName,
          action: 'USER_CREATED_2FA',
          targetType: 'user',
          targetId: firebaseUser.uid,
          summary: `Account created and verified via ${method === 'totp' ? 'Authenticator TOTP' : 'Email OTP'} (${assignedRole})`,
        });
      } else {
        // Re-verification after Super User reset
        try {
          await updateDoc(doc(db, 'users', firebaseUser.uid), {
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
          handleFirestoreError(err, OperationType.UPDATE, `users/${firebaseUser.uid}`);
        }

        await recordAuditLog({
          actorUid: firebaseUser.uid,
          actorEmail: firebaseUser.email,
          action: 'USER_CREATED_2FA',
          targetType: 'user',
          targetId: firebaseUser.uid,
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
  if (firebaseUser && userProfile && userProfile.accountStatus === 'suspended') {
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
  if (!firebaseUser) {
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
                    <p className="text-sm font-semibold text-slate-900">Google Auth</p>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      Verified OAuth identity with cryptographic email validation.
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
                    <span>Internal Staff · AWS Database Auth & 2FA</span>
                  </div>
                  <h2 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
                    {staffAuthMode === 'claim'
                      ? 'First-Run Super Admin Setup'
                      : staffAuthMode === 'register'
                        ? 'Create Staff Account'
                        : 'Sign in to continue'}
                  </h2>
                  <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                    {staffAuthMode === 'claim'
                      ? `Claim initial AWS password access for Super User (${SUPER_ADMIN_EMAIL}).`
                      : 'Sign in with your corporate email & password stored in the AWS database, or use Google Sign-In.'}
                  </p>
                </div>

                <div className="flex flex-wrap gap-1.5 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => {
                      setStaffAuthMode('signin');
                      setError(null);
                    }}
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
                        setLoginEmail(authStatus.superAdminEmail || SUPER_ADMIN_EMAIL);
                        setError(null);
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

                {error && (
                  <div className="p-3.5 rounded-xl bg-red-50/90 border border-red-200 text-xs text-red-700">
                    {error}
                  </div>
                )}

                <form onSubmit={(e) => void handleAwsPasswordSubmit(e)} className="space-y-3">
                  {(staffAuthMode === 'register' || staffAuthMode === 'claim') && (
                    <div>
                      <label className="block text-xs font-medium text-slate-700 mb-1">Full Name</label>
                      <input
                        type="text"
                        value={registerName}
                        onChange={(e) => setRegisterName(e.target.value)}
                        placeholder={staffAuthMode === 'claim' ? 'Super User' : 'Enter your full name'}
                        className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                      />
                    </div>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">Corporate Email</label>
                    <input
                      type="email"
                      required
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      readOnly={staffAuthMode === 'claim'}
                      placeholder="name@ultraaluminium.com"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 read-only:bg-slate-50"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      {staffAuthMode === 'claim' ? 'New Super Admin Password (min 8 chars)' : 'Password'}
                    </label>
                    <input
                      type="password"
                      required
                      minLength={staffAuthMode === 'claim' ? 8 : 6}
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={signingIn}
                    className="btn-sunshine w-full py-3 px-5 rounded-xl disabled:opacity-60 text-sm font-semibold flex items-center justify-center gap-2 whitespace-nowrap"
                  >
                    <Lock className="w-4 h-4" />
                    <span>
                      {signingIn
                        ? 'Authenticating...'
                        : staffAuthMode === 'claim'
                          ? 'Set Super Admin Password & Continue'
                          : staffAuthMode === 'register'
                            ? 'Create Account & Continue'
                            : 'Sign In with Password'}
                    </span>
                  </button>
                </form>

                <div className="relative flex items-center py-1">
                  <div className="flex-grow border-t border-slate-200" />
                  <span className="shrink mx-3 text-[11px] uppercase tracking-wider text-slate-400">or</span>
                  <div className="flex-grow border-t border-slate-200" />
                </div>

                <button
                  type="button"
                  onClick={() => void handleGoogleSignIn()}
                  disabled={signingIn}
                  className="w-full py-2.5 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>Continue with Google</span>
                </button>

                <p className="text-[11px] text-slate-500 leading-relaxed">
                  All records, permissions, and audit logs are guarded on the AWS backend and persisted in Amazon RDS PostgreSQL.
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
              <span>Step 1 Complete · Identity Verified ({firebaseUser.email})</span>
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
                        onClick={() => void initTotpSetup(firebaseUser)}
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
                      Send a 6-digit verification code to <span className="font-mono">{firebaseUser.email}</span>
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
                        Verification code dispatched to {firebaseUser.email}. Check your inbox.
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
