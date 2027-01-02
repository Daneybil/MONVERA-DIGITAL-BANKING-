import React, { useEffect } from 'react';
import confetti from 'canvas-confetti';
import { AuthProvider, useAuth, setIntendedGrantView } from './context/AuthContext';
import { api } from './services/api';
import { PublicNavbar } from './components/public/PublicNavbar';
import { HeroSection } from './components/public/HeroSection';
import { ServiceOfferings } from './components/public/ServiceOfferings';
import { InvestmentTermPreview } from './components/public/InvestmentTermPreview';
import { CardShowcaseSection } from './components/public/CardShowcaseSection';
import { LoanSection } from './components/public/LoanSection';
import { HowItWorksSection } from './components/public/HowItWorksSection';
import { SecuritySection } from './components/public/SecuritySection';
import { PrivacyPolicyPage } from './components/public/PrivacyPolicyPage';
import { TermsOfServicePage } from './components/public/TermsOfServicePage';
import { SecurityProtocolsPage } from './components/public/SecurityProtocolsPage';
import { PublicFooter } from './components/public/PublicFooter';
import { ArrowLeft } from 'lucide-react';

import { DashboardLayout } from './components/dashboard/DashboardLayout';
import { DashboardOverview } from './components/dashboard/DashboardOverview';

const AccountsView = React.lazy(() => import('./components/dashboard/AccountsView').then((m) => ({ default: m.AccountsView })));
const TransactionsView = React.lazy(() => import('./components/dashboard/TransactionsView').then((m) => ({ default: m.TransactionsView })));
const InvestmentsView = React.lazy(() => import('./components/dashboard/InvestmentsView').then((m) => ({ default: m.InvestmentsView })));
const CardsView = React.lazy(() => import('./components/dashboard/CardsView').then((m) => ({ default: m.CardsView })));
const LoansView = React.lazy(() => import('./components/dashboard/LoansView').then((m) => ({ default: m.LoansView })));
const ProfileView = React.lazy(() => import('./components/dashboard/ProfileView').then((m) => ({ default: m.ProfileView })));
const BusinessBankingView = React.lazy(() => import('./components/dashboard/BusinessBankingView').then((m) => ({ default: m.BusinessBankingView })));
const GrantProgrammeView = React.lazy(() => import('./components/dashboard/GrantProgrammeView').then((m) => ({ default: m.GrantProgrammeView })));
const AdminDashboard = React.lazy(() => import('./components/admin/AdminDashboard').then((m) => ({ default: m.AdminDashboard })));

const ViewFallback: React.FC = () => (
  <div className="min-h-[40vh] flex items-center justify-center">
    <div className="w-8 h-8 rounded-full border-2 border-emerald-500 border-t-transparent animate-spin" aria-label="Loading view" />
  </div>
);

import { AuthModals } from './components/auth/AuthModals';
import { LoginPage } from './components/auth/LoginPage';
import { SignUpPage } from './components/auth/SignUpPage';
import { PasswordResetActionPage } from './components/auth/PasswordResetActionPage';
import { SendMoneyModal } from './components/dashboard/SendMoneyModal';
import { ReceiveMoneyModal } from './components/dashboard/ReceiveMoneyModal';
import { DepositModal } from './components/dashboard/DepositModal';
import { WithdrawModal } from './components/dashboard/WithdrawModal';
import { WhatsAppSupportChat } from './components/common/WhatsAppSupportChat';
import { ForegroundPushToast } from './components/common/ForegroundPushToast';

const processedStripeSessions = new Set<string>();

