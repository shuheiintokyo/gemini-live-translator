import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { SUPABASE_KEY, SUPABASE_URL } from './config';

// Supabase on the server, reading the signed-in session from cookies
export async function serverSupabase() {
    const store = await cookies();
    return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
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
