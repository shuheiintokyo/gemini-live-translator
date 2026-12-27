import { createServerClient } from '@supabase/ssr';
import { cookies, headers } from 'next/headers';
import { SUPABASE_KEY, SUPABASE_URL } from './config';
import { sharedCookieOptions } from './cookie-domain';

// Supabase on the server, reading the signed-in session from cookies
export async function serverSupabase() {
    const store = await cookies();
    const host = ((await headers()).get('host') ?? '').split(':')[0];
    return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
        cookieOptions: sharedCookieOptions(host),
        cookies: {
            getAll: () => store.getAll(),
            setAll: (list) => {
                try {
                    list.forEach(({ name, value, options }) => store.set(name, value, options));
                } catch {
                    // Called from a page render, where cookies can't be written; the proxy refreshes them
                }
            }
        }
    });
}
