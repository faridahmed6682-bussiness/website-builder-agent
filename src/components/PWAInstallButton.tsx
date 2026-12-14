import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Download, Smartphone, Share, MoreVertical, X } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export const PWAInstallButton: React.FC = () => {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close (fallback: the More button, when the trigger is
  // hidden inside the closed phone menu at close time).
  const { dialogRef, triggerRef } = useModalKeyboard(showGuideModal, () => { setShowGuideModal(false); }, { fallbackFocusSelector: '[aria-label="More actions"]' });

  useEffect(() => {
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsInstalled(isStandalone);

    const ua = window.navigator.userAgent.toLowerCase();
    // L4 (r2p1-s26): iPadOS 13+ Safari sends a desktop-class UA
    // ("Macintosh; Intel Mac OS X …") with no `ipad` token, so an iPad
    // user got the Android/Chrome guide. A MacIntel platform with touch
    // points is an iPad, not a Mac.
    setIsIOS(/iphone|ipad|ipod/.test(ua)
      || (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1));
    // L10 (r2p2-s26): a desktop browser without a deferred prompt used
    // to get the Android phone-menu guide. Branch on a mobile UA so
    // desktop gets desktop instructions instead.
    setIsMobile(/android|iphone|ipad|ipod|mobile/.test(ua));

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setShowGuideModal(false);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  if (isInstalled) return null;

  const handleInstallClick = async () => {
    if (deferredPrompt) {
      // S25 L8: prompt() / userChoice can reject (e.g. the prompt was
      // dismissed by the browser), and the call site voids this promise
      // — a rejection used to be unhandled and the user saw nothing.
      // Fall back to the manual-install guide so the failure is visible
      // and the user still has a path to install.
      try {
        await deferredPrompt.prompt();
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
          setIsInstalled(true);
        }
        setDeferredPrompt(null);
      } catch {
        setDeferredPrompt(null);
        setShowGuideModal(true);
      }
      return;
    }
    setShowGuideModal(true);
  };

  return (
    <>
      <button
        ref={triggerRef}
        onClick={() => { void handleInstallClick(); }}
        className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 sm:py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-full sm:rounded-xl text-[11px] font-semibold transition-all shadow-md shadow-emerald-600/20 cursor-pointer flex-shrink-0"
        title="মোবাইলে Nexus AI অ্যাপ ইনস্টল করুন"
      >
        <Download className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Install App</span>
        <span className="sm:hidden">Install</span>
      </button>

      {/* R1 S05 C1+M3: portaled out of the phone More dropdown (its click
          handler hides the dropdown subtree — the guide modal vanished
          the moment Install was tapped) and scrollable on short
          viewports. The native install prompt itself is browser UI and
          was never affected. R2 S05 L-C: backdrop-click close, like the
          other three header modals. R2 S05 M-B: Escape + focus handling
          via useModalKeyboard. */}
      {showGuideModal && createPortal(
        <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto" onClick={() => { setShowGuideModal(false); }}>
          <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className="w-full max-w-sm bg-[#0f172a] border border-slate-700 rounded-2xl p-5 shadow-2xl space-y-4 text-left max-h-[90vh] overflow-y-auto my-auto" onClick={(e) => { e.stopPropagation(); }}>
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                  <Smartphone className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-white">{isIOS || isMobile ? 'মোবাইলে অ্যাপ ইনস্টল করুন' : 'কম্পিউটারে অ্যাপ ইনস্টল করুন'}</h3>
                  <p className="text-[11px] text-slate-400">Nexus AI PWA App</p>
                </div>
              </div>
              <button
                data-modal-autofocus
                onClick={() => { setShowGuideModal(false); }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                aria-label="Close install guide"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isIOS ? (
              <div className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
                <p className="text-slate-200 font-medium">iPhone / iPad (Safari) থেকে ইনস্টল করতে:</p>
                <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                  <div className="flex items-center gap-2">
                    <Share className="w-4 h-4 text-sky-400 flex-shrink-0" />
                    <span>১. Safari-র নিচে বা উপরে <strong>Share</strong> বোতামে চাপুন।</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span>২. স্ক্রল করে <strong>&quot;Add to Home Screen&quot;</strong> সিলেক্ট করুন।</span>
                  </div>
                </div>
              </div>
            ) : !isMobile ? (
              <div className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
                <p className="text-slate-200 font-medium">কম্পিউটারে (Chrome / Edge) ইনস্টল করতে:</p>
                <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-sky-400 flex-shrink-0" />
                    <span>১. অ্যাড্রেস বারের ডানদিকে <strong>Install</strong> আইকনে ক্লিক করুন (থাকলে)।</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <MoreVertical className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span>২. না থাকলে ব্রাউজার উইন্ডোর উপরের ডানদিকের <strong>⋮ (Menu)</strong> থেকে <strong>&quot;Install app&quot;</strong> সিলেক্ট করুন। Firefox-এ এই অপশন নেই — Chrome বা Edge ব্যবহার করুন।</span>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
                <p className="text-slate-200 font-medium">Android (Chrome / Edge) থেকে ইনস্টল করতে:</p>
                <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                  <div className="flex items-center gap-2">
                    <MoreVertical className="w-4 h-4 text-sky-400 flex-shrink-0" />
                    <span>১. ব্রাউজারের ডানদিকের উপরে <strong>⋮ (Menu)</strong> বোতামে চাপুন।</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    <span>২. <strong>&quot;Install app&quot;</strong> অথবা <strong>&quot;Add to Home screen&quot;</strong> সিলেক্ট করে কনফার্ম করুন।</span>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400">
                  টিপস: সরাসরি Render-এর লাইভ HTTPS লিংক থেকে Chrome-এ খুললে এক ক্লিকেই নেটিভ ইনস্টল পপআপ আসবে।
                </p>
              </div>
            )}

            <button
              onClick={() => { setShowGuideModal(false); }}
              className="w-full py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
            >
              বুঝেছি (Close)
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
