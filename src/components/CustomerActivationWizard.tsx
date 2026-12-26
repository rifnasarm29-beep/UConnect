import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import {
  portalInspectActivationLink,
  portalSendActivationOtp,
  portalSetActivationPassword,
  portalVerifyActivationOtp,
  portalVerifyActivationTempPassword,
  type CustomerKpis,
} from '../lib/portalApi';
import type { CustomerPortalAccount } from '../types';

interface CustomerSessionPayload {
  sessionToken: string;
  sessionType?: 'customer';
  expiresAt: number;
  idleTimeoutMinutes: number;
  customer: CustomerPortalAccount;
  kpis: CustomerKpis;
}

interface CustomerActivationWizardProps {
  token: string;
  onAuthenticated: (session: CustomerSessionPayload) => void;
  onBackToLogin: () => void;
}

type OnboardingStep =
  | 'loading'
  | 'invalid'
  | 'temp_password'
  | 'profile'
  | 'verify'
  | 'password_modal'
  | 'done';

const STEP_ITEMS: {
  id: 'temp_password' | 'profile' | 'verify' | 'password_modal';
  num: number;
  label: string;
}[] = [
  { id: 'temp_password', num: 1, label: 'Temp password' },
  { id: 'profile', num: 2, label: 'Details' },
  { id: 'verify', num: 3, label: '2-step code' },
  { id: 'password_modal', num: 4, label: 'Password' },
];