const AppContent: React.FC = () => {
  const { currentView, currentUser, setCurrentView, refreshBalance, refreshNotifications } = useAuth();

  // Handle Stripe Checkout return URL: /?deposit_status=success&session_id={CHECKOUT_SESSION_ID}&amount=...
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const urlParams = new URLSearchParams(window.location.search);
    const depositStatus = urlParams.get('deposit_status');
    const sessionId = urlParams.get('session_id');

    if (depositStatus === 'success' && sessionId) {
      if (processedStripeSessions.has(sessionId)) return;
      processedStripeSessions.add(sessionId);

      (async () => {
        try {
          const res = await api.confirmStripeSession(sessionId);
          if (res.success) {
            await refreshBalance();
            await refreshNotifications();
            if (res.transaction) {
              window.dispatchEvent(
                new CustomEvent('monvera_transaction_created', {
                  detail: { userId: res.transaction.userId, transaction: res.transaction },
                })
              );
            }
            if (res.balanceMetrics) {
              window.dispatchEvent(
                new CustomEvent('monvera_balance_updated', {
                  detail: { userId: res.transaction?.userId || currentUser?.id, balanceMetrics: res.balanceMetrics },
                })
              );
            }
            try {
              confetti({
                particleCount: 80,
                spread: 70,
                origin: { y: 0.6 },
                colors: ['#059669', '#10b981', '#0f172a', '#3b82f6'],
              });
            } catch {}
            setCurrentView('dashboard');
          } else {
            console.error('[Stripe Return] Deposit settlement failed:', res.error);
          }
        } catch (err) {
          console.error('[Stripe Return] Error confirming session:', err);
        } finally {
          const cleanParams = new URLSearchParams(window.location.search);
          cleanParams.delete('deposit_status');
          cleanParams.delete('session_id');
          cleanParams.delete('amount');
          const newSearch = cleanParams.toString();
          const cleanUrl = window.location.pathname + (newSearch ? `?${newSearch}` : '') + window.location.hash;
          window.history.replaceState({}, '', cleanUrl);
        }
      })();
    }
  }, [currentUser?.id, refreshBalance, refreshNotifications, setCurrentView]);

  useEffect(() => {
    if (currentView === 'grants' && !currentUser) {
      setIntendedGrantView();
    }
  }, [currentView, currentUser]);

  // Dedicated Branded Password Reset Action Handler (/auth/action?mode=resetPassword&oobCode=...)
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const isPasswordResetAction =
      window.location.pathname === '/auth/action' ||
      (params.get('mode') === 'resetPassword' && Boolean(params.get('oobCode')));
    if (isPasswordResetAction) {
      return (
        <PasswordResetActionPage
          onGoToLogin={() => {
            window.history.replaceState({}, '', '/');
            setCurrentView('login');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          onGoHome={() => {
            window.history.replaceState({}, '', '/');
            setCurrentView('home');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      );
    }
  }

  // Dedicated Monvera Bank Login Page
  if (currentView === 'login') {
    return (
      <LoginPage
        onSwitchToSignUp={() => {
          setCurrentView('signup');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
      />
    );
  }

  // Dedicated Monvera Bank Sign-Up Page
  if (currentView === 'signup') {
    return (
      <SignUpPage
        onSwitchToLogin={() => {
          setCurrentView('login');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
      />
    );
  }

  // Dedicated Monvera Bank Offers Page
  if (currentView === 'offers') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              Monvera Bank Offers & Solutions
            </span>
          </div>
        </div>
        <main className="flex-1">
          <ServiceOfferings />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated How Monvera Bank Works Page
  if (currentView === 'how-it-works') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              How Monvera Works Guide
            </span>
          </div>
        </div>
        <main className="flex-1">
          <HowItWorksSection />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated Privacy Policy Page
  if (currentView === 'privacy') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              Monvera & Nuvera Privacy Policy
            </span>
          </div>
        </div>
        <main className="flex-1">
          <PrivacyPolicyPage />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated Terms of Service Page
  if (currentView === 'terms') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              Monvera & Nuvera Terms of Service
            </span>
          </div>
        </div>
        <main className="flex-1">
          <TermsOfServicePage />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated Security Protocols Page
  if (currentView === 'security-protocol') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              Monvera Security Protocols
            </span>
          </div>
        </div>
        <main className="flex-1">
          <SecurityProtocolsPage />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated Public Investment Center Page (When accessed outside login)
  if (currentView === 'investments' && !currentUser) {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white">
        <PublicNavbar />
        <div className="bg-slate-850 border-b border-slate-700 py-3.5 px-4 sm:px-8">
          <div className="max-w-7xl mx-auto flex items-center justify-between">
            <button
              onClick={() => {
                setCurrentView('home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-2 text-sm font-bold text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Monvera Home</span>
            </button>
            <span className="text-xs font-mono uppercase tracking-wider text-slate-400">
              Monvera Sovereign Investment Center
            </span>
          </div>
        </div>
        <main className="flex-1 py-8">
          <InvestmentTermPreview />
        </main>
        <PublicFooter />
        <AuthModals />
      </div>
    );
  }

  // Dedicated Monvera Bank Admin Control Center
  if (currentView === 'admin') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 font-sans selection:bg-emerald-500 selection:text-white w-full max-w-full overflow-x-clip">
        <React.Suspense fallback={<ViewFallback />}>
          <AdminDashboard />
        </React.Suspense>
        {/* Global Modals */}
        <AuthModals />
        <SendMoneyModal />
        <ReceiveMoneyModal />
        <DepositModal />
        <WithdrawModal />
        <WhatsAppSupportChat />
      </div>
    );
  }

  // If user is on the public landing page ('home')
  if (currentView === 'home') {
    return (
      <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col font-sans selection:bg-emerald-500 selection:text-white w-full max-w-full overflow-x-clip">
        <PublicNavbar />
        <main className="flex-1">
          <HeroSection />
          <InvestmentTermPreview />
          <CardShowcaseSection />
          <LoanSection />
          <SecuritySection />
        </main>
        <PublicFooter />
        
        {/* Global Modals */}
        <AuthModals />
        <SendMoneyModal />
        <ReceiveMoneyModal />
        <DepositModal />
        <WithdrawModal />
        <WhatsAppSupportChat />
      </div>
    );
  }

  // Strict authentication gate for Grant Programme
  if (currentView === 'grants' && !currentUser) {
    return (
      <LoginPage
        onSwitchToSignUp={() => {
          setCurrentView('signup');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
      />
    );
  }

  // Authenticated Portal Views
  return (
    <>
      <DashboardLayout>
        <React.Suspense fallback={<ViewFallback />}>
          {currentView === 'dashboard' && <DashboardOverview />}
          {currentView === 'accounts' && <AccountsView />}
          {currentView === 'transactions' && <TransactionsView />}
          {currentView === 'investments' && <InvestmentsView />}
          {currentView === 'cards' && <CardsView />}
          {currentView === 'loans' && <LoansView />}
          {currentView === 'grants' && <GrantProgrammeView />}
          {(currentView === 'profile' || currentView === 'security') && <ProfileView />}
          {currentView === 'business' && <BusinessBankingView />}
        </React.Suspense>

        {/* Global Modals */}
        <AuthModals />
        <SendMoneyModal />
        <ReceiveMoneyModal />
        <DepositModal />
        <WithdrawModal />
      </DashboardLayout>

      {/* 24/7 WhatsApp Live Customer Service Chat */}
      <WhatsAppSupportChat />
    </>
  );
};

export default function App() {
  return (
    <AuthProvider>
      <AppContent />
      <ForegroundPushToast />
    </AuthProvider>
  );
}
