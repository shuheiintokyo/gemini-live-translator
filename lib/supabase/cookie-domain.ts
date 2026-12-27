// On shuheiintokyo.com and its subdomains the sign-in cookie is shared, so signing in
// on shuheiintokyo.com/admin also signs in here (and signing out there signs out here).
// Preview and localhost addresses keep their own cookie.
export function sharedCookieOptions(hostname: string) {
    return /(^|\.)shuheiintokyo\.com$/.test(hostname) ? { domain: '.shuheiintokyo.com' } : {};
}
