import React, { useEffect, useState } from 'react';
import type { User } from '../lib/awsAuthClient';
import { doc, getDoc, serverTimestamp, updateDoc } from '../lib/awsDbClient';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Lock,
  Mail,
  Share2,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { db } from '../lib/firebase';
import { recordAuditLog } from '../lib/audit';
import { canAccessCustomerMasterModule } from '../lib/permissions';
import {
  portalFetchCustomerProfile,
  portalGenerateActivationLink,
  portalRevealCustomerPassword,
  portalRevealTempPassword,
  portalUpdateSettings,
  portalUpdateVerificationSource,
} from '../lib/portalApi';
import type { CustomerMasterRecord, CustomerPortalAccount, UserAccount } from '../types';

interface CustomerPortalProfilePanelProps {
  firebaseUser: User | null;
  userProfile: UserAccount;
  isSuperAdmin: boolean;
  customer: CustomerPortalAccount;
  publicPortalUrl?: string;
  onPublicPortalUrlSaved?: (nextUrl: string) => void;
  onCustomerUpdated: (updated: CustomerPortalAccount) => void;
  onBack?: () => void;
  backLabel?: string;
  onOpenShareModal?: (customer: CustomerPortalAccount) => void;
  onStatusToast?: (message: string) => void;
  onErrorToast?: (message: string) => void;
  compact?: boolean;
}

