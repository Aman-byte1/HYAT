'use client';

import { useState, useEffect } from 'react';
import Image from 'next/image';
import { login } from '@/lib/auth';

export default function LoginPage() {
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('tx001_cfg');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.theme) {
          document.documentElement.dataset.theme = parsed.theme;
        }
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const now = Date.now();
    let lockUntil = 0;
    try {
      lockUntil = Number(localStorage.getItem('tx001_lock') || '0');
    } catch {
      lockUntil = 0;
    }

    if (lockUntil > now) {
      setError(`Too many attempts. Retry in ${Math.ceil((lockUntil - now) / 1000)} s.`);
      return;
    }

    setIsLoading(true);
    setError('Verifying…');

    const formData = new FormData(e.currentTarget);
    const result = await login(formData);

    if (result?.error) {
      try {
        const fails = Number(localStorage.getItem('tx001_fails') || '0') + 1;
        localStorage.setItem('tx001_fails', String(fails));
        if (fails >= 5) {
          localStorage.setItem('tx001_lock', String(Date.now() + 60000));
          localStorage.setItem('tx001_fails', '0');
        }
      } catch {
        // ignore storage errors
      }
      setError(result.error);
      setIsLoading(false);
    } else {
      try {
        localStorage.removeItem('tx001_fails');
        localStorage.removeItem('tx001_lock');
      } catch {
        // ignore
      }
    }
  }

  return (
    <div id="login">
      <form id="loginForm" onSubmit={handleSubmit} autoComplete="off">
        <div className="login-icon">
          <Image src="/logo.png" alt="HYAT Logo" width={48} height={48} style={{ borderRadius: 10 }} />
          <span aria-hidden="true">⚡</span>
        </div>
        <h1>TX-001 Industrial Monitor</h1>
        <div className="subtitle">
          Sign in to access the HYAT feeder protection and power-quality telemetry dashboard.
        </div>

        <label htmlFor="username">Operator ID / Username</label>
        <input
          id="username"
          name="username"
          className="tx-input"
          required
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="Enter your operator ID"
        />

        <label htmlFor="password">Access Key / Password</label>
        <input
          id="password"
          name="password"
          type="password"
          className="tx-input"
          required
          autoComplete="new-password"
          placeholder="Enter your access key"
        />

        <button className="btn pri" type="submit" disabled={isLoading}>
          {isLoading ? 'Verifying…' : '⚡ Sign In'}
        </button>

        <p id="loginErr" role="alert">
          {error}
        </p>
      </form>
    </div>
  );
}
