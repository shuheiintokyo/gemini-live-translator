import { Suspense } from 'react';
import LoginForm from './login-form';

export const metadata = { title: 'Sign in · Study' };

export default function LoginPage() {
    return (
        <main className="login-area">
            <Suspense>
                <LoginForm />
            </Suspense>
        </main>
    );
}
