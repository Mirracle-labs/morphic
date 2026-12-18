'use client';

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { AlertTriangle, Loader2, X } from 'lucide-react';
import { getAdminStepUpStatus } from '@/lib/actions';
import {
  formatActionError,
  isNextNavigationError,
  parseCreditAdjustment,
  type AdminActionResult,
} from '@/lib/admin-action-result';
import { publishAdminToast } from '@/lib/admin-toast';
import { useTranslation } from '@/lib/i18n';
import { ToastBanner } from '../models/models-forms';

export interface ActionFormConfirmConfig {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'danger' | 'warning' | 'default';
  /**
   * Optional FormData field name containing a credit delta (e.g. "amount").
   * Validated before opening the dialog and displayed as a signed number inside it.
   */
  amountField?: string;
  amountLabel?: string;
}

export interface ActionFormProps {
  action: (formData: FormData) => Promise<AdminActionResult>;
  children?: ReactNode;
  className?: string;
  submitLabel?: string;
  pendingLabel?: string;
  submitIcon?: ReactNode;
  submitClassName?: string;
  submitTitle?: string;
  submitAriaLabel?: string;
  resetOnSuccess?: boolean;
  toastPlacement?: 'floating' | 'inline';
  confirm?: ActionFormConfirmConfig;
}

