import React, { useEffect, useMemo, useState } from 'react';
import { confirmPasswordReset, verifyPasswordResetCode } from 'firebase/auth';
import { AlertCircle, ArrowLeft, CheckCircle2, Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import { auth } from '../../services/firebase';
import { MonveraLogo } from '../common/MonveraLogo';

interface PasswordResetActionPageProps {
  onGoToLogin: () => void;
  onGoHome: () => void;
}

type ResetStage = 'verifying' | 'ready' | 'submitting' | 'success' | 'invalid';

export const PasswordResetActionPage: React.FC<PasswordResetActionPageProps> = ({
  onGoToLogin,
  onGoHome,
}) => {
  const { mode, oobCode } = useMemo(() => {
    if (typeof window === 'undefined') {
      return { mode: '', oobCode: '' };
    }
    const params = new URLSearchParams(window.location.search);
    return {
      mode: (params.get('mode') || '').trim(),
      oobCode: (params.get('oobCode') || '').trim(),
    };
  }, []);

  const [stage, setStage] = useState<ResetStage>('verifying');
  const [accountEmail, setAccountEmail] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [showNewPassword, setShowNewPassword] = useState<boolean>(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  useEffect(() => {
    let active = true;

    async function verifyCode() {
      if (mode !== 'resetPassword' || !oobCode) {
        if (active) {
          setErrorMsg('This password reset link is incomplete or invalid. Please request a new reset email.');
          setStage('invalid');
        }
        return;
      }

      try {
        const email = await verifyPasswordResetCode(auth, oobCode);
        if (!active) return;
        setAccountEmail(email || '');
        setStage('ready');
      } catch (err: any) {
        if (!active) return;
        const code = String(err?.code || '');
        if (code === 'auth/expired-action-code') {
          setErrorMsg('This password reset link has expired. Please request a new password reset email.');
        } else if (code === 'auth/invalid-action-code') {
          setErrorMsg('This password reset link is invalid or has already been used. Please request a new one.');
        } else if (code === 'auth/user-disabled') {
          setErrorMsg('This account is currently unavailable. Please contact MONVERA Customer Support.');
        } else {
          setErrorMsg('We could not verify this password reset link. Please request a new reset email.');
        }
        setStage('invalid');
      }
    }

    verifyCode();
    return () => {
      active = false;
    };
  }, [mode, oobCode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    if (newPassword.length < 8) {
      setErrorMsg('Please choose a password with at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg('The passwords you entered do not match.');
      return;
    }

    setStage('submitting');
    try {
      await confirmPasswordReset(auth, oobCode, newPassword);
      setNewPassword('');
      setConfirmPassword('');
      // Strip the one-time action code from the browser address bar
      if (typeof window !== 'undefined' && window.history?.replaceState) {
        window.history.replaceState({}, '', '/auth/action');
      }
      setStage('success');
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/expired-action-code') {
        setErrorMsg('This password reset link has expired. Please request a new password reset email.');
        setStage('invalid');
        return;
      }
      if (code === 'auth/invalid-action-code') {
        setErrorMsg('This password reset link has already been used or is invalid. Please request a new one.');
        setStage('invalid');
        return;
      }
      if (code === 'auth/weak-password') {
        setErrorMsg('Please choose a stronger password using a mix of letters, numbers, and symbols.');
        setStage('ready');
        return;
      }
      setErrorMsg('Unable to update your password right now. Please try again or request a new link.');
      setStage('ready');
    }
  };

  return (
    <div className="min-h-screen bg-[#f4f7f5] flex flex-col justify-between px-4 py-8 sm:py-12 font-sans">
      <div className="max-w-md w-full mx-auto my-auto">
        <div className="bg-white rounded-2xl border border-[#dce5df] shadow-sm overflow-hidden">
          <div className="h-1.5 bg-[#064e3b] w-full" />

          <div className="px-6 sm:px-8 pt-7 pb-5 border-b border-[#e2e8e4] flex items-center justify-between">
            <button
              type="button"
              onClick={onGoHome}
              className="text-left focus:outline-none cursor-pointer"
              aria-label="MONVERA Digital Banking home"
            >
              <MonveraLogo variant="full" size="md" isLight={false} />
            </button>
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#047857]">
              <ShieldCheck className="w-4 h-4" />
              Secure
            </span>
          </div>

          <div className="px-6 sm:px-8 py-8">
            {stage === 'verifying' && (
              <div className="text-center py-8 space-y-4">
                <div className="w-10 h-10 rounded-full border-2 border-[#064e3b] border-t-transparent animate-spin mx-auto" />
                <div>
                  <h1 className="text-xl font-bold text-[#0f2922]">Verifying Secure Link</h1>
                  <p className="text-sm text-[#52635d] mt-1">
                    Please wait while we verify your password reset request.
                  </p>
                </div>
              </div>
            )}

            {stage === 'invalid' && (
              <div className="space-y-5">
                <div className="w-12 h-12 rounded-xl bg-red-50 border border-red-200 text-red-700 flex items-center justify-center">
                  <AlertCircle className="w-6 h-6" />
                </div>
                <div>
                  <h1 className="text-2xl font-bold text-[#0f2922] tracking-tight">Link Unavailable</h1>
                  <p className="text-sm text-[#33453f] mt-2 leading-relaxed">{errorMsg}</p>
                </div>
                <div className="pt-2 space-y-2.5">
                  <button
                    type="button"
                    onClick={onGoToLogin}
                    className="w-full py-3 px-5 rounded-lg bg-[#064e3b] hover:bg-[#053f30] text-white font-bold text-sm transition-colors cursor-pointer"
                  >
                    Return to Sign In
                  </button>
                </div>
              </div>
            )}

            {(stage === 'ready' || stage === 'submitting') && (
              <div className="space-y-5">
                <div className="w-12 h-12 rounded-xl bg-[#f0f7f4] border border-[#dce5df] text-[#064e3b] flex items-center justify-center">
                  <Lock className="w-6 h-6" />
                </div>
                <div>
                  <h1 className="text-2xl font-bold text-[#0f2922] tracking-tight">Create New Password</h1>
                  <p className="text-sm text-[#52635d] mt-1.5 leading-relaxed">
                    {accountEmail
                      ? `Choose a strong new password for ${accountEmail}.`
                      : 'Choose a strong new password for your MONVERA Digital Banking account.'}
                  </p>
                </div>

                {errorMsg && (
                  <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700 flex items-start gap-2.5">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <form onSubmit={handleSubmit} className="space-y-4">
                  <div>
                    <label htmlFor="mv-new-password" className="block text-xs font-bold text-[#1e2925] mb-1.5 uppercase tracking-wide">
                      New Password
                    </label>
                    <div className="relative">
                      <input
                        id="mv-new-password"
                        type={showNewPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={8}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        disabled={stage === 'submitting'}
                        placeholder="Minimum 8 characters"
                        className="w-full px-4 py-3 pr-11 text-sm rounded-lg border border-[#cbd5cf] focus:border-[#064e3b] focus:outline-none text-[#0f2922] bg-white disabled:bg-slate-50"
                      />
                      <button
                        type="button"
                        onClick={() => setShowNewPassword((v) => !v)}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-[#52635d] hover:text-[#064e3b] cursor-pointer"
                        aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      >
                        {showNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="mv-confirm-password" className="block text-xs font-bold text-[#1e2925] mb-1.5 uppercase tracking-wide">
                      Confirm New Password
                    </label>
                    <div className="relative">
                      <input
                        id="mv-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={8}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        disabled={stage === 'submitting'}
                        placeholder="Re-enter your new password"
                        className="w-full px-4 py-3 pr-11 text-sm rounded-lg border border-[#cbd5cf] focus:border-[#064e3b] focus:outline-none text-[#0f2922] bg-white disabled:bg-slate-50"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((v) => !v)}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-[#52635d] hover:text-[#064e3b] cursor-pointer"
                        aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                      >
                        {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="p-3 rounded-lg bg-[#f0f7f4] border-l-3 border-[#047857] text-xs text-[#1e3a30] leading-relaxed">
                    Use at least 8 characters. For your protection, avoid reusing passwords from other services.
                  </div>

                  <button
                    type="submit"
                    disabled={stage === 'submitting'}
                    className="w-full py-3.5 px-5 rounded-lg bg-[#064e3b] hover:bg-[#053f30] text-white font-bold text-sm tracking-wide uppercase transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {stage === 'submitting' ? 'Updating Password...' : 'Update Password'}
                  </button>
                </form>
              </div>
            )}

            {stage === 'success' && (
              <div className="space-y-5">
                <div className="w-12 h-12 rounded-xl bg-[#f0f7f4] border border-[#bbf7d0] text-[#047857] flex items-center justify-center">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h1 className="text-2xl font-bold text-[#0f2922] tracking-tight">Password Updated</h1>
                  <p className="text-sm text-[#33453f] mt-2 leading-relaxed">
                    Your MONVERA Digital Banking password has been changed successfully. You can now sign in with your new password.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onGoToLogin}
                  className="w-full py-3.5 px-5 rounded-lg bg-[#064e3b] hover:bg-[#053f30] text-white font-bold text-sm tracking-wide uppercase transition-colors cursor-pointer"
                >
                  Continue to Sign In
                </button>
              </div>
            )}
          </div>

          <div className="px-6 sm:px-8 py-5 bg-[#f7faf8] border-t border-[#e2e8e4] text-xs text-[#52635d] space-y-1.5">
            <div className="font-bold tracking-wider uppercase text-[#064e3b]">
              MONVERA Digital Banking
            </div>
            <div>
              Customer Support:{' '}
              <a
                href="mailto:support@monveradigitalbanking.space"
                className="text-[#064e3b] font-semibold hover:underline"
              >
                support@monveradigitalbanking.space
              </a>
            </div>
            <div className="pt-1 text-[11px] text-[#5c6e67]">
              MONVERA will never ask you to disclose your password or confidential authentication codes by email.
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onGoToLogin}
          className="mt-5 mx-auto flex items-center gap-1.5 text-xs font-bold text-[#52635d] hover:text-[#064e3b] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Sign In
        </button>
      </div>
    </div>
  );
};
