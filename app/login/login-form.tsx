'use client';
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { browserSupabase } from '../../lib/supabase/browser';

// The same admin account as shuheiintokyo.com/admin (email and password)
export default function LoginForm() {
    const params = useSearchParams();
    const next = safeNext(params.get('next'));
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(params.get('notadmin') ? "This account isn't Shuhei's admin account." : '');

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
        const { data: isAdmin } = await supabase.rpc('is_admin');
        if (isAdmin !== true) {
            await supabase.auth.signOut();
            setBusy(false);
            setError("This account isn't Shuhei's admin account.");
            return;
        }
        window.location.assign(next);
    }

    return (
        <form className="login-card" onSubmit={signIn} autoComplete="on">
            <h1>Study</h1>
            <p>Personal space for now. Sign in with your shuheiintokyo.com admin account.</p>
            <input className="input" type="email" name="email" autoComplete="username" placeholder="Email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            <input className="input" type="password" name="password" autoComplete="current-password" placeholder="Password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            <button className="btn btn-accent" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
            {error && <div className="msg err" role="alert">{error}</div>}
        </form>
    );
}

// Only go back to a page on this site after signing in
function safeNext(value: string | null) {
    return value && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}
