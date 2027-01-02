'use client';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { browserSupabase } from '../../lib/supabase/browser';

// The same admin account as shuheiintokyo.com/admin (email and password)
// An old sign-in saved for this subdomain only (from before the sign-in was shared with
// shuheiintokyo.com) can hide a new one with the same name, so it is removed first
function clearOldSignIn() {
    if (!/(^|\.)shuheiintokyo\.com$/.test(window.location.hostname)) return;
    document.cookie.split(';').map(part => part.split('=')[0].trim()).filter(name => name.startsWith('sb-'))
        .forEach(name => { document.cookie = `${name}=; Max-Age=0; path=/`; });
}

export default function LoginForm() {
    useEffect(clearOldSignIn, []);
    const params = useSearchParams();
    const next = safeNext(params.get('next'));
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(params.get('notadmin') ? "This account isn't Shuhei's admin account." : '');

    async function finish() {
        const supabase = browserSupabase();
        const { data: isAdmin } = await supabase.rpc('is_admin');
        if (isAdmin !== true) {
            await supabase.auth.signOut();
            setBusy(false);
            setError("This account isn't Shuhei's admin account.");
            return;
        }
        window.location.assign(next);
    }

    // Face ID / Touch ID, the same passkey as on shuheiintokyo.com/admin
    async function signInWithFaceId() {
        setBusy(true);
        setError('');
        const { error: passkeyError } = await browserSupabase().auth.signInWithPasskey();
        if (passkeyError) {
            setBusy(false);
            const text = passkeyError.message || '';
            setError(/cancel|abort|NotAllowed/i.test(text)
                ? 'Face ID was cancelled.'
                : `Face ID didn't work in this browser (${text}). Sign in on shuheiintokyo.com/admin instead, then tap Study there.`);
            return;
        }
        await finish();
    }

    async function signIn(event: React.FormEvent) {
        event.preventDefault();
        setBusy(true);
        setError('');
        const supabase = browserSupabase();
        const { error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (signInError) {
            setBusy(false);
            setError(signInError.message === 'Invalid login credentials' ? 'That email or password is not right.' : signInError.message);
            return;
        }
        await finish();
    }

    return (
        <form className="login-card" onSubmit={signIn} autoComplete="on">
            <h1>Study</h1>
            <p>Personal space for now. Sign in with your shuheiintokyo.com admin account.</p>
            <button className="btn btn-accent" type="button" onClick={signInWithFaceId} disabled={busy}>Sign in with Face ID</button>
            <div className="or">or with email</div>
            <input className="input" type="email" name="email" autoComplete="username webauthn" placeholder="Email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            <input className="input" type="password" name="password" autoComplete="current-password" placeholder="Password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            <button className="btn btn-quiet" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            {error && <div className="msg err" role="alert">{error}</div>}
            <a className="btn btn-quiet" href="https://shuheiintokyo.com/admin">Sign in on shuheiintokyo.com instead</a>
            <p className="hint">Signed in on shuheiintokyo.com/admin? Its Study button opens this site already signed in. Forgot the password? In shuheiintokyo.com/admin, open Sign-in settings → Change password.</p>
        </form>
    );
}

// Only go back to a page on this site after signing in
function safeNext(value: string | null) {
    return value && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}
