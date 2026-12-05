'use server';

import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Perform dummy comparison to keep timing uniform
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyCredentials(username: string, password: string): Promise<boolean> {
  const expectedUser = process.env.TX_VIEW_USER || 'teddy';
  const expectedPass = process.env.TX_VIEW_PASS || 'pass@1234';
  return timingSafeMatch(username.trim(), expectedUser) && timingSafeMatch(password, expectedPass);
}

export async function login(formData: FormData) {
  const username = String(formData.get('username') ?? '');
  const password = String(formData.get('password') ?? '');

  if (await verifyCredentials(username, password)) {
    const cookieStore = await cookies();
    cookieStore.set('hyat_auth', 'true', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 60 * 60 * 24, // 1 day
      path: '/',
    });
    redirect('/');
  }

  return { success: false, error: 'Invalid credentials.' };
}

export async function logout() {
  const cookieStore = await cookies();
  cookieStore.delete('hyat_auth');
  redirect('/login');
}
