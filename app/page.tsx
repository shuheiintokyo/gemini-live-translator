import { redirect } from 'next/navigation';
import { serverSupabase } from '../lib/supabase/server';

// Rendered on the server: the proxy has already checked the admin sign-in
export default async function Home() {
    const supabase = await serverSupabase();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) redirect('/login');

    return (
        <>
            <header className="top">
                <a className="brand" href="/"><Spark /> Study</a>
                <form action="/auth/signout" method="post">
                    <button className="btn btn-quiet" type="submit">Sign out</button>
                </form>
            </header>
            <main className="field-area">
                <div className="wrap">
                    <h1 className="hello">What would you like to do?</h1>
                    <p className="sub">Signed in as {user.email}. Everything runs on your own Gemini key.</p>
                    <div className="cards">
                        <a className="card" href="/live">
                            <span className="card-icon"><MicIcon /></span>
                            <h2>Conversation helper</h2>
                            <p>Live translation while you talk with someone: speak, listen, or two-way talk.</p>
                            <span className="go">Open →</span>
                        </a>
                        <a className="card" href="/podcast">
                            <span className="card-icon"><PodcastIcon /></span>
                            <h2>Podcast study</h2>
                            <p>Paste an episode link and follow the script line by line, with translation and pronunciation.</p>
                            <span className="go">Open →</span>
                        </a>
                        <div className="card soon" aria-disabled="true">
                            <span className="card-icon"><ChatIcon /></span>
                            <h2>Practice partner</h2>
                            <p>Talk out loud with Gemini in the language you study and get gentle corrections.</p>
                            <span className="soon-tag">Coming next</span>
                        </div>
                    </div>
                </div>
            </main>
        </>
    );
}

function Spark() {
    return (
        <svg className="brand-mark" width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9zM19 14l.9 2.6 2.6.9-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9z" />
        </svg>
    );
}
function MicIcon() {
    return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
        </svg>
    );
}
function PodcastIcon() {
    return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="11" r="2" /><path d="M12 13v8M8.5 15a5 5 0 1 1 7 0M6 18a8.5 8.5 0 1 1 12 0" />
        </svg>
    );
}
function ChatIcon() {
    return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 5h16v10H9l-5 4z" /><path d="M8 9h8M8 12h5" />
        </svg>
    );
}
