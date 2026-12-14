// Top-level error boundary (C-HIGH-2): a bad message render must never
// whitescreen the whole app again. Any render error below this boundary
// shows a reload affordance instead of a blank page.
import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, message: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }

  componentDidCatch(error: unknown, _info: React.ErrorInfo) {
    console.error('Nexus error boundary caught a render error:', error instanceof Error ? error.message.slice(0, 300) : 'unknown');
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="min-h-screen bg-[#020617] text-slate-200 flex items-center justify-center p-6 font-sans">
        <div className="max-w-md w-full bg-slate-900 border border-slate-700 rounded-2xl p-6 text-center">
          <h1 className="text-white font-bold text-lg mb-2">কিছু একটা সমস্যা হয়েছে</h1>
          <p className="text-sm text-slate-400 leading-relaxed mb-1">
            পেজটি দেখাতে গিয়ে সমস্যা হয়েছে, তাই এখানে থামানো হয়েছে।
            আপনার চ্যাট সংরক্ষিত আছে — প্রথমে আবার চেষ্টা করুন, না হলে পেজটি রিলোড করুন।
          </p>
          {this.state.message && (
            <details className="mt-3 text-left">
              <summary className="text-xs text-slate-400 cursor-pointer">কারিগরি বিবরণ</summary>
              <p className="text-xs text-rose-300 font-mono break-words bg-rose-500/10 border border-rose-500/25 rounded-lg px-3 py-2 mt-2">
                {this.state.message}
              </p>
            </details>
          )}
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              onClick={() => { this.setState({ hasError: false, message: '' }); }}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-sm font-semibold cursor-pointer"
            >
              আবার চেষ্টা করুন
            </button>
            <button
              onClick={() => { window.location.reload(); }}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-sm font-semibold cursor-pointer"
            >
              পেজ রিলোড করুন
            </button>
          </div>
        </div>
      </div>
    );
  }
}