export const CustomerActivationWizard: React.FC<CustomerActivationWizardProps> = ({
  token,
  onAuthenticated,
  onBackToLogin,
}) => {
  const [step, setStep] = useState<OnboardingStep>('loading');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Customer identity from inspect (no contact/verification details revealed yet!)
  const [customerCode, setCustomerCode] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [expiresAt, setExpiresAt] = useState<string | null>(null);

  // Step 1: Temporary password gate
  const [tempPassword, setTempPassword] = useState('');
  const [showTempPassword, setShowTempPassword] = useState(false);
  const [tempPasswordProofToken, setTempPasswordProofToken] = useState<string | null>(null);

  // Step 2: Editable Profile & 2-Step Verification Source (ONLY populated after temp password passes!)
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [verifyMethod, setVerifyMethod] = useState<'sms_otp' | 'email_otp'>('sms_otp');

  // Step 3: 2-Step OTP Verification
  const [maskedDestination, setMaskedDestination] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<'smtp' | 'sms' | 'sandbox_direct'>('sandbox_direct');
  const [otpChallengeToken, setOtpChallengeToken] = useState<string | undefined>(undefined);
  const [previewCode, setPreviewCode] = useState<string | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [activationProofToken, setActivationProofToken] = useState<string | null>(null);

  // Step 4: Separate Password Setup Modal
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Done screen summary + saved session so user can open the portal right away
  const [savedSession, setSavedSession] = useState<CustomerSessionPayload | null>(null);

  const clearUrlHash = () => {
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', `${window.location.pathname}#customer-portal`);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setStep('loading');
    setError(null);
    setModalError(null);
    setTempPassword('');
    setShowTempPassword(false);
    setTempPasswordProofToken(null);
    setPhone('');
    setEmail('');
    setVerifyMethod('sms_otp');
    setOtpChallengeToken(undefined);
    setOtpCode('');
    setPassword('');
    setSavedSession(null);
    setActivationProofToken(null);

    void (async () => {
      try {
        const res = await portalInspectActivationLink(token);
        if (cancelled) return;
        setCustomerCode(res.customerCode || '');
        setCustomerName(res.customerName || '');
        setCompanyName(res.companyName || res.customerName || res.customerCode || '');
        setExpiresAt(res.expiresAt || null);
        // Always require the temporary password first before displaying verification source details
        setStep('temp_password');
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : 'This one-time link is not valid. Ask the Super User for a new link.'
        );
        setStep('invalid');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleVerifyTempPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tempPassword.trim();
    if (!trimmed) {
      setError('Enter the temporary password provided by Ultra Aluminium staff.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await portalVerifyActivationTempPassword({
        token,
        tempPassword: trimmed,
      });
      setTempPasswordProofToken(res.tempPasswordProofToken);
      setCustomerCode(res.customerCode || customerCode);
      setCustomerName(res.customerName || customerName);
      setCompanyName(res.companyName || companyName);
      setPhone(res.phone || '');
      setEmail(res.email || '');
      setVerifyMethod(res.preferredVerificationMethod === 'email_otp' ? 'email_otp' : 'sms_otp');
      setStep('profile');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Incorrect temporary password. Please check and try again.'
      );
    } finally {
      setBusy(false);
    }
  };

  const sendOtpCode = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setError(null);

    if (!tempPasswordProofToken) {
      setError('Verify your temporary password first.');
      setStep('temp_password');
      return;
    }

    const cleanPhone = phone.replace(/[\s\-()]/g, '');
    const cleanEmail = email.trim().toLowerCase();

    if (!/^\+?\d{7,15}$/.test(cleanPhone)) {
      setError('Enter a valid contact number: 7 to 15 digits, with country code.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      setError('Enter a valid email address.');
      return;
    }

    setBusy(true);
    try {
      const res = await portalSendActivationOtp({
        token,
        tempPasswordProofToken,
        phone: cleanPhone,
        email: cleanEmail,
        verifyMethod: verifyMethod === 'email_otp' ? 'email' : 'phone',
      });
      setPhone(cleanPhone);
      setEmail(cleanEmail);
      setMaskedDestination(
        res.maskedDestination || (verifyMethod === 'email_otp' ? cleanEmail : cleanPhone)
      );
      setDeliveryMode(res.deliveryMode);
      setOtpChallengeToken(res.otpChallengeToken);
      setPreviewCode(res.verificationCodePreview || null);
      setOtpCode('');
      setStep('verify');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send verification code.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tempPasswordProofToken) {
      setError('Verify your temporary password first.');
      setStep('temp_password');
      return;
    }
    const cleaned = otpCode.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError('Enter the 6-digit code.');
      return;
    }
    setBusy(true);
    setError(null);
    setModalError(null);
    try {
      const res = await portalVerifyActivationOtp({
        token,
        tempPasswordProofToken,
        otpChallengeToken,
        otp: cleaned,
      });
      setActivationProofToken(res.activationProofToken);
      setPassword('');
      setShowPassword(false);
      setStep('password_modal');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The code is wrong. Check it and try again.');
    } finally {
      setBusy(false);
    }
  };

  const handleSavePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activationProofToken) {
      setModalError('Verification session expired. Please verify your code again.');
      setStep('verify');
      return;
    }
    if (password.length < 6) {
      setModalError('Use at least 6 characters.');
      return;
    }
    setBusy(true);
    setModalError(null);
    try {
      const res = await portalSetActivationPassword({
        activationProofToken,
        token,
        password,
      });
      clearUrlHash();
      setSavedSession(res);
      setStep('done');
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Unable to save password.');
    } finally {
      setBusy(false);
    }
  };

  const stepIndex =
    step === 'temp_password'
      ? 0
      : step === 'profile'
        ? 1
        : step === 'verify'
          ? 2
          : step === 'password_modal'
            ? 3
            : 4;

  const expiryLabel = expiresAt
    ? new Date(expiresAt).toLocaleString(undefined, {
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';

  const methodLabel = verifyMethod === 'email_otp' ? 'Email' : 'Contact number';

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="space-y-1">
        <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700">
          <ShieldCheck className="w-3.5 h-3.5" />
          <span>One-time customer setup</span>
        </div>
        <h2 className="font-display text-xl sm:text-2xl font-bold text-slate-900 tracking-tight">
          {step === 'invalid' && 'Link not valid'}
          {step === 'loading' && 'Checking your link...'}
          {step === 'temp_password' && 'Enter temporary password'}
          {step === 'profile' && 'Verification source details'}
          {step === 'verify' && 'Two-step verification'}
          {step === 'password_modal' && 'Two-step verification complete'}
          {step === 'done' && 'Your account is ready'}
        </h2>
        {(companyName || customerCode) && step !== 'invalid' && step !== 'loading' && (
          <p className="text-xs text-slate-600">
            {companyName || customerName}{' '}
            {customerCode && <span className="font-mono font-semibold text-blue-700">({customerCode})</span>}
            {expiryLabel && (step === 'temp_password' || step === 'profile')
              ? ` · Link expires ${expiryLabel}`
              : ''}
          </p>
        )}
      </div>

      {/* 4-Step Indicator (Temp password -> Details -> 2-step code -> Password) */}
      {(step === 'temp_password' ||
        step === 'profile' ||
        step === 'verify' ||
        step === 'password_modal') && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {STEP_ITEMS.map((item, idx) => {
            const active = idx === stepIndex;
            const done = idx < stepIndex;
            return (
              <div
                key={item.id}
                className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg border text-[11px] font-semibold ${
                  active
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-950'
                    : done
                      ? 'bg-white border-emerald-200 text-emerald-700'
                      : 'bg-slate-50 border-slate-200 text-slate-400'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-full flex items-center justify-center text-[10px] shrink-0 ${
                    done
                      ? 'bg-emerald-600 text-white'
                      : active
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-200 text-slate-500'
                  }`}
                >
                  {done ? <Check className="w-2.5 h-2.5" /> : item.num}
                </span>
                <span className="truncate">{item.label}</span>
              </div>
            );
          })}
        </div>
      )}

      {error && step !== 'invalid' && step !== 'password_modal' && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2 leading-relaxed"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
          <span>{error}</span>
        </div>
      )}

      {step === 'loading' && (
        <div className="p-6 text-center text-xs text-slate-500 border border-slate-200 rounded-xl bg-white/70">
          Validating your one-time setup link...
        </div>
      )}

      {/* BLOCKED / INVALID / USED / EXPIRED */}
      {step === 'invalid' && (
        <div className="space-y-3">
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 space-y-1.5 leading-relaxed">
            <p className="font-semibold flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>{error || 'This one-time link is not valid.'}</span>
            </p>
            <p className="text-amber-900">
              Ask the Super User or Ultra Aluminium staff to create a new one-time link for your account.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              clearUrlHash();
              onBackToLogin();
            }}
            className="w-full py-2.5 px-4 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 inline-flex items-center justify-center gap-1.5"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Sign In</span>
          </button>
        </div>
      )}

      {/* STEP 1: TEMPORARY PASSWORD GATE (must pass BEFORE revealing verification source details) */}
      {step === 'temp_password' && (
        <form onSubmit={(e) => void handleVerifyTempPassword(e)} className="space-y-3.5 text-xs">
          <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-emerald-950 leading-relaxed flex items-start gap-2.5">
            <KeyRound className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>
              Enter the <strong>temporary password</strong> provided by Ultra Aluminium staff to unlock
              your verification source details and set up your account.
            </span>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="invite-temp-password" className="block font-medium text-slate-700">
              Temporary password
            </label>
            <div className="relative">
              <input
                id="invite-temp-password"
                type={showTempPassword ? 'text' : 'password'}
                required
                autoFocus
                autoComplete="one-time-code"
                value={tempPassword}
                onChange={(e) => setTempPassword(e.target.value)}
                placeholder="e.g. Tmp-1234"
                className="w-full pl-3.5 pr-10 py-2.5 text-sm font-mono border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
              <button
                type="button"
                aria-label={showTempPassword ? 'Hide temporary password' : 'Show temporary password'}
                onClick={() => setShowTempPassword((prev) => !prev)}
                className="p-1.5 text-slate-400 hover:text-slate-700 absolute right-2 top-1/2 -translate-y-1/2"
              >
                {showTempPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={busy || !tempPassword.trim()}
            className="btn-sunshine w-full py-2.5 px-5 rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            {busy ? 'Checking...' : 'Verify temporary password'}
          </button>
        </form>
      )}

      {/* STEP 2: VERIFICATION SOURCE DETAILS & PROFILE (ONLY visible after temp password passes) */}
      {step === 'profile' && tempPasswordProofToken && (
        <form onSubmit={(e) => void sendOtpCode(e)} className="space-y-3.5 text-xs">
          <p className="text-slate-600 leading-relaxed">
            Review or update your contact number and email address, then choose your two-step verification source.
          </p>

          <div className="space-y-1">
            <label htmlFor="invite-phone" className="block font-medium text-slate-700">
              Contact number
            </label>
            <input
              id="invite-phone"
              type="tel"
              required
              autoComplete="tel"
              placeholder="+94771234567"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="invite-email" className="block font-medium text-slate-700">
              Email address
            </label>
            <input
              id="invite-email"
              type="email"
              required
              autoComplete="email"
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full px-3 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
            />
          </div>

          <div className="space-y-1.5 pt-1">
            <p className="font-semibold text-slate-800">Two-step verification method</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setVerifyMethod('sms_otp')}
                className={`p-3 rounded-xl border text-left transition-all flex items-start gap-2.5 ${
                  verifyMethod === 'sms_otp'
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-950 ring-1 ring-emerald-500'
                    : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
                }`}
              >
                <Smartphone className={`w-4 h-4 shrink-0 mt-0.5 ${verifyMethod === 'sms_otp' ? 'text-emerald-700' : 'text-slate-400'}`} />
                <div>
                  <div className="font-semibold">Contact number</div>
                  <div className="text-[11px] text-slate-500">SMS 6-digit code</div>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setVerifyMethod('email_otp')}
                className={`p-3 rounded-xl border text-left transition-all flex items-start gap-2.5 ${
                  verifyMethod === 'email_otp'
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-950 ring-1 ring-emerald-500'
                    : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
                }`}
              >
                <Mail className={`w-4 h-4 shrink-0 mt-0.5 ${verifyMethod === 'email_otp' ? 'text-emerald-700' : 'text-slate-400'}`} />
                <div>
                  <div className="font-semibold">Email</div>
                  <div className="text-[11px] text-slate-500">Email 6-digit code</div>
                </div>
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={busy}
            className="btn-sunshine w-full py-2.5 px-5 rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            {busy ? 'Sending code...' : 'Continue'}
          </button>
        </form>
      )}

      {/* STEP 3: TWO-STEP VERIFICATION OTP */}
      {step === 'verify' && (
        <form onSubmit={(e) => void handleVerifyOtp(e)} className="space-y-4 text-xs">
          <p className="text-slate-600 leading-relaxed">
            Enter the 6-digit code sent to your{' '}
            <strong className="text-slate-900">{methodLabel}</strong>:{' '}
            <span className="font-mono font-semibold text-slate-900">{maskedDestination}</span>
          </p>

          {deliveryMode === 'sandbox_direct' && previewCode && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 flex flex-wrap items-center justify-between gap-2">
              <span className="leading-snug">
                Demo preview code (SMS/SMTP not configured):
              </span>
              <span className="font-mono text-base font-bold tracking-[0.25em] bg-white px-3 py-1 rounded-lg border border-amber-300 tabular-nums">
                {previewCode}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="invite-otp" className="block font-medium text-slate-700">
              6-digit code
            </label>
            <input
              id="invite-otp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              autoFocus
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              className="w-full px-4 py-3 text-lg font-mono tracking-[0.35em] text-center border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600 tabular-nums"
            />
            <p className="text-[11px] text-slate-500">Code expires in 5 minutes.</p>
          </div>

          <button
            type="submit"
            disabled={busy || otpCode.length !== 6}
            className="btn-sunshine w-full py-2.5 px-5 rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            {busy ? 'Verifying...' : 'Verify'}
          </button>

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep('profile');
              }}
              className="text-slate-600 hover:text-slate-900 font-medium"
            >
              Change details
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void sendOtpCode()}
              className="px-3 py-1.5 font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-50"
            >
              Send a new code
            </button>
          </div>
        </form>
      )}

      {/* Placeholder summary card behind the separate Password Setup Modal */}
      {step === 'password_modal' && (
        <div className="p-4 rounded-xl bg-emerald-50/80 border border-emerald-200 text-xs text-emerald-950 space-y-2">
          <div className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>Two-step verification completed via {methodLabel}</span>
          </div>
          <p className="text-emerald-900">
            Finish setting up your simple password in the popup window to activate your account.
          </p>
        </div>
      )}

      {/* DONE SCREEN */}
      {step === 'done' && (
        <div className="space-y-4 text-xs">
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 flex items-start gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="text-sm font-bold text-emerald-950">Your account is ready</p>
              <p className="text-emerald-900 leading-relaxed">
                This one-time link has been used and cannot be opened again.
              </p>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Contact number</span>
              <span className="font-mono font-semibold text-slate-900">{phone}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-500">Email address</span>
              <span className="font-medium text-slate-900 break-all text-right">{email}</span>
            </div>
            <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200">
              <span className="text-slate-500">Two-step verification</span>
              <span className="font-semibold text-emerald-700">{methodLabel}</span>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            {savedSession && (
              <button
                type="button"
                onClick={() => onAuthenticated(savedSession)}
                className="btn-sunshine flex-1 py-2.5 px-4 rounded-xl text-sm font-semibold"
              >
                Open Customer Portal
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                clearUrlHash();
                onBackToLogin();
              }}
              className="px-4 py-2.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50"
            >
              Back to Sign In
            </button>
          </div>
        </div>
      )}

      {step !== 'invalid' && step !== 'done' && (
        <div className="pt-2 border-t border-slate-200/80 flex justify-between items-center text-xs">
          <button
            type="button"
            onClick={() => {
              clearUrlHash();
              onBackToLogin();
            }}
            className="text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Sign In</span>
          </button>
          <span className="text-[11px] text-slate-400">One-time secure link</span>
        </div>
      )}

      {/* SEPARATE STEP 4 MODAL: SIMPLE PASSWORD SETUP WINDOW */}
      {step === 'password_modal' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="setup-password-title"
          className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={(e) => void handleSavePassword(e)}
            className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-5 sm:p-6 space-y-4"
          >
            <div className="space-y-1">
              <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                <Lock className="w-4 h-4" />
                <span>Step 4 of 4</span>
              </div>
              <h3
                id="setup-password-title"
                className="font-display text-lg font-bold text-slate-900"
              >
                Set up your password
              </h3>
              <p className="text-xs text-slate-600 leading-relaxed">
                Two-step verification is done. Create a simple password for your account.
              </p>
            </div>

            {modalError && (
              <div
                role="alert"
                className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                <span>{modalError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="simple-new-password" className="block text-xs font-medium text-slate-700">
                Password
              </label>
              <div className="relative">
                <input
                  id="simple-new-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  autoFocus
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 6 characters"
                  className="w-full pl-3.5 pr-10 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
                <button
                  type="button"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="p-1.5 text-slate-400 hover:text-slate-700 absolute right-2 top-1/2 -translate-y-1/2"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[11px] text-slate-500">
                At least 6 characters. No symbols or uppercase rules needed.
              </p>
            </div>

            <button
              type="submit"
              disabled={busy || password.length < 6}
              className="btn-sunshine w-full py-2.5 px-5 rounded-xl text-sm font-semibold disabled:opacity-60"
            >
              {busy ? 'Saving password...' : 'Save password'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
