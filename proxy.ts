import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { SUPABASE_KEY, SUPABASE_URL } from './lib/supabase/config';

// Everything except the sign-in page and static files needs Shuhei's admin sign-in
// (the same account as shuheiintokyo.com/admin). Personal use only for now.
export async function proxy(request: NextRequest) {
    let response = NextResponse.next({ request });
    const supabase = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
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
    if (allowed) return response;

    const { pathname, search } = request.nextUrl;
    if (pathname.startsWith('/api/')) {
        return NextResponse.json({ error: 'Please sign in first.' }, { status: 401 });
    }
    const login = new URL('/login', request.url);
    login.searchParams.set('next', pathname + search);
    if (user) login.searchParams.set('notadmin', '1');
    return NextResponse.redirect(login);
}

export const config = {
    matcher: [
        // Skip the sign-in page, Next.js files, and the app's scripts, styles and icons
        '/((?!login|_next/static|_next/image|favicon.ico|icon.svg|js/|css/|.*\\.(?:png|jpg|svg|ico|webmanifest)$).*)'
    ]
};