export function ActionForm({
  action,
  children,
  className,
  submitLabel,
  pendingLabel,
  submitIcon,
  submitClassName,
  submitTitle,
  submitAriaLabel,
  resetOnSuccess = false,
  toastPlacement = 'floating',
  confirm,
}: ActionFormProps) {
  const router = useRouter();
  const { locale } = useTranslation();
  const en = locale === 'en';
  const formRef = useRef<HTMLFormElement>(null);
  const [isPending, startTransition] = useTransition();
  const [inlineToast, setInlineToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [pendingFormData, setPendingFormData] = useState<FormData | null>(null);
  const [confirmAmount, setConfirmAmount] = useState<number | null>(null);

  const emitToast = (next: { type: 'success' | 'error'; text: string }) => {
    if (toastPlacement === 'inline') {
      setInlineToast(next);
    } else {
      publishAdminToast(next);
    }
  };

  useEffect(() => {
    if (!pendingFormData) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isPending) {
        setPendingFormData(null);
        setConfirmAmount(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingFormData, isPending]);

  const execute = (fd: FormData) => {
    if (toastPlacement === 'inline') setInlineToast(null);
    startTransition(async () => {
      try {
        const res = await action(fd);
        emitToast({ type: res.ok ? 'success' : 'error', text: res.message });
        if (res.ok && resetOnSuccess) {
          formRef.current?.reset();
        }
      } catch (err: unknown) {
        if (isNextNavigationError(err)) {
          throw err;
        }
        // Match apps/web/src/app/admin/error.tsx: if requireAdminPerm threw because admin
        // step-up OTP lapsed, send the admin to /admin/verify so the OTP dialog still works.
        try {
          const status = await getAdminStepUpStatus();
          if (status.required && !window.location.pathname.startsWith('/admin/verify')) {
            const next = window.location.pathname + window.location.search;
            router.replace(`/admin/verify?next=${encodeURIComponent(next)}`);
            return;
          }
        } catch {
          // Ignore secondary status-check failures and surface the action error below.
        }
        emitToast({ type: 'error', text: formatActionError(err, en) });
      } finally {
        setPendingFormData(null);
        setConfirmAmount(null);
      }
    });
  };

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isPending) return;
    const fd = new FormData(e.currentTarget);

    if (confirm) {
      if (confirm.amountField) {
        const parsed = parseCreditAdjustment(String(fd.get(confirm.amountField) ?? ''), en);
        if (!parsed.ok) {
          emitToast({ type: 'error', text: parsed.message });
          return;
        }
        setConfirmAmount(parsed.amount);
      } else {
        setConfirmAmount(null);
      }
      setPendingFormData(fd);
      return;
    }

    execute(fd);
  };

  const tone = confirm?.tone ?? 'danger';
  const iconWrapClass =
    tone === 'danger'
      ? 'bg-red-50 border-red-200 text-red-600'
      : tone === 'warning'
        ? 'bg-amber-50 border-amber-200 text-amber-700'
        : 'bg-neutral-100 border-neutral-200 text-neutral-800';
  const confirmBtnClass =
    tone === 'danger'
      ? 'bg-red-600 hover:bg-red-700 text-white'
      : tone === 'warning'
        ? 'bg-amber-600 hover:bg-amber-700 text-white'
        : 'bg-neutral-950 hover:bg-neutral-800 text-white';

  const confirmDialog =
    typeof document !== 'undefined' && confirm && pendingFormData
      ? createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget && !isPending) {
                setPendingFormData(null);
                setConfirmAmount(null);
              }
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs animate-in fade-in duration-150"
          >
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl border border-neutral-200 space-y-4 animate-in zoom-in-95 duration-150"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div
                    className={`w-10 h-10 rounded-2xl border flex items-center justify-center shrink-0 ${iconWrapClass}`}
                  >
                    <AlertTriangle className="h-5 w-5" />
                  </div>
                  <h4 className="text-base font-bold text-neutral-950 font-heading">
                    {confirm.title}
                  </h4>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPendingFormData(null);
                    setConfirmAmount(null);
                  }}
                  disabled={isPending}
                  className="p-1.5 rounded-lg text-neutral-400 hover:text-neutral-900 hover:bg-neutral-100 cursor-pointer disabled:opacity-50"
                  aria-label={confirm.cancelLabel ?? (en ? 'Cancel' : 'Batal')}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2.5 text-xs text-neutral-700 leading-relaxed">
                <p>{confirm.description}</p>
                {confirmAmount !== null && (
                  <div className="p-3 rounded-2xl bg-neutral-50 border border-neutral-200 font-mono text-xs flex items-center justify-between">
                    <span className="text-neutral-600">
                      {confirm.amountLabel ?? (en ? 'Credit change' : 'Perubahan kredit')}
                    </span>
                    <span
                      className={`font-bold tabular-nums ${
                        confirmAmount > 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {confirmAmount > 0 ? '+' : ''}
                      {confirmAmount.toLocaleString(en ? 'en-US' : 'id-ID')}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-neutral-100">
                <button
                  type="button"
                  onClick={() => {
                    setPendingFormData(null);
                    setConfirmAmount(null);
                  }}
                  disabled={isPending}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition cursor-pointer disabled:opacity-50"
                >
                  {confirm.cancelLabel ?? (en ? 'Cancel' : 'Batal')}
                </button>
                <button
                  type="button"
                  onClick={() => execute(pendingFormData)}
                  disabled={isPending}
                  className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold transition shadow-xs cursor-pointer disabled:opacity-50 ${confirmBtnClass}`}
                >
                  {isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {isPending
                      ? pendingLabel ?? (en ? 'Processing...' : 'Memproses...')
                      : confirm.confirmLabel}
                  </span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      {inlineToast && toastPlacement === 'inline' && (
        <ToastBanner toast={inlineToast} onClose={() => setInlineToast(null)} />
      )}
      <form ref={formRef} onSubmit={handleSubmit} className={className}>
        {children}
        <button
          type="submit"
          disabled={isPending}
          title={submitTitle}
          aria-label={submitAriaLabel}
          className={`${submitClassName ?? ''} disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          {isPending ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              {submitLabel ? <span>{pendingLabel ?? submitLabel}</span> : null}
            </>
          ) : (
            <>
              {submitIcon}
              {submitLabel ? <span>{submitLabel}</span> : null}
            </>
          )}
        </button>
      </form>
      {confirmDialog}
    </>
  );
}
