/** A browser opt-out from restoring a proxy session, never an authentication grant. */
export function browserSignOut(secure: boolean) {
  const name = secure ? '__Host-render-bots-signed-out' : 'render-bots-signed-out';
  return {
    isSignedOut(cookieHeader: string | undefined): boolean {
      return (cookieHeader || '').split(';').some((cookie) => cookie.trim() === `${name}=1`);
    },
    cookie(signedOut: boolean): string {
      return `${name}=${signedOut ? '1' : ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${signedOut ? 31_536_000 : 0}${secure ? '; Secure' : ''}`;
    },
  };
}