function isPreviewProxyUrl(url?: string): boolean {
  return /^https?:\/\/ais-(?:dev|pre)-/i.test((url || '').trim());
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function cleanPhoneInput(raw: string): string {
  return raw.replace(/[^\d+]/g, '');
}

export const CustomerPortalProfilePanel: React.FC<CustomerPortalProfilePanelProps> = ({
  firebaseUser,
  userProfile,
  isSuperAdmin,
  customer,
  publicPortalUrl,
  onPublicPortalUrlSaved,
  onCustomerUpdated,
  onBack,
  backLabel = 'Back to customer master',
  onOpenShareModal,
  onStatusToast,
  onErrorToast,
  compact = false,
}) => {
  const canGenerateLinks =
    isSuperAdmin || userProfile.role === 'master_user' || userProfile.role === 'manager';
  const canEditMaster = canAccessCustomerMasterModule(userProfile, isSuperAdmin);

  const [generatingLink, setGeneratingLink] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [publicUrlDraft, setPublicUrlDraft] = useState(publicPortalUrl || '');
  const [savingPublicUrl, setSavingPublicUrl] = useState(false);
  const [publicUrlError, setPublicUrlError] = useState<string | null>(null);

  // Temporary password reveal state (visible to Super User and Master User)
  const [revealedTempPwd, setRevealedTempPwd] = useState<string | null>(null);
  const [tempPwdVisible, setTempPwdVisible] = useState(false);
  const [tempPwdBusy, setTempPwdBusy] = useState(false);

  // Current permanent password reveal state (strictly Super User only)
  const [revealedCurrentPwd, setRevealedCurrentPwd] = useState<string | null>(null);
  const [currentPwdVisible, setCurrentPwdVisible] = useState(false);
  const [currentPwdBusy, setCurrentPwdBusy] = useState(false);

  // Super User Verification Source editor state
  const [verMethod, setVerMethod] = useState<'sms_otp' | 'email_otp'>(
    customer.preferredVerificationMethod === 'email_otp' ? 'email_otp' : 'sms_otp'
  );
  const [verPhone, setVerPhone] = useState(customer.phone || '');
  const [verEmail, setVerEmail] = useState(customer.email || '');
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [savingVerify, setSavingVerify] = useState(false);
  const [localBanner, setLocalBanner] = useState<string | null>(null);

  useEffect(() => {
    setPublicUrlDraft(publicPortalUrl || '');
    setPublicUrlError(null);
  }, [publicPortalUrl]);

  useEffect(() => {
    setVerMethod(
      customer.preferredVerificationMethod === 'email_otp' ? 'email_otp' : 'sms_otp'
    );
    setVerPhone(customer.phone || '');
    setVerEmail(customer.email || '');
    setVerifyError(null);
  }, [
    customer.customerAccountId,
    customer.preferredVerificationMethod,
    customer.phone,
    customer.email,
  ]);

  useEffect(() => {
    setRevealedTempPwd(null);
    setTempPwdVisible(false);
    setRevealedCurrentPwd(null);
    setCurrentPwdVisible(false);
    setLocalBanner(null);
  }, [customer.customerAccountId]);

  const onboarding =
    customer.onboardingStatus ||
    (customer.hasPassword
      ? 'active'
      : customer.activeInviteUrl
        ? 'invited'
        : customer.email || customer.phone
          ? 'invited'
          : 'new');

  const statusBadge =
    onboarding === 'active'
      ? { label: 'Active', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' }
      : onboarding === 'verified'
        ? { label: 'Password pending', cls: 'bg-blue-50 text-blue-800 border-blue-200' }
        : onboarding === 'invited'
          ? { label: 'Link sent', cls: 'bg-amber-50 text-amber-800 border-amber-300' }
          : { label: 'No contact details', cls: 'bg-slate-100 text-slate-700 border-slate-300' };

  const has2StepChoice =
    Boolean(customer.hasPassword) ||
    onboarding === 'verified' ||
    onboarding === 'active' ||
    Boolean(customer.emailVerified || customer.phoneVerified);

  const verificationWayLabel = has2StepChoice
    ? customer.preferredVerificationMethod === 'email_otp'
      ? 'Email'
      : 'Contact number'
    : '';

  const verificationSourceValue = has2StepChoice
    ? customer.preferredVerificationMethod === 'email_otp'
      ? customer.email
      : customer.phone
    : '';

  const tempStatus: 'active' | 'replaced' | null =
    customer.tempPasswordStatus ||
    (customer.hasTempPassword || revealedTempPwd
      ? customer.hasPassword
        ? 'replaced'
        : 'active'
      : null);

  const handleCreateOneTimeLink = async () => {
    if (!firebaseUser || !canGenerateLinks) return;
    setGeneratingLink(true);
    setLocalBanner(null);
    try {
      const token = await firebaseUser.getIdToken();
      const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
      const res = await portalGenerateActivationLink(token, customer.customerAccountId, {
        expiresInHours: 24,
        baseUrl,
      });
      if (res.tempPassword) {
        setRevealedTempPwd(res.tempPassword);
      }
      const updated: CustomerPortalAccount = {
        ...res.customer,
        activeInviteUrl: res.activationUrl,
        activationExpiresAt: res.expiresAt,
        hasTempPassword: Boolean(res.tempPassword || res.customer.hasTempPassword),
      };
      onCustomerUpdated(updated);
      const msg = `One-time link and temporary password ready for ${
        updated.companyName || updated.customerName
      }.`;
      setLocalBanner(msg);
      onStatusToast?.(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to create one-time link.';
      setVerifyError(msg);
      onErrorToast?.(msg);
    } finally {
      setGeneratingLink(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!customer.activeInviteUrl) return;
    try {
      await navigator.clipboard.writeText(customer.activeInviteUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
      onStatusToast?.(`Link copied. Send it to ${customer.companyName || customer.customerName}.`);
    } catch {
      onErrorToast?.('Unable to copy automatically. Please copy the link manually.');
    }
  };

  const handleSavePublicPortalUrl = async () => {
    if (!firebaseUser || !canGenerateLinks) return;
    setSavingPublicUrl(true);
    setPublicUrlError(null);
    setLocalBanner(null);
    try {
      const token = await firebaseUser.getIdToken();
      const updatedSettings = await portalUpdateSettings(token, {
        publicPortalUrl: publicUrlDraft.trim(),
      });
      const nextUrl = updatedSettings.publicPortalUrl || '';
      setPublicUrlDraft(nextUrl);
      const profileRes = await portalFetchCustomerProfile(token, customer.customerAccountId);
      onCustomerUpdated(profileRes.customer);
      onPublicPortalUrlSaved?.(nextUrl);
      const msg = nextUrl
        ? `Published Customer Portal URL saved (${nextUrl}). Active links now point to the live URL.`
        : 'Published Customer Portal URL cleared.';
      setLocalBanner(msg);
      onStatusToast?.(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to save Published Portal URL.';
      setPublicUrlError(msg);
      onErrorToast?.(msg);
    } finally {
      setSavingPublicUrl(false);
    }
  };

  const handleToggleTempPassword = async () => {
    if (!firebaseUser || !canGenerateLinks) return;
    if (tempPwdVisible) {
      setTempPwdVisible(false);
      return;
    }
    if (revealedTempPwd) {
      setTempPwdVisible(true);
      return;
    }
    setTempPwdBusy(true);
    try {
      const token = await firebaseUser.getIdToken();
      const res = await portalRevealTempPassword(token, customer.customerAccountId);
      setRevealedTempPwd(res.tempPassword);
      setTempPwdVisible(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to view temporary password.';
      onErrorToast?.(msg);
      setLocalBanner(msg);
    } finally {
      setTempPwdBusy(false);
    }
  };

  const handleToggleCurrentPassword = async () => {
    if (!firebaseUser || !isSuperAdmin) return;
    if (currentPwdVisible) {
      setCurrentPwdVisible(false);
      return;
    }
    if (revealedCurrentPwd) {
      setCurrentPwdVisible(true);
      return;
    }
    setCurrentPwdBusy(true);
    try {
      const token = await firebaseUser.getIdToken();
      const res = await portalRevealCustomerPassword(token, customer.customerAccountId);
      setRevealedCurrentPwd(res.password);
      setCurrentPwdVisible(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to view customer password.';
      onErrorToast?.(msg);
      setLocalBanner(msg);
    } finally {
      setCurrentPwdBusy(false);
    }
  };

  const handleSaveVerificationSource = async () => {
    if (!firebaseUser || !isSuperAdmin) {
      onErrorToast?.('Only the Super User can change the verification source.');
      return;
    }
    const cleanPhone = cleanPhoneInput(verPhone.trim());
    const phoneDigits = cleanPhone.replace(/\D/g, '');
    if (!/^\+?\d{7,15}$/.test(cleanPhone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
      setVerifyError('Enter a valid contact number: 7 to 15 digits, with country code.');
      return;
    }
    const cleanEmail = verEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      setVerifyError('Enter a valid email address.');
      return;
    }

    setVerifyError(null);
    setSavingVerify(true);
    setLocalBanner(null);
    try {
      const token = await firebaseUser.getIdToken();
      const res = await portalUpdateVerificationSource(token, customer.customerAccountId, {
        method: verMethod,
        phone: cleanPhone,
        email: cleanEmail,
      });

      if (canEditMaster) {
        try {
          const masterRef = doc(db, 'customerMaster', customer.customerCode.toUpperCase());
          const masterSnap = await getDoc(masterRef);
          if (masterSnap.exists()) {
            const existing = masterSnap.data() as Partial<CustomerMasterRecord>;
            await updateDoc(masterRef, {
              phone: cleanPhone,
              email: cleanEmail,
              emailAuthorized: true,
              phoneAuthorized: true,
              mc: existing.mc || 'Standard',
              cluster: existing.cluster || 'General',
              createdDate: existing.createdDate || new Date().toISOString().slice(0, 10),
              isActive: existing.isActive ?? true,
              updatedBy: userProfile.uid,
              updatedByEmail: userProfile.email,
              updatedAt: serverTimestamp(),
            });
          }
        } catch {
          // Portal verification update succeeded even if Firestore master record does not exist
        }
      }

      await recordAuditLog({
        actorUid: userProfile.uid,
        actorEmail: userProfile.email,
        actorName: userProfile.displayName,
        action: 'CUSTOMER_VERIFICATION_SOURCE_UPDATED',
        targetType: 'customer',
        targetId: customer.customerCode,
        fieldModified: 'preferredVerificationMethod',
        previousValue: `${customer.preferredVerificationMethod}:${
          customer.preferredVerificationMethod === 'email_otp' ? customer.email : customer.phone
        }`,
        updatedValue: `${verMethod}:${verMethod === 'email_otp' ? cleanEmail : cleanPhone}`,
        summary: `Super User updated 2-step verification source for ${customer.customerCode} to ${
          verMethod === 'email_otp' ? cleanEmail : cleanPhone
        }`,
      });

      onCustomerUpdated(res.customer);
      setLocalBanner('Verification source changed and customer notified.');
      onStatusToast?.(`Verification source updated for ${customer.customerCode}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to save verification details.';
      setVerifyError(msg);
      onErrorToast?.(msg);
    } finally {
      setSavingVerify(false);
    }
  };

  return (
    <div className={compact ? 'space-y-4 text-xs' : 'glass-panel rounded-2xl p-5 sm:p-6 space-y-5 text-xs'}>
      {/* Header & Back Button */}
      <div className="space-y-3">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 hover:underline"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>{backLabel}</span>
          </button>
        )}

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className={compact ? 'text-sm font-bold text-slate-900' : 'text-lg font-bold text-slate-900'}>
              {customer.companyName || customer.customerName}
            </h3>
            <p className="font-mono text-xs text-slate-500 mt-0.5">
              {customer.customerCode}
              {customer.region ? ` · Region ${customer.region}` : ''}
              {customer.assignedSalesExecName ? ` · ${customer.assignedSalesExecName}` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`px-2.5 py-0.5 rounded-full border text-[11px] font-semibold ${statusBadge.cls}`}>
              {statusBadge.label}
            </span>
            {customer.changeRequested && (
              <span className="px-2.5 py-0.5 rounded-full border text-[11px] font-semibold bg-amber-100 text-amber-900 border-amber-300">
                Change requested
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Change Request Banner */}
      {customer.changeRequested && (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 flex items-start gap-2.5 leading-relaxed">
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <strong>{customer.companyName || customer.customerName}</strong> asked to change their
            two-step verification details on{' '}
            <strong>{formatDateTime(customer.changeRequestedAt)}</strong>.{' '}
            {isSuperAdmin
              ? 'Change the verification source below.'
              : 'Only the super user can change the verification source.'}
          </div>
        </div>
      )}

      {localBanner && (
        <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-blue-900">
          {localBanner}
        </div>
      )}

      {/* 2-Column Grid: One-Time Link & Passwords */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* One-time link card */}
        <div className="border border-slate-200 rounded-xl p-4 bg-white space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
              <Link2 className="w-3.5 h-3.5 text-emerald-700" />
              <span>One-time link</span>
            </h4>
            {onOpenShareModal && (
              <button
                type="button"
                onClick={() => onOpenShareModal(customer)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900"
              >
                <Share2 className="w-3 h-3" />
                <span>Share</span>
              </button>
            )}
          </div>

          {customer.activeInviteUrl ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  readOnly
                  aria-label="Active one-time link"
                  value={customer.activeInviteUrl}
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-[11px] font-mono bg-slate-50 border border-slate-300 rounded-lg text-slate-700"
                />
                <button
                  type="button"
                  onClick={() => void handleCopyInvite()}
                  className="px-2.5 py-1.5 text-[11px] font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1 whitespace-nowrap"
                >
                  {copiedLink ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  {copiedLink ? 'Copied' : 'Copy'}
                </button>
              </div>
              <p className="text-[11px] text-slate-500">
                Valid until <strong>{formatDateTime(customer.activationExpiresAt)}</strong>. The
                link stops after the customer sets a password or the time ends.
              </p>

              {isPreviewProxyUrl(customer.activeInviteUrl) && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-amber-950 space-y-2 text-[11px]">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div className="leading-relaxed">
                      <strong>Preview link warning:</strong> Links starting with{' '}
                      <code>ais-dev-</code> or <code>ais-pre-</code> show a browser cookie or access
                      error on WhatsApp / iOS Safari. Publish the app and save your live Published
                      URL below so customer links open directly.
                    </div>
                  </div>
                  {canGenerateLinks && (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="url"
                          value={publicUrlDraft}
                          onChange={(e) => setPublicUrlDraft(e.target.value)}
                          placeholder="https://your-published-app-url.run.app"
                          aria-label="Published Customer Portal URL"
                          className="flex-1 min-w-[180px] px-2.5 py-1.5 text-[11px] font-mono bg-white border border-amber-300 rounded-md text-slate-800"
                        />
                        <button
                          type="button"
                          disabled={savingPublicUrl}
                          onClick={() => void handleSavePublicPortalUrl()}
                          className="px-2.5 py-1.5 text-[11px] font-semibold text-white bg-amber-800 hover:bg-amber-900 rounded-md disabled:opacity-50 whitespace-nowrap"
                        >
                          {savingPublicUrl ? 'Saving...' : 'Save Portal URL'}
                        </button>
                      </div>
                      {publicUrlError && (
                        <p className="text-[11px] font-medium text-red-700">{publicUrlError}</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : onboarding === 'active' ? (
            <p className="text-[11px] text-slate-600">
              Used. The customer completed onboarding. You can still issue a new link if they need
              to reset their password or re-verify contacts.
            </p>
          ) : (
            <p className="text-[11px] text-slate-500">
              {customer.activationStatus === 'expired'
                ? 'Previous link expired. Create a new one-time link to send.'
                : 'No active one-time link created yet.'}
            </p>
          )}

          {canGenerateLinks && (
            <button
              type="button"
              disabled={generatingLink}
              onClick={() => void handleCreateOneTimeLink()}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <Link2 className="w-3.5 h-3.5" />
              <span>
                {generatingLink
                  ? 'Creating...'
                  : customer.activeInviteUrl || onboarding === 'active'
                    ? 'Create new link'
                    : 'Create one-time link'}
              </span>
            </button>
          )}
        </div>

        {/* Passwords card */}
        <div className="border border-slate-200 rounded-xl p-4 bg-white space-y-2.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
            <KeyRound className="w-3.5 h-3.5 text-blue-700" />
            <span>Passwords</span>
          </h4>

          {/* Temporary password: Visible to Super User AND Master User */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-dashed border-slate-200">
            <span className="text-slate-600">Temporary password</span>
            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {!customer.hasTempPassword && !revealedTempPwd ? (
                <span className="text-slate-400">—</span>
              ) : (
                <>
                  <span
                    className={`font-mono px-2 py-0.5 rounded ${
                      tempPwdVisible && revealedTempPwd
                        ? 'bg-amber-50 border border-amber-300 text-slate-900 font-semibold'
                        : 'text-slate-600 tracking-widest'
                    }`}
                  >
                    {tempPwdVisible && revealedTempPwd ? revealedTempPwd : '•••••••'}
                  </span>
                  {canGenerateLinks && (
                    <button
                      type="button"
                      disabled={tempPwdBusy}
                      onClick={() => void handleToggleTempPassword()}
                      className="text-blue-700 font-semibold hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      {tempPwdVisible ? (
                        <>
                          <EyeOff className="w-3 h-3" />
                          Hide
                        </>
                      ) : (
                        <>
                          <Eye className="w-3 h-3" />
                          {tempPwdBusy ? '...' : 'View'}
                        </>
                      )}
                    </button>
                  )}
                  {tempStatus && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                        tempStatus === 'replaced'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}
                    >
                      {tempStatus === 'replaced' ? 'Replaced' : 'Active'}
                    </span>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Current password: Revealable for Super User only */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-dashed border-slate-200">
            <span className="text-slate-600">Current password</span>
            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {!customer.hasPassword ? (
                <span className="text-slate-400">Not set yet</span>
              ) : isSuperAdmin ? (
                <>
                  <span
                    className={`font-mono px-2 py-0.5 rounded ${
                      currentPwdVisible && revealedCurrentPwd
                        ? 'bg-amber-50 border border-amber-300 text-slate-900 font-semibold'
                        : 'text-slate-600 tracking-widest'
                    }`}
                  >
                    {currentPwdVisible && revealedCurrentPwd ? revealedCurrentPwd : '•••••••'}
                  </span>
                  <button
                    type="button"
                    disabled={currentPwdBusy}
                    onClick={() => void handleToggleCurrentPassword()}
                    className="text-blue-700 font-semibold hover:underline inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    {currentPwdVisible ? (
                      <>
                        <EyeOff className="w-3 h-3" />
                        Hide
                      </>
                    ) : (
                      <>
                        <Eye className="w-3 h-3" />
                        {currentPwdBusy ? '...' : 'View'}
                      </>
                    )}
                  </button>
                </>
              ) : (
                <span className="text-emerald-700 font-semibold">Set (Super User only)</span>
              )}
            </div>
          </div>

          <p className="text-[11px] text-slate-500">
            The temporary password is made when the link is created. The customer replaces it
            during onboarding.
          </p>
        </div>
      </div>

      {/* Contact Details */}
      <div className="border border-slate-200 rounded-xl p-4 bg-white space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          Contact details
        </h4>
        <div className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-dashed border-slate-200">
          <span className="text-slate-600">Contact number</span>
          <span className="font-semibold text-slate-900 font-mono">
            {customer.phone ? customer.phone : <span className="text-slate-400 font-normal">Missing</span>}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
          <span className="text-slate-600">Email address</span>
          <span className="font-semibold text-slate-900 break-all">
            {customer.email ? customer.email : <span className="text-slate-400 font-normal">Missing</span>}
          </span>
        </div>
      </div>

      {/* Two-step verification & Super User-only edit */}
      <div className="border border-slate-200 rounded-xl p-4 bg-white space-y-3">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
          <span>Two-step verification</span>
        </h4>

        <div className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-dashed border-slate-200">
          <span className="text-slate-600">Verification way</span>
          <span className="font-semibold text-slate-900">
            {verificationWayLabel ? (
              <span className="inline-flex items-center gap-1.5">
                {verificationWayLabel === 'Email' ? (
                  <Mail className="w-3.5 h-3.5 text-emerald-700" />
                ) : (
                  <Smartphone className="w-3.5 h-3.5 text-emerald-700" />
                )}
                {verificationWayLabel}
              </span>
            ) : (
              <span className="text-slate-400 font-normal">Not set yet</span>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-dashed border-slate-200">
          <span className="text-slate-600">Verification source details</span>
          <span className="font-semibold text-slate-900 break-all">
            {verificationSourceValue ? (
              verificationSourceValue
            ) : (
              <span className="text-slate-400 font-normal">Not set yet</span>
            )}
          </span>
        </div>

        {customer.verifyChangedBy && (
          <p className="text-[11px] text-slate-500">
            Last changed by <strong>{customer.verifyChangedBy}</strong> on{' '}
            {formatDateTime(customer.verifyChangedAt)}.
          </p>
        )}

        {!has2StepChoice && !customer.email && !customer.phone && !customer.changeRequested ? (
          <p className="text-[11px] text-slate-500">
            The customer adds the verification details in the onboarding link.
          </p>
        ) : isSuperAdmin ? (
          <div className="pt-2 space-y-3 border-t border-slate-100">
            <div className="space-y-1.5">
              <p className="font-semibold text-slate-800">New verification method (Super User only)</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label
                  className={`flex items-start gap-2.5 border rounded-xl p-3 cursor-pointer transition-colors ${
                    verMethod === 'sms_otp'
                      ? 'border-blue-600 bg-blue-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name={`verMethod-${customer.customerAccountId}`}
                    checked={verMethod === 'sms_otp'}
                    onChange={() => setVerMethod('sms_otp')}
                    className="mt-0.5 accent-blue-600"
                  />
                  <div>
                    <strong className="block text-slate-900">Contact number</strong>
                    <small className="text-[11px] text-slate-500">
                      The code goes by SMS to the contact number.
                    </small>
                  </div>
                </label>

                <label
                  className={`flex items-start gap-2.5 border rounded-xl p-3 cursor-pointer transition-colors ${
                    verMethod === 'email_otp'
                      ? 'border-blue-600 bg-blue-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name={`verMethod-${customer.customerAccountId}`}
                    checked={verMethod === 'email_otp'}
                    onChange={() => setVerMethod('email_otp')}
                    className="mt-0.5 accent-blue-600"
                  />
                  <div>
                    <strong className="block text-slate-900">Email</strong>
                    <small className="text-[11px] text-slate-500">
                      The code goes by email to the email address.
                    </small>
                  </div>
                </label>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor={`ver-phone-${customer.customerAccountId}`} className="font-semibold text-slate-700 block">
                  Contact number
                </label>
                <input
                  id={`ver-phone-${customer.customerAccountId}`}
                  type="tel"
                  value={verPhone}
                  onChange={(e) => setVerPhone(e.target.value)}
                  placeholder="+94 77 123 4567"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-xs"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor={`ver-email-${customer.customerAccountId}`} className="font-semibold text-slate-700 block">
                  Email address
                </label>
                <input
                  id={`ver-email-${customer.customerAccountId}`}
                  type="email"
                  value={verEmail}
                  onChange={(e) => setVerEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-xs"
                />
              </div>
            </div>

            {verifyError && (
              <p className="text-xs text-red-600 font-medium">{verifyError}</p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                disabled={savingVerify}
                onClick={() => void handleSaveVerificationSource()}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
              >
                {savingVerify ? 'Saving...' : 'Save verification details'}
              </button>
              <span className="text-[11px] text-slate-500">
                Only the super user can see and use this form.
              </span>
            </div>
          </div>
        ) : (
          <div className="p-3 rounded-xl bg-slate-50 border border-dashed border-slate-300 text-slate-600 flex items-start gap-2">
            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
            <span>
              Only the super user can change the verification source. A customer must send a
              change request from their account.
            </span>
          </div>
        )}
      </div>
    </div>
  );
};
