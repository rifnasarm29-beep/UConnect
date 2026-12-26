import React, { useState } from 'react';
import { doc, serverTimestamp, updateDoc } from '../lib/awsDbClient';
import { X } from 'lucide-react';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { sanitizeString, validateUserOnboarding } from '../lib/validation';
import { FIELD_LIMITS, type UserAccount } from '../types';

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
        handleFirestoreError(err, OperationType.UPDATE, `users/${userProfile.uid}`);
      } catch (wrapped) {
        setError(wrapped instanceof Error ? wrapped.message : 'Unable to save profile.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <h2 className="text-base font-semibold text-slate-900">Account Settings</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSave(e)} className="p-6 space-y-4">
          {error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}

          <div className="text-xs text-slate-600 space-y-1 pb-3 border-b border-slate-200">
            <div>
              Email: <span className="font-mono text-slate-900">{userProfile.email}</span>
            </div>
            <div>
              Role: <span className="text-slate-900 font-medium">{userProfile.role.replace('_', ' ')}</span> · 2FA Method:{' '}
              <span className="text-slate-900 font-medium">
                {userProfile.twoFactorMethod === 'totp' ? 'Authenticator App' : 'Email OTP'}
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

          <div className="pt-4 border-t border-slate-200 flex items-center justify-end gap-3">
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
      </div>
    </div>
  );
};
