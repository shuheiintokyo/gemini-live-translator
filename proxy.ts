import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { SUPABASE_KEY, SUPABASE_URL } from './lib/supabase/config';
import { sharedCookieOptions } from './lib/supabase/cookie-domain';

// Everything except the sign-in page and static files needs Shuhei's admin sign-in
// (the same account as shuheiintokyo.com/admin). Personal use only for now.
export async function proxy(request: NextRequest) {
    let response = NextResponse.next({ request });
    const shared = sharedCookieOptions(request.nextUrl.hostname);
    const supabase = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
        cookieOptions: shared,
        cookies: {
            getAll: () => request.cookies.getAll(),
            setAll: (list) => {
                list.forEach(({ name, value }) => request.cookies.set(name, value));
                response = NextResponse.next({ request });
                list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
            }
        }
    });

    const { data: { user } } = await supabase.auth.getUser();
    let allowed = false;
    if (user) {
        const { data } = await supabase.rpc('is_admin');
        allowed = data === true;
    }
    if (allowed) return dropOldCookies(request, response, shared);

    const { pathname, search } = request.nextUrl;
    if (pathname.startsWith('/api/')) {
        return dropOldCookies(request, NextResponse.json({ error: 'Please sign in first.' }, { status: 401 }), shared);
    }
    const login = new URL('/login', request.url);
    login.searchParams.set('next', pathname + search);
    if (user) login.searchParams.set('notadmin', '1');
    return dropOldCookies(request, NextResponse.redirect(login), shared);
}

// Sign-ins from before the shared cookie left a cookie for this subdomain only, with the same name.
// When both are present, remove the old one so the shared sign-in is the one that counts.
function dropOldCookies(request: NextRequest, response: NextResponse, shared: { domain?: string }) {
    if (!shared.domain) return response;
    const names = (request.headers.get('cookie') ?? '').split(';').map((part) => part.split('=')[0].trim()).filter((name) => name.startsWith('sb-'));
    const twice = names.filter((name, index) => names.indexOf(name) !== index);
    new Set(twice).forEach((name) => response.headers.append('Set-Cookie', `${name}=; Path=/; Max-Age=0; Secure; SameSite=Lax`));
    return response;
}

export const config = {
    matcher: [
        // Skip the sign-in page, Next.js files, and the app's scripts, styles and icons
        '/((?!login|_next/static|_next/image|favicon.ico|icon.svg|js/|css/|.*\\.(?:png|jpg|svg|ico|webmanifest)$).*)'
    ]
};
