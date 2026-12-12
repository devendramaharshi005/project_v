'use client';

import { credentialsSchema, type User } from '@di/shared';
import { useQueryClient } from '@tanstack/react-query';
import { FileSearch } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Alert, Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';

export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const isLogin = mode === 'login';

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const parsed = credentialsSchema.safeParse({ email: form.get('email'), password: form.get('password') });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check your details');
      return;
    }
    setPending(true);
    try {
      const { user } = await api<{ user: User }>(`/auth/${isLogin ? 'login' : 'register'}`, { method: 'POST', json: parsed.data });
      queryClient.clear();
      queryClient.setQueryData(['me'], user);
      router.replace('/');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="mb-6 flex items-center gap-2">
          <FileSearch className="h-6 w-6 text-blue-700" aria-hidden />
          <span className="font-semibold">Document Intelligence</span>
        </div>
        <h1 className="mb-1 text-xl font-semibold">{isLogin ? 'Sign in' : 'Create your account'}</h1>
        <p className="mb-5 text-sm text-slate-600">
          {isLogin ? 'Ask questions about your private PDFs.' : 'Your documents stay private to your account.'}
        </p>
        <form onSubmit={onSubmit} className="space-y-4" noValidate>
          <div className="space-y-1">
            <label htmlFor="email" className="text-sm font-medium">Email</label>
            <input id="email" name="email" type="email" autoComplete="email" required
              className="h-10 w-full rounded-md border border-slate-300 px-3 text-sm" />
          </div>
          <div className="space-y-1">
            <label htmlFor="password" className="text-sm font-medium">Password</label>
            <input id="password" name="password" type="password" required minLength={8}
              autoComplete={isLogin ? 'current-password' : 'new-password'}
              className="h-10 w-full rounded-md border border-slate-300 px-3 text-sm" />
            {!isLogin && <p className="text-xs text-slate-500">At least 8 characters.</p>}
          </div>
          {error && <Alert>{error}</Alert>}
          <Button type="submit" className="w-full" disabled={pending}>
            {pending && <Spinner />} {isLogin ? 'Sign in' : 'Create account'}
          </Button>
        </form>
        <p className="mt-5 text-center text-sm text-slate-600">
          {isLogin ? 'No account yet? ' : 'Already registered? '}
          <Link className="font-medium text-blue-700 underline-offset-2 hover:underline" href={isLogin ? '/register' : '/login'}>
            {isLogin ? 'Create one' : 'Sign in'}
          </Link>
        </p>
      </div>
    </main>
  );
}
