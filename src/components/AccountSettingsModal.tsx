import React, { useMemo, useState } from 'react';
import { doc, serverTimestamp, updateDoc } from '../lib/awsDbClient';
import {
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import {
  confirmAuthMethodChange,
  verifyCurrentMethodForChange,
} from '../lib/awsAuthClient';
import { db, extractErrorMessage, handleDatabaseError, OperationType } from '../lib/dbClient';
import { evaluatePasswordPolicy } from '../lib/passwordPolicy';
import { sanitizeString, validateUserOnboarding } from '../lib/validation';
import { FIELD_LIMITS, type PrimaryAuthMethod, type UserAccount } from '../types';
import { OtpCodeInput } from './OtpCodeInput';

interface AccountSettingsModalProps {
  userProfile: UserAccount;
  onClose: () => void;
}

export const AccountSettingsModal: React.FC<AccountSettingsModalProps> = ({
  userProfile,
  onClose,
}) => {
  const [displayName, setDisplayName] = useState(userProfile.displayName);
  const [department, setDepartment] = useState(userProfile.department);
  const [phone, setPhone] = useState(userProfile.phone);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const currentPrimaryMethod: PrimaryAuthMethod =
    userProfile.authMethod ||
    (userProfile.twoFactorMethod === 'totp' ? 'AUTHENTICATOR' : 'EMAIL');
  const targetPrimaryMethod: PrimaryAuthMethod =
    currentPrimaryMethod === 'EMAIL' ? 'AUTHENTICATOR' : 'EMAIL';

  // Change Authentication Method state (strictly gated behind current + new verification)
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchStep, setSwitchStep] = useState<'reauth' | 'verify_new' | 'done'>('reauth');
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [showCurrentPwd, setShowCurrentPwd] = useState(false);
  const [currentTotpCode, setCurrentTotpCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPwd, setShowNewPwd] = useState(false);

  const [changeId, setChangeId] = useState<string | null>(null);
  const [switchQrUrl, setSwitchQrUrl] = useState<string | null>(null);
  const [switchSecret, setSwitchSecret] = useState<string | null>(null);
  const [switchMaskedEmail, setSwitchMaskedEmail] = useState<string | null>(null);
  const [newMethodCode, setNewMethodCode] = useState('');
  const [newRecoveryCodes, setNewRecoveryCodes] = useState<string[] | null>(null);
  const [codesCopied, setCodesCopied] = useState(false);
  const [codesAcknowledged, setCodesAcknowledged] = useState(false);

  const newPwdEval = useMemo(
    () => evaluatePasswordPolicy(newPassword, userProfile.email),
    [newPassword, userProfile.email]
  );

  const resetSwitchFlow = () => {
    setSwitchOpen(false);
    setSwitchStep('reauth');
    setSwitchError(null);
    setCurrentPassword('');
    setCurrentTotpCode('');
    setNewPassword('');
    setConfirmNewPassword('');
    setChangeId(null);
    setSwitchQrUrl(null);
    setSwitchSecret(null);
    setSwitchMaskedEmail(null);
    setNewMethodCode('');
    setNewRecoveryCodes(null);
    setCodesCopied(false);
    setCodesAcknowledged(false);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationErr = validateUserOnboarding({ displayName, department, phone });
    if (validationErr) {
      setError(validationErr);
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await updateDoc(doc(db, 'users', userProfile.uid), {
        displayName: sanitizeString(displayName, FIELD_LIMITS.displayNameMax),
        department: sanitizeString(department, FIELD_LIMITS.departmentMax),
        phone: sanitizeString(phone, FIELD_LIMITS.phoneMax),
        updatedAt: serverTimestamp(),
      });
      onClose();
    } catch (err) {
      try {
        handleDatabaseError(err, OperationType.UPDATE, `users/${userProfile.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to save profile.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleStartMethodChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setSwitchError(null);

    if (currentPrimaryMethod === 'EMAIL' && !currentPassword) {
      setSwitchError('Enter your current password to verify ownership.');
      return;
    }
    if (currentPrimaryMethod === 'AUTHENTICATOR') {
      if (!/^\d{6}$/.test(currentTotpCode)) {
        setSwitchError('Enter the current 6-digit code from your authenticator app.');
        return;
      }
      if (!newPwdEval.valid) {
        setSwitchError(newPwdEval.firstError || 'New password does not meet security policy.');
        return;
      }
      if (newPassword !== confirmNewPassword) {
        setSwitchError('New password and confirmation password do not match.');
        return;
      }
    }

    setSwitchBusy(true);
    try {
      const res = await verifyCurrentMethodForChange({
        targetMethod: targetPrimaryMethod,
        ...(currentPrimaryMethod === 'EMAIL'
          ? { currentPassword }
          : {
              currentTotpCode,
              newPassword,
              confirmPassword: confirmNewPassword,
            }),
      });
      setChangeId(res.changeId);
      setSwitchQrUrl(res.qrDataUrl || null);
      setSwitchSecret(res.secretBase32 || null);
      setSwitchMaskedEmail(res.maskedEmail || null);
      setNewMethodCode('');
      setCurrentPassword('');
      setCurrentTotpCode('');
      setSwitchStep('verify_new');
    } catch (err) {
      setSwitchError(extractErrorMessage(err, 'Unable to verify your current authentication method.'));
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleConfirmMethodChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changeId || !/^\d{6}$/.test(newMethodCode)) {
      setSwitchError('Enter the 6-digit verification code for your new authentication method.');
      return;
    }
    setSwitchBusy(true);
    setSwitchError(null);
    try {
      const res = await confirmAuthMethodChange({ changeId, code: newMethodCode });
      setNewPassword('');
      setConfirmNewPassword('');
      setNewMethodCode('');
      setNewRecoveryCodes(res.recoveryCodes || null);
      setCodesAcknowledged(!res.recoveryCodes);
      setSwitchStep('done');
    } catch (err) {
      setSwitchError(extractErrorMessage(err, 'Verification code is invalid or expired.'));
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleCopyCodes = async () => {
    if (!newRecoveryCodes) return;
    try {
      await navigator.clipboard.writeText(newRecoveryCodes.join('\n'));
      setCodesCopied(true);
      window.setTimeout(() => setCodesCopied(false), 2000);
    } catch {
      // Ignore clipboard permission errors
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-xl">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 sticky top-0 bg-white z-10">
          <h2 className="text-base font-semibold text-slate-900">Account Settings</h2>
          <button
            type="button"
            onClick={() => {
              if (switchStep === 'done' && newRecoveryCodes && !codesAcknowledged) return;
              onClose();
            }}
            aria-label="Close settings"
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-6">
          <form onSubmit={(e) => void handleSave(e)} className="space-y-4">
            {error && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                {error}
              </div>
            )}

            <div className="text-xs text-slate-600 space-y-1.5 pb-3 border-b border-slate-200">
              <div>
                Email: <span className="font-mono text-slate-900">{userProfile.email}</span>
                {userProfile.username && (
                  <>
                    {' · '}Username: <span className="font-mono text-slate-900">{userProfile.username}</span>
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span>
                  Role: <span className="text-slate-900 font-medium">{userProfile.role.replace('_', ' ')}</span>
                </span>
                <span>·</span>
                <span className="inline-flex items-center gap-1.5">
                  <span>Primary Auth Method:</span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-semibold ${
                      currentPrimaryMethod === 'AUTHENTICATOR'
                        ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                        : 'bg-blue-50 text-blue-800 border border-blue-200'
                    }`}
                  >
                    {currentPrimaryMethod === 'AUTHENTICATOR' ? (
                      <Smartphone className="w-3 h-3" />
                    ) : (
                      <Mail className="w-3 h-3" />
                    )}
                    <span>{currentPrimaryMethod}</span>
                  </span>
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="settings-name" className="block text-xs font-medium text-slate-700">
                Full Name
              </label>
              <input
                id="settings-name"
                type="text"
                required
                minLength={FIELD_LIMITS.displayNameMin}
                maxLength={FIELD_LIMITS.displayNameMax}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="settings-dept" className="block text-xs font-medium text-slate-700">
                Department
              </label>
              <input
                id="settings-dept"
                type="text"
                required
                minLength={FIELD_LIMITS.departmentMin}
                maxLength={FIELD_LIMITS.departmentMax}
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="settings-phone" className="block text-xs font-medium text-slate-700">
                Contact Phone
              </label>
              <input
                id="settings-phone"
                type="tel"
                maxLength={FIELD_LIMITS.phoneMax}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full px-3.5 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="pt-2 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>

          {/* Dedicated Primary Authentication Method Switch Section */}
          <div className="pt-4 border-t border-slate-200 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-blue-700" />
                  <span>Primary Authentication Method</span>
                </h3>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Only one method can be active at a time. Switching permanently removes the old credential after verifying both your current and new method.
                </p>
              </div>
              {!switchOpen && (
                <button
                  type="button"
                  onClick={() => {
                    setSwitchOpen(true);
                    setSwitchStep('reauth');
                    setSwitchError(null);
                  }}
                  className="px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap shrink-0"
                >
                  Change Method
                </button>
              )}
            </div>

            {switchOpen && (
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900">
                    Switch from {currentPrimaryMethod} to {targetPrimaryMethod}
                  </span>
                  {switchStep !== 'done' && (
                    <button
                      type="button"
                      onClick={resetSwitchFlow}
                      className="text-[11px] font-medium text-slate-500 hover:text-slate-900"
                    >
                      Cancel Switch
                    </button>
                  )}
                </div>

                {switchError && (
                  <div role="alert" className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                    {switchError}
                  </div>
                )}

                {switchStep === 'reauth' && (
                  <form onSubmit={(e) => void handleStartMethodChange(e)} className="space-y-3">
                    {currentPrimaryMethod === 'EMAIL' ? (
                      <div className="space-y-1.5">
                        <label htmlFor="switch-current-password" className="block text-xs font-medium text-slate-700">
                          1. Confirm Current Password
                        </label>
                        <div className="relative">
                          <input
                            id="switch-current-password"
                            type={showCurrentPwd ? 'text' : 'password'}
                            required
                            autoComplete="current-password"
                            value={currentPassword}
                            onChange={(e) => setCurrentPassword(e.target.value)}
                            placeholder="Enter current password"
                            className="w-full px-3 py-2 pr-9 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                          <button
                            type="button"
                            onClick={() => setShowCurrentPwd((v) => !v)}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500"
                            aria-label={showCurrentPwd ? 'Hide password' : 'Show password'}
                          >
                            {showCurrentPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                        <p className="text-[11px] text-slate-500">
                          Your password will be permanently removed once your new Authenticator App is verified.
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-700">
                            1. Enter Current 6-Digit Authenticator Code
                          </label>
                          <OtpCodeInput
                            value={currentTotpCode}
                            onChange={setCurrentTotpCode}
                            disabled={switchBusy}
                            ariaLabelPrefix="Current authenticator digit"
                          />
                        </div>

                        <div className="space-y-1.5">
                          <label htmlFor="switch-new-password" className="block text-xs font-medium text-slate-700">
                            2. Create New Password (min 12 chars)
                          </label>
                          <div className="relative">
                            <input
                              id="switch-new-password"
                              type={showNewPwd ? 'text' : 'password'}
                              required
                              autoComplete="new-password"
                              value={newPassword}
                              onChange={(e) => setNewPassword(e.target.value)}
                              placeholder="Minimum 12 characters"
                              className="w-full px-3 py-2 pr-9 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                            />
                            <button
                              type="button"
                              onClick={() => setShowNewPwd((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500"
                              aria-label={showNewPwd ? 'Hide password' : 'Show password'}
                            >
                              {showNewPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                            </button>
                          </div>
                          {newPassword && (
                            <p className={`text-[11px] ${newPwdEval.valid ? 'text-emerald-700' : 'text-amber-700'}`}>
                              Strength: {newPwdEval.strengthLabel}
                              {newPwdEval.firstError ? ` — ${newPwdEval.firstError}` : ''}
                            </p>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          <label htmlFor="switch-confirm-password" className="block text-xs font-medium text-slate-700">
                            Confirm New Password
                          </label>
                          <input
                            id="switch-confirm-password"
                            type="password"
                            required
                            autoComplete="new-password"
                            value={confirmNewPassword}
                            onChange={(e) => setConfirmNewPassword(e.target.value)}
                            placeholder="Re-enter new password"
                            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                        </div>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={switchBusy}
                      className="w-full py-2.5 px-4 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg flex items-center justify-center gap-1.5"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>
                        {switchBusy
                          ? 'Verifying...'
                          : targetPrimaryMethod === 'AUTHENTICATOR'
                            ? 'Continue to Authenticator QR Setup'
                            : 'Verify & Send Email Confirmation Code'}
                      </span>
                    </button>
                  </form>
                )}

                {switchStep === 'verify_new' && (
                  <form onSubmit={(e) => void handleConfirmMethodChange(e)} className="space-y-3">
                    {targetPrimaryMethod === 'AUTHENTICATOR' && switchQrUrl ? (
                      <div className="space-y-3">
                        <div className="flex flex-col sm:flex-row items-center gap-4 bg-white p-3 rounded-lg border border-slate-200">
                          <img
                            src={switchQrUrl}
                            alt="New Authenticator QR Code"
                            className="w-32 h-32 object-contain shrink-0"
                          />
                          <div className="space-y-1.5 min-w-0">
                            <p className="text-xs font-medium text-slate-900">
                              Scan this QR code in your Authenticator app
                            </p>
                            <p className="text-[11px] text-slate-500">Manual setup key:</p>
                            <code className="block text-[11px] font-mono bg-slate-100 px-2 py-1 rounded break-all text-slate-800">
                              {switchSecret}
                            </code>
                          </div>
                        </div>
                        <div className="space-y-1.5">
                          <label className="block text-xs font-medium text-slate-700">
                            Enter 6-digit code from your new Authenticator entry
                          </label>
                          <OtpCodeInput
                            value={newMethodCode}
                            onChange={setNewMethodCode}
                            disabled={switchBusy}
                            ariaLabelPrefix="New authenticator digit"
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        <p className="text-xs text-slate-700">
                          Enter the 6-digit verification code sent to{' '}
                          <span className="font-mono font-semibold">{switchMaskedEmail || userProfile.email}</span>.
                        </p>
                        <OtpCodeInput
                          value={newMethodCode}
                          onChange={setNewMethodCode}
                          disabled={switchBusy}
                          ariaLabelPrefix="Email confirmation digit"
                        />
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={switchBusy || newMethodCode.length !== 6}
                      className="w-full py-2.5 px-4 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg flex items-center justify-center gap-1.5"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>{switchBusy ? 'Switching Method...' : `Confirm Switch to ${targetPrimaryMethod}`}</span>
                    </button>
                  </form>
                )}

                {switchStep === 'done' && (
                  <div className="space-y-3">
                    <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 flex items-start gap-2.5 text-xs text-emerald-900">
                      <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-semibold">
                          Authentication method switched to {currentPrimaryMethod}.
                        </p>
                        <p className="mt-0.5">
                          Previous credentials have been wiped and older sessions signed out.
                        </p>
                      </div>
                    </div>

                    {newRecoveryCodes && (
                      <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-amber-950">
                            One-Time Recovery Codes (Shown Once)
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleCopyCodes()}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-white border border-amber-300 rounded text-amber-900 hover:bg-amber-100"
                          >
                            {codesCopied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                            <span>{codesCopied ? 'Copied' : 'Copy All'}</span>
                          </button>
                        </div>
                        <div className="grid grid-cols-2 gap-1.5 font-mono text-xs bg-white p-2.5 rounded border border-amber-200">
                          {newRecoveryCodes.map((c) => (
                            <div key={c} className="text-slate-900 select-all">
                              {c}
                            </div>
                          ))}
                        </div>
                        <label className="flex items-center gap-2 text-xs text-amber-950 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={codesAcknowledged}
                            onChange={(e) => setCodesAcknowledged(e.target.checked)}
                            className="rounded border-amber-400"
                          />
                          <span>I have saved these recovery codes in a safe place.</span>
                        </label>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={Boolean(newRecoveryCodes && !codesAcknowledged)}
                      onClick={() => {
                        resetSwitchFlow();
                        onClose();
                      }}
                      className="w-full py-2 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg"
                    >
                      Done
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
