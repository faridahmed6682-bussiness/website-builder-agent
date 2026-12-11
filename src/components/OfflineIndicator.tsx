import React, { useState, useEffect } from 'react';
import { WifiOff } from 'lucide-react';

export const OfflineIndicator: React.FC = () => {
  const [isOffline, setIsOffline] = useState(!navigator.onLine);

  useEffect(() => {
    const handleOnline = () => { setIsOffline(false); };
    const handleOffline = () => { setIsOffline(true); };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  if (!isOffline) return null;

  // R2 S05 L-B: anchored above the bottom chrome (tab bar h-14 in the
  // CoderView branch, chat input row in the fallback branch) instead of
  // bottom-4, where it covered the tab bar / input row while offline.
  return (
    <div role="status" aria-live="polite" className="fixed bottom-24 left-4 z-50 flex items-center gap-2 px-3 py-1.5 bg-amber-500/15 border border-amber-500/30 text-amber-300 rounded-xl text-xs backdrop-blur-md shadow-xl motion-safe:animate-pulse">
      <WifiOff className="w-3.5 h-3.5" />
      <span>অফলাইন মোড সক্রিয়</span>
    </div>
  );
};
