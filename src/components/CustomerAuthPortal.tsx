import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  CheckCircle2,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import {
  portalListPublicCustomers,
  portalPasswordLogin,
  portalRequestLoginOtp,
  portalVerifyLoginOtp,
  type CustomerKpis,
  type PublicCustomerDirectoryItem,
} from '../lib/portalApi';
import type { CustomerPortalAccount } from '../types';

const MSG_CUSTOMER_NOT_REGISTERED =
  'Your customer account is not registered with Ultra Aluminium. Please contact the company to get registered and become an authorized Ultra Aluminium Dealer.';

interface CustomerAuthPortalProps {
  onAuthenticated: (session: {
    sessionToken: string;
    sessionType?: 'customer' | 'super_user_test';
    expiresAt: number;
    idleTimeoutMinutes: number;
    customer: CustomerPortalAccount;
    kpis: CustomerKpis;
  }) => void;
  onSwitchToInternal: () => void;
}

type LoginStep = 1 | 2 | 3;
type AuthMode = 'email_otp' | 'sms_otp' | 'password';

export const CustomerAuthPortal: React.FC<CustomerAuthPortalProps> = ({
  onAuthenticated,
  onSwitchToInternal,
}) => {
  const [step, setStep] = useState<LoginStep>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  // Step 1: Search & select registered customer
  const [searchQuery, setSearchQuery] = useState('');
  const [customers, setCustomers] = useState<PublicCustomerDirectoryItem[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [showNotFoundNotice, setShowNotFoundNotice] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<PublicCustomerDirectoryItem | null>(null);

  // Step 2: Auth mode & credentials
  const [authMode, setAuthMode] = useState<AuthMode>('email_otp');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Step 3: OTP verification
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [otpChannel, setOtpChannel] = useState<'email_otp' | 'sms_otp'>('email_otp');
  const [otpCode, setOtpCode] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<'smtp' | 'sms' | 'sandbox_direct' | null>(null);
  const [previewCode, setPreviewCode] = useState<string | null>(null);
  const [expiresInSeconds, setExpiresInSeconds] = useState<number>(600);
  const [resendCooldown, setResendCooldown] = useState<number>(0);
  const [remainingResends, setRemainingResends] = useState<number | null>(null);

  const contactInputRef = useRef<HTMLInputElement>(null);
  const otpInputRef = useRef<HTMLInputElement>(null);

  // Fetch public minimal customer directory (debounced)
  useEffect(() => {
    if (step !== 1) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setLoadingList(true);
      setListError(null);
      try {
        const list = await portalListPublicCustomers(searchQuery);
        if (!cancelled) setCustomers(list);
      } catch (err) {
        if (!cancelled) {
          setListError(err instanceof Error ? err.message : 'Unable to load customer list.');
        }
      } finally {
        if (!cancelled) setLoadingList(false);
      }
    }, searchQuery ? 200 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, step]);

  // Cooldown countdown timer for resend OTP
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  // Focus active step input
  useEffect(() => {
    if (step === 2) {
      window.setTimeout(() => contactInputRef.current?.focus(), 60);
    } else if (step === 3) {
      window.setTimeout(() => otpInputRef.current?.focus(), 60);
    }
  }, [step, authMode]);

  const resetOtpState = () => {
    setChallengeToken(null);
    setOtpCode('');
    setDeliveryMode(null);
    setPreviewCode(null);
    setResendCooldown(0);
    setRemainingResends(null);
  };

  const handleSelectCustomer = (item: PublicCustomerDirectoryItem) => {
    setSelectedCustomer(item);
    setError(null);
    setInfoMessage(null);
    setShowNotFoundNotice(false);
    setEmail('');
    setPhone('');
    setPassword('');
    const pref = item.preferredVerificationMethod === 'sms_otp' ? 'sms_otp' : 'email_otp';
    setAuthMode(pref);
    setOtpChannel(pref);
    resetOtpState();
    setStep(2);
  };

  const handleBackToStep1 = () => {
    setError(null);
    setInfoMessage(null);
    resetOtpState();
    setStep(1);
  };

  const handleBackToStep2 = () => {
    setError(null);
    setInfoMessage(null);
    resetOtpState();
    setStep(2);
  };

  const sendOtp = async (overrideChannel?: 'email_otp' | 'sms_otp') => {
    if (!selectedCustomer) {
      setError(MSG_CUSTOMER_NOT_REGISTERED);
      setStep(1);
      return;
    }
    const channel: 'email_otp' | 'sms_otp' =
      overrideChannel || (authMode === 'sms_otp' ? 'sms_otp' : 'email_otp');
    const cleanEmail = email.trim().toLowerCase();
    const cleanPhone = phone.trim();

    if (channel === 'email_otp' && !cleanEmail) {
      setError('Please enter your registered authorized email address.');
      return;
    }
    if (channel === 'sms_otp' && cleanPhone.replace(/\D/g, '').length < 7) {
      setError('Please enter your registered mobile / contact number.');
      return;
    }

    setBusy(true);
    setError(null);
    setInfoMessage(null);
    try {
      const res = await portalRequestLoginOtp({
        customerCode: selectedCustomer.customerCode,
        channel,
        ...(channel === 'email_otp' ? { email: cleanEmail } : { phone: cleanPhone }),
      });
      setChallengeToken(res.challengeToken);
      setOtpChannel(res.channel || channel);
      setDeliveryMode(res.deliveryMode);
      setPreviewCode(res.verificationCodePreview || null);
      setExpiresInSeconds(res.expiresInSeconds || 600);
      setResendCooldown(res.resendCooldownSeconds || 60);
      setRemainingResends(
        typeof res.remainingHourlyResends === 'number' ? res.remainingHourlyResends : null
      );
      setOtpCode('');
      setStep(3);
      if (res.deliveryMode === 'smtp') {
        setInfoMessage(`A 6-digit one-time password has been sent to ${cleanEmail}.`);
      } else if (res.deliveryMode === 'sms') {
        setInfoMessage(`A 6-digit one-time password has been sent by SMS to ${cleanPhone}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send verification OTP.');
    } finally {
      setBusy(false);
    }
  };

  const handleStep2Submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer) return;

    if (authMode === 'password') {
      const identifier = (email || phone).trim();
      if (!identifier || !password) {
        setError('Enter your registered email or mobile number and your password.');
        return;
      }
      setBusy(true);
      setError(null);
      setInfoMessage(null);
      try {
        const res = await portalPasswordLogin({
          customerCode: selectedCustomer.customerCode,
          identifier,
          password,
        });
        onAuthenticated(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Incorrect email/mobile or password.');
      } finally {
        setBusy(false);
      }
      return;
    }

    await sendOtp(authMode);
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomer || !challengeToken) {
      setError('Verification session expired. Please request a new OTP.');
      setStep(2);
      return;
    }
    const cleanCode = otpCode.replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setError('Enter the 6-digit one-time password.');
      return;
    }

    setBusy(true);
    setError(null);
    setInfoMessage(null);
    try {
      const res = await portalVerifyLoginOtp({
        customerCode: selectedCustomer.customerCode,
        channel: otpChannel,
        ...(otpChannel === 'email_otp'
          ? { email: email.trim().toLowerCase() }
          : { phone: phone.trim() }),
        challengeToken,
        code: cleanCode,
      });
      onAuthenticated(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification OTP.');
    } finally {
      setBusy(false);
    }
  };

  const expiryMinutes = Math.max(1, Math.round(expiresInSeconds / 60));

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="space-y-1.5">
        <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-700">
          <Building2 className="w-4 h-4" />
          <span>Authorized Dealer Login · OTP &amp; Password</span>
        </div>
        <h2 className="font-display text-2xl font-bold text-slate-900 tracking-tight">
          Customer Portal Sign In
        </h2>
        <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
          {step === 1 && 'Search and select your registered business name to continue.'}
          {step === 2 && 'Sign in using your preferred OTP method or your portal password.'}
          {step === 3 && 'Enter the 6-digit one-time password to access your customer dashboard.'}
        </p>
      </div>

      {/* Step Indicator */}
      <div className="grid grid-cols-3 gap-2" aria-label="Login steps">
        {[
          { num: 1 as LoginStep, label: 'Customer' },
          { num: 2 as LoginStep, label: authMode === 'password' ? 'Password' : 'Verify' },
          { num: 3 as LoginStep, label: 'OTP' },
        ].map(({ num, label }) => {
          const active = step === num;
          const done = step > num;
          return (
            <div
              key={num}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold transition-colors ${
                active
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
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
                      ? 'bg-emerald-700 text-white'
                      : 'bg-slate-200 text-slate-500'
                }`}
              >
                {done ? '✓' : num}
              </span>
              <span className="truncate">{label}</span>
            </div>
          );
        })}
      </div>

      {/* Error & Info banners */}
      {error && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50/95 border border-red-200 text-xs text-red-800 leading-relaxed"
        >
          {error}
        </div>
      )}
      {infoMessage && (
        <div className="p-3 rounded-xl bg-emerald-50/95 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2 leading-relaxed">
          <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" />
          <span>{infoMessage}</span>
        </div>
      )}

      {/* STEP 1: SELECT REGISTERED CUSTOMER NAME */}
      {step === 1 && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="cust-search-name" className="block text-xs font-medium text-slate-700">
              Select Registered Business / Customer Name
            </label>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="cust-search-name"
                type="text"
                autoComplete="organization"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setShowNotFoundNotice(false);
                }}
                placeholder="Type your business name or account code..."
                className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            {loadingList ? (
              <div className="p-5 text-center text-xs text-slate-500">
                Loading registered customers...
              </div>
            ) : listError ? (
              <div className="p-4 text-xs text-red-700 bg-red-50">{listError}</div>
            ) : customers.length === 0 ? (
              <div className="p-4 space-y-2 text-xs text-slate-700 leading-relaxed bg-amber-50/70">
                <p className="font-semibold text-amber-900">Customer not found</p>
                <p>{MSG_CUSTOMER_NOT_REGISTERED}</p>
              </div>
            ) : (
              <ul
                role="listbox"
                aria-label="Registered Ultra Aluminium customers"
                className="max-h-56 overflow-y-auto divide-y divide-slate-100"
              >
                {customers.map((item) => (
                  <li key={item.customerCode}>
                    <button
                      type="button"
                      onClick={() => handleSelectCustomer(item)}
                      className="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50/80 transition-colors flex items-center justify-between gap-3 group"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-slate-900 truncate group-hover:text-emerald-900">
                          {item.businessName || item.customerName}
                        </p>
                        <p className="text-[11px] text-slate-500 flex items-center gap-2 mt-0.5">
                          <span className="font-mono text-slate-600">{item.customerCode}</span>
                          {item.region && <span>· {item.region}</span>}
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-slate-400 group-hover:text-emerald-700 shrink-0" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <button
              type="button"
              onClick={() => setShowNotFoundNotice(true)}
              className="text-slate-600 hover:text-emerald-800 font-medium underline"
            >
              Can&apos;t find your business name?
            </button>
            <span className="text-[11px] text-slate-400">
              {customers.length} listed
            </span>
          </div>

          {showNotFoundNotice && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 leading-relaxed">
              {MSG_CUSTOMER_NOT_REGISTERED}
            </div>
          )}
        </div>
      )}

      {/* STEP 2: AUTH METHOD (EMAIL OTP / MOBILE OTP / PASSWORD) */}
      {step === 2 && selectedCustomer && (
        <form onSubmit={(e) => void handleStep2Submit(e)} className="space-y-4">
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-slate-500">Selected Customer</p>
              <p className="text-sm font-semibold text-slate-900 truncate">
                {selectedCustomer.businessName || selectedCustomer.customerName}
              </p>
              <p className="text-[11px] text-slate-600 mt-0.5 flex flex-wrap items-center gap-1.5">
                <span className="font-mono">{selectedCustomer.customerCode}</span>
                {selectedCustomer.region ? <span>· {selectedCustomer.region}</span> : null}
                <span className="text-emerald-700 font-medium">
                  · Default: {selectedCustomer.preferredVerificationMethod === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={handleBackToStep1}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 shrink-0"
            >
              Change
            </button>
          </div>

          {/* Method Toggle */}
          <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 border border-slate-200 rounded-xl text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => {
                setAuthMode('email_otp');
                setError(null);
              }}
              className={`py-1.5 px-2 rounded-lg transition-all inline-flex items-center justify-center gap-1 ${
                authMode === 'email_otp' ? 'bg-white text-emerald-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Mail className="w-3.5 h-3.5 shrink-0" />
              <span>Email OTP</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('sms_otp');
                setError(null);
              }}
              className={`py-1.5 px-2 rounded-lg transition-all inline-flex items-center justify-center gap-1 ${
                authMode === 'sms_otp' ? 'bg-white text-emerald-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5 shrink-0" />
              <span>Mobile OTP</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('password');
                setError(null);
              }}
              className={`py-1.5 px-2 rounded-lg transition-all inline-flex items-center justify-center gap-1 ${
                authMode === 'password' ? 'bg-white text-emerald-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>Password</span>
            </button>
          </div>

          {authMode === 'email_otp' && (
            <div className="space-y-1.5">
              <label htmlFor="cust-auth-email" className="block text-xs font-medium text-slate-700">
                Registered Authorized Email Address
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={contactInputRef}
                  id="cust-auth-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="authorized@company.com"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>
              {selectedCustomer.emailHint && (
                <p className="text-[11px] text-slate-500">
                  Hint: <span className="font-mono text-slate-700">{selectedCustomer.emailHint}</span>
                </p>
              )}
            </div>
          )}

          {authMode === 'sms_otp' && (
            <div className="space-y-1.5">
              <label htmlFor="cust-auth-phone" className="block text-xs font-medium text-slate-700">
                Registered Authorized Mobile Number
              </label>
              <div className="relative">
                <Smartphone className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={contactInputRef}
                  id="cust-auth-phone"
                  type="tel"
                  required
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+94 77 123 4567"
                  className="w-full pl-9 pr-3.5 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>
              {selectedCustomer.phoneHint && (
                <p className="text-[11px] text-slate-500">
                  Hint: <span className="font-mono text-slate-700">{selectedCustomer.phoneHint}</span>
                </p>
              )}
            </div>
          )}

          {authMode === 'password' && (
            <div className="space-y-3">
              {!selectedCustomer.hasPassword && (
                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 leading-snug">
                  No password has been set yet. Sign in with OTP, or ask Ultra Aluminium staff to share an account activation link so you can create a password.
                </div>
              )}
              <div className="space-y-1.5">
                <label htmlFor="cust-pwd-id" className="block text-xs font-medium text-slate-700">
                  Registered Email or Mobile Number
                </label>
                <input
                  ref={contactInputRef}
                  id="cust-pwd-id"
                  type="text"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="authorized@company.com or mobile number"
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="cust-pwd" className="block text-xs font-medium text-slate-700">
                  Portal Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="cust-pwd"
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    className="w-full pl-9 pr-10 py-2.5 text-sm border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="p-1.5 text-slate-400 hover:text-slate-700 absolute right-2 top-1/2 -translate-y-1/2"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={
              busy ||
              (authMode === 'email_otp' && !email.trim()) ||
              (authMode === 'sms_otp' && phone.replace(/\D/g, '').length < 7) ||
              (authMode === 'password' && (!email.trim() || !password))
            }
            className="btn-sunshine w-full py-3 px-5 rounded-xl text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
          >
            <KeyRound className="w-4 h-4" />
            <span>
              {busy
                ? authMode === 'password'
                  ? 'Signing In...'
                  : 'Sending OTP...'
                : authMode === 'password'
                  ? 'Sign In with Password'
                  : authMode === 'sms_otp'
                    ? 'Send Mobile OTP'
                    : 'Send Email OTP'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleBackToStep1}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to customer selection</span>
          </button>
        </form>
      )}

      {/* STEP 3: ENTER 6-DIGIT EMAIL/SMS OTP */}
      {step === 3 && selectedCustomer && (
        <form onSubmit={(e) => void handleVerifyOtp(e)} className="space-y-4">
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-slate-900 truncate">
                {selectedCustomer.businessName || selectedCustomer.customerName}
              </p>
              <p className="text-[11px] text-slate-600 truncate mt-0.5">
                {otpChannel === 'sms_otp' ? 'Mobile OTP' : 'Email OTP'} for{' '}
                <span className="font-mono text-slate-800">
                  {otpChannel === 'sms_otp' ? phone.trim() : email.trim().toLowerCase()}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={handleBackToStep2}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 shrink-0 whitespace-nowrap"
            >
              Change
            </button>
          </div>

          {deliveryMode === 'sandbox_direct' && previewCode && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2">
              <span className="leading-snug">
                {otpChannel === 'sms_otp' ? 'SMS' : 'Email'} delivery is not configured in this environment. Use your one-time OTP:
              </span>
              <span className="font-mono text-base font-bold tracking-widest bg-white px-3 py-1 rounded-lg border border-amber-300 tabular-nums">
                {previewCode}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="cust-login-otp" className="block text-xs font-medium text-slate-700">
              6-Digit One-Time Password (OTP)
            </label>
            <input
              ref={otpInputRef}
              id="cust-login-otp"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              required
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              className="w-full px-4 py-3 text-lg font-mono tracking-[0.35em] text-center border border-slate-300 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600 tabular-nums"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>Single-use code · expires in {expiryMinutes} min</span>
              {remainingResends !== null && (
                <span>{remainingResends} resend{remainingResends === 1 ? '' : 's'} left this hour</span>
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={busy || otpCode.length !== 6}
            className="btn-sunshine w-full py-3 px-5 rounded-xl text-sm font-semibold disabled:opacity-60 flex items-center justify-center gap-2"
          >
            <ShieldCheck className="w-4 h-4" />
            <span>{busy ? 'Verifying OTP...' : 'Verify OTP & Sign In'}</span>
          </button>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
            <button
              type="button"
              onClick={handleBackToStep1}
              className="text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Start over</span>
            </button>

            <button
              type="button"
              disabled={busy || resendCooldown > 0}
              onClick={() => void sendOtp(otpChannel)}
              className="font-semibold text-emerald-700 hover:text-emerald-900 disabled:text-slate-400 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
              <span>
                {resendCooldown > 0 ? `Resend OTP (${resendCooldown}s)` : 'Resend OTP'}
              </span>
            </button>
          </div>
        </form>
      )}

      {/* Footer note & staff switch */}
      <div className="pt-3 border-t border-slate-200/80 space-y-1.5 text-xs">
        <p className="text-[11px] text-slate-500 leading-snug">
          First time or forgot password? Open the activation link and OTP shared by Ultra Aluminium staff.
        </p>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-400">Ultra Aluminium Dealer Portal</span>
          <button
            type="button"
            onClick={onSwitchToInternal}
            className="text-slate-700 hover:text-slate-950 font-medium underline whitespace-nowrap"
          >
            Internal Staff Login
          </button>
        </div>
      </div>
    </div>
  );
};
