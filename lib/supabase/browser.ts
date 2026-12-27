'use client';
import { createBrowserClient } from '@supabase/ssr';
import { SUPABASE_KEY, SUPABASE_URL } from './config';
import { sharedCookieOptions } from './cookie-domain';

export function browserSupabase() {
    return createBrowserClient(SUPABASE_URL, SUPABASE_KEY, {
        cookieOptions: sharedCookieOptions(window.location.hostname)
    });
}
