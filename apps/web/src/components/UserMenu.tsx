'use client';

import { useSession, signIn, signOut } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';

import { Avatar } from '@/components/ui/avatar';
import { FloatingInput } from '@/components/ui/floating-input';
import { apiFetch } from '@/lib/api';

export function UserMenu() {
  const { data: session } = useSession();
  const router = useRouter();
  const [open, setOpen] = useState(false);

  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeError, setUpgradeError] = useState('');

  if (!session?.user) return null;

  const name = session.user.name ?? '';
  const token = (session as { accessToken?: string } | null)?.accessToken;

  function openUpgradeModal() {
    setOpen(false);
    setDisplayName(name);
    setEmail('');
    setPassword('');
    setUpgradeError('');
    setUpgradeOpen(true);
  }

  async function handleUpgrade(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    setUpgradeError('');
    setUpgrading(true);

    try {
      const res = await apiFetch('/api/auth/upgrade', {
        method: 'POST',
        token,
        body: JSON.stringify({
          email: email.trim(),
          password,
          ...(displayName.trim() ? { name: displayName.trim() } : {}),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setUpgradeError(data.message || 'Failed to upgrade account');
        return;
      }

      // Re-authenticate through NextAuth Credentials so the session token is
      // verified server-side with `isGuest: false`.
      const signInRes = await signIn('credentials', {
        email: email.trim(),
        password,
        redirect: false,
      });

      if (signInRes?.error) {
        setUpgradeError('Account upgraded, please sign in with your new email and password');
        return;
      }

      setUpgradeOpen(false);
      toast.success('Account upgraded! All your trips and expenses are preserved.');
      router.refresh();
    } catch {
      setUpgradeError('Network error while upgrading account');
    } finally {
      setUpgrading(false);
    }
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-primary-tint text-sm font-medium text-primary-tint-foreground hover:bg-primary-tint focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2"
        aria-label="User menu"
      >
        <Avatar avatarId={session.user.avatarId} name={name || '?'} />
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-56 rounded-lg border border-border bg-card py-2 shadow-lg">
          <div className="border-b border-border px-4 py-2">
            <div className="flex items-center gap-1.5">
              <p className="text-sm font-medium text-foreground">{session.user.name}</p>
              {session.user.isGuest && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                  Guest
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {session.user.isGuest ? 'Guest session' : session.user.email}
            </p>
          </div>
          {session.user.isGuest && (
            <button
              onClick={openUpgradeModal}
              className="w-full px-4 py-2 text-left text-sm font-medium text-primary hover:bg-muted"
            >
              Upgrade account
            </button>
          )}
          <button
            onClick={() => signOut({ callbackUrl: '/' })}
            className="w-full px-4 py-2 text-left text-sm text-foreground hover:bg-muted"
          >
            Sign out
          </button>
        </div>
      )}

      {upgradeOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="upgrade-account-title"
        >
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-xl">
            <h2 id="upgrade-account-title" className="text-lg font-semibold text-foreground">
              Upgrade guest account
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Save your trips, itinerary blocks, and expenses permanently by adding an email and password.
            </p>

            <form onSubmit={handleUpgrade} className="mt-4 space-y-3">
              <FloatingInput
                id="upgrade-name"
                label="Display name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={100}
              />
              <FloatingInput
                id="upgrade-email"
                label="Email address *"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <FloatingInput
                id="upgrade-password"
                label="Password (min 8 characters) *"
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />

              {upgradeError && (
                <p className="rounded-lg bg-danger-tint px-3 py-2 text-xs text-danger-tint-foreground">
                  {upgradeError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUpgradeOpen(false)}
                  disabled={upgrading}
                  className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={upgrading}
                  className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                >
                  {upgrading ? 'Upgrading…' : 'Upgrade account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
